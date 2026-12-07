# Terraform State Management System

This project implements a Terraform state management system using Cloudflare Workers, D1 database, and R2 storage. It provides a secure and scalable solution for managing Terraform state files across multiple projects.

## Features

- Secure storage of Terraform state files
- Locking mechanism to prevent concurrent modifications
- User authentication and authorization
- Project-based access control
- State file versioning and backups
- Configuration management
- RESTful API for Terraform operations

## Architecture

The system is built using the following components:

- **Cloudflare Workers**: Serverless compute platform for handling API requests
- **D1 Database**: SQL database for storing metadata, locks, and user information
- **R2 Storage**: Object storage for Terraform state files and backups
- **Hono**: Lightweight web framework for building the API

## API Endpoints

### Terraform Operations

- `GET /api/v1/states`: List all Terraform states
- `GET /api/v1/states?detail=1`: List every object as `{"key", "etag", "size", "uploaded"}`, where `uploaded` is an ISO 8601 string. The detailed listing is built from the R2 list result only, one list operation per 1000 objects, so it reads no object bodies and fits the Workers Free CPU limit. Without `detail=1` the response stays a plain array of key strings. Both forms combine with `?project=<name>`, and a project user only sees its own project.
- `GET /api/v1/states/:projectName/*`: Retrieve a state file
- `POST /api/v1/states/:projectName/*`: Update a state file
- `DELETE /api/v1/states/:projectName/*`: Delete a state file
- `POST /api/v1/lock/:projectName/*`: Acquire a lock
- `DELETE /api/v1/lock/:projectName/*`: Release a lock
- `GET /api/v1/lock/:projectName/*`: Get lock information
- `LOCK /api/v1/lock/:projectName/*`: Acquire a lock (alternative method)
- `UNLOCK /api/v1/lock/:projectName/*`: Release a lock (alternative method)

A successful state read (`GET /api/v1/states/:projectName/*`) sends `X-State-Etag` with the R2 etag of the exact object version whose bytes are in the body. A client that stores the bytes should record this header rather than an etag from an earlier listing, so a write that lands between the listing and the read cannot file one version's bytes under another version's etag.

### User Management

- `GET /api/v1/users`: List all users
- `POST /api/v1/users`: Add a new user
- `PUT /api/v1/users/:username`: Update an existing user
- `DELETE /api/v1/users/:username`: Delete a user

### Configuration Management

- `GET /api/v1/config/retention`: Retrieve the effective state history retention policy (admin only)
- `POST /api/v1/config/retention`: Update one or more retention rules (admin only)

### Initial Admin User Creation

- `POST /config/init`: Initialize admin user (requires Bearer token authentication)

Note: All routes except `/config/init` require Basic authentication and project-based authorization.

### Backup

- `GET /api/v1/backup/states`: Create and download a backup of all state files (optional `?project=<name>` for one project)
- `GET /api/v1/backup/users`: Create and download a backup of user information

### Maintenance

- `POST /api/v1/maintenance/history-migration`: Migrate legacy version objects into immutable history keys (admin only, optional `?limit=<1-1000>`, default 50). Requires a backup receipt.
- `POST /api/v1/maintenance/backup-receipt`: Record the keys stored by a backup (admin only)
- `GET /api/v1/maintenance/backup-receipt`: Show the newest receipt as `{"receivedAt", "keys": <count>}` (admin only)

Note: Health check and version endpoints are not implemented in the current version.

## Security

- Bearer token authentication for admin operations
- Basic authentication for Terraform operations
- Project-based authorization
- Password hashing using SHA-256
- Secure storage of sensitive information in environment variables
- CORS (Cross-Origin Resource Sharing) enabled for API endpoints

## Encryption at rest

Terraform state can be encrypted before it reaches R2. Terraform still sends and receives plain JSON; the Worker encrypts uploads and decrypts downloads. Encryption is off when `STATE_KEY` is unset, so local development and existing deployments keep working with plain objects until a key is configured.

Create a key (exactly 32 random bytes, base64 encoded) and store it as a Worker secret:

```bash
openssl rand -base64 32 | wrangler secret put STATE_KEY
```

Optionally set a short key id (letters, digits, `_` and `-`, at most 32 characters). The default is `k1`:

```bash
wrangler secret put STATE_KEY_ID
# enter k1
```

All new writes use `STATE_KEY` and `STATE_KEY_ID`. Objects written before encryption was enabled are returned as plain text and become encrypted on their next write.

To rotate, keep the previous key under `STATE_KEY_<oldid>` and set the new current key:

```bash
wrangler secret put STATE_KEY_k1   # paste the old key
wrangler secret put STATE_KEY      # paste the new key
wrangler secret put STATE_KEY_ID   # enter k2
```

Old keys are only used for reads. Remove an old key once no object still uses it. The admin states backup endpoint returns decrypted JSON and lists objects it could not decrypt in `BACKUP_ERRORS.txt` instead of including ciphertext.

The first chunk of a download is authenticated before the response starts. If a later chunk fails authentication, the response has already started with status 200, so the body ends early and is not valid state JSON; unauthenticated bytes are never returned.

Warning: losing every key loses every state. Keep a copy of every key outside Cloudflare.

## State history

R2 has no rename, so the old versioning scheme shifted the current state into `.1` and every `.N`
into `.N+1` on each write, which cost up to `maxBackups` full copies per write. The current scheme
uses immutable history keys instead.

Before a state object is overwritten, the Worker copies the current object once into

```
<project>/<state path>.history/<YYYYMMDDTHHMMSSmmmZ>
```

The stamp is the UTC upload time of the archived version with milliseconds, so the lexicographic
key order is the time order. A history key is written once and never rewritten, which also makes
incremental backups possible later. An encrypted object stays encrypted (the copy is byte-identical
and keeps its etag).

After a successful write the history is pruned by a borg-style retention policy. The policy has six
independent rules, and a history key is kept when at least one rule selects it:

| Rule | Default | Meaning |
| --- | --- | --- |
| `keepWithinDays` | 7 | Keep every version uploaded after `now - N days` |
| `keepLast` | 10 | Keep the N newest versions |
| `keepDaily` | 30 | Keep the newest version of each UTC day, for at most N days with versions |
| `keepWeekly` | 12 | Keep the newest version of each ISO week, for at most N weeks with versions |
| `keepMonthly` | 24 | Keep the newest version of each UTC month, for at most N months with versions |
| `keepYearly` | 5 | Keep the newest version of each UTC year, for at most N years with versions |

The period rules follow `borg prune`: they walk from newest to oldest, keep the first version of each
new period, and stop after N new keeps. A version that an earlier rule already keeps still marks its
period but does not use up a slot. If a rule reaches the oldest version before it has N keeps, that
oldest version is kept as well. A state that changes rarely therefore keeps a small but long
history, and many applies on one day cannot evict the versions from previous days.

A history key without a parseable stamp is always kept. A policy with all six rules at zero keeps
everything, so setting every rule to zero through the API is rejected. Archiving is always enabled.
The old `maxBackups` setting and the `/api/v1/config` route are gone.

One write costs one `get`, one history `put`, one state `put`, one history `list` and at most one
batched history `delete`, no matter how many versions are kept.

### Retention configuration

`GET /api/v1/config/retention` returns the effective policy, filling missing or unparsable rows with
the defaults above:

```bash
curl -H "Authorization: Bearer $TSM_AUTH_TOKEN" \
  https://tsm.example.com/api/v1/config/retention
```

`POST /api/v1/config/retention` takes a JSON object with at least one known rule. Every value must be
a non-negative integer, and the update is merged with the current policy. Unknown keys, arrays,
empty objects, non-numbers, negative or fractional numbers and a merged policy that is all zero
return `400 {"error":"Invalid retention"}`. A successful update returns
`200 {"message":"Retention updated successfully"}`.

```bash
curl -X POST -H "Authorization: Bearer $TSM_AUTH_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"keepLast": 20, "keepDaily": 14, "keepYearly": 0}' \
  https://tsm.example.com/api/v1/config/retention
```

Both endpoints are admin only. The CLI wraps them:

```bash
tsm-admin config retention
tsm-admin config retention --keep-last 20 --keep-daily 14 --keep-yearly 0
```

Without flags the command prints the effective policy as JSON. With flags it posts only the rules
given on the command line and exits with code 1 if the server rejects the update.

A version is read by its history key, for example
`GET /api/v1/states/<project>/<state path>.history/20261205T112233123Z`; `tsm-admin state list
--project <project>` shows them. The old `<state path>.<N>` names are not an alias: they only exist
as legacy objects until the migration below has run. `DELETE` of a state removes the current object, every history object
and every legacy `.N` copy of that state, but not neighbours that merely share the prefix (for
example `<state>.bak.tfstate` or `<state>2`).

Paths that contain a `.history/` segment are reserved for the Worker: `POST` and `DELETE` of such a
path return `400 {"error":"Reserved state path"}` before anything is read or written. `GET` stays
allowed, and `projectAuth` scopes it to the project, so the project's users can read the history.
The states list and the admin backup include history objects.

Deployments that used the old rotation can still have legacy `.N` objects. They stay readable, but
they are not history. A one-time admin endpoint moves them into history keys, keeping `.1` newest
and `.10` oldest and making each copy byte-identical:

```
POST /api/v1/maintenance/history-migration?limit=50
```

The migration is gated on a backup receipt. A successful `tsm-admin state download` records which
objects it stored through the admin `POST /api/v1/maintenance/backup-receipt` endpoint. The Worker
only migrates a legacy key that appears in the newest receipt and whose R2 upload time is not newer
than the receipt. A state changed after the backup is therefore never deleted. Without a receipt
the migration returns `409 {"error":"Backup required"}` and touches nothing in R2. `GET
/api/v1/maintenance/backup-receipt` returns `{"receivedAt": ..., "keys": <count>}` or `404
{"error":"No backup receipt"}`.

`limit` is an integer from 1 to 1000 (default 50) and bounds the work per request, because the
Workers FREE plan allows 1000 R2 operations per request. Only covered keys count against the limit.
The response is `{"migrated": <keys done in this call>, "remaining": <covered legacy keys still
present>, "errors": [<keys that failed>], "notBackedUp": [<legacy keys the receipt does not
cover>]}`. Run it until `remaining` is 0. Keys in `notBackedUp` are left alone and must be backed up
first. The CLI loops for you and can take the backup first:

```bash
tsm-admin state migrate-history [--backup-output backup.zip] [--limit 50]
```

With `--backup-output` the command runs a full backup to that path first. A failed backup, or a
backup whose receipt could not be recorded, stops the command before any migration request. Without
`--backup-output` it uses the receipt already stored on the server, for example from an earlier
download. The command exits with code 1 on a missing receipt, on keys in `notBackedUp`, or when any
object could not be migrated.

## Setup and Deployment

1. Clone this repository
2. Install dependencies: `npm install`
3. Configure your Cloudflare account and create a D1 database and R2 bucket
4. Update `wrangler.toml` with your Cloudflare account details and environment bindings
5. Add the AUTH_TOKEN secret to your worker:
   ```
   wrangler secret put AUTH_TOKEN
   ```
   You will be prompted to enter the secret value. This should be a secure, randomly generated string.

6. Deploy the worker: `wrangler deploy`

## Telemetry

The worker can export OpenTelemetry traces and metrics over OTLP/HTTP JSON with no extra
dependencies. Telemetry is off when `OTEL_EXPORTER_OTLP_ENDPOINT` is unset or empty, which is the
default for local development and tests.

Set the collector base URL as a `[vars]` entry in your Wrangler config (the exporter posts to
`<base>/v1/traces` and `<base>/v1/metrics`):

```toml
[vars]
OTEL_EXPORTER_OTLP_ENDPOINT = "https://otel.example.com"
```

If the collector needs authentication, store the standard `key=value,key2=value2` header list as a
secret (values may be percent-encoded):

```bash
wrangler secret put OTEL_EXPORTER_OTLP_HEADERS
# Example input: Authorization=Bearer%20example
```

The secret is never logged. Every export carries `service.name=tsm`, the package version as
`service.version`, and `tenant.id=owner` as resource attributes. Traces contain one server span per
request plus client spans for R2 and D1 calls. Metrics include request counts and durations and
per-backend call counts and durations. Request and object contents, credentials, SQL text, and R2
object keys are never included.

## Usage

### Configuring cf_tsm (tsm-admin)

1. Install cf_tsm:
   ```
   pip install cf_tsm
   ```

2. Set up environment variables:
   - `TSM_AUTH_TOKEN`: This is the authentication token for admin operations. Set it in your environment:
     ```
     export TSM_AUTH_TOKEN=your_secret_token_here
     ```
   - `TSM_BASE_URL`: The URL of your deployed Terraform State Management system:
     ```
     export TSM_BASE_URL=https://your-tsm-instance.workers.dev
     ```

3. Configure user passwords:
   - Users are managed through the CLI. To add a new user:
     ```
     tsm-admin user add --username john_doe --project my_project --role developer
     ```
   - You will be prompted to enter a password for the user.

### Interacting with cf_tsm (tsm-admin)

The `tsm-admin` CLI provides several commands for managing the Terraform State Management system:

1. User Management:
   - Add a user: `tsm-admin user add --username <username> --project <project> --role <role>`
   - Update a user: `tsm-admin user update --username <username> --project <new_project> --role <new_role>`
   - Delete a user: `tsm-admin user delete --username <username>`
   - List users: `tsm-admin user list`

2. Configuration Management:
   - Get the retention policy: `tsm-admin config retention`
   - Set retention rules: `tsm-admin config retention --keep-within-days <n> --keep-last <n> --keep-daily <n> --keep-weekly <n> --keep-monthly <n> --keep-yearly <n>`

3. State Management:
   - List states: `tsm-admin state list [--username <username>] [--project <project>]`
   - Download all states: `tsm-admin state download [--output <path>] [--server] [--project <project>]`. By default the CLI lists every state and downloads each one separately before writing the ZIP locally. This is the recommended mode for nightly backups, because every request reads only one state. With `--server` the CLI asks the Worker for one per-project ZIP at a time and merges them into a single local archive; on the Workers FREE plan a large project can still exceed the CPU limit, and that project is then reported as failed. `--project` limits either mode to one project. Use `--output` to choose the file (default `terraform_states_backup.zip`). A successful backup records a backup receipt on the server, which the history migration requires; if the receipt cannot be recorded the archive is kept but the command exits with code 1. The command also exits with code 1 if any state or project could not be downloaded.
   - Incremental backup: `tsm-admin state backup --repo <dir> [--project <project>]`. This stores state bytes in a local content-addressed repository under `objects/<sha[:2]>/<sha256>` and writes one JSON snapshot under `snapshots/<YYYYMMDDTHHMMSSZ>-<NN>.json` for each run that changed something. It asks the server for the detailed listing and downloads only the `(key, etag)` versions the repository does not already have, so immutable history versions are fetched once. A run where nothing changed prints `Up to date` and writes nothing. Without `--project` it covers every listed state. A run without download failures records the backup receipt that the history migration requires; a receipt failure counts as one failure and is recorded in the snapshot, so the next run tries the receipt again without downloading anything. The command exits with code 1 if the listing fails, the server does not support `detail=1`, any state cannot be downloaded, or the receipt cannot be recorded.
   - Export a snapshot: `tsm-admin state backup-export --repo <dir> --output <file.zip> [--snapshot <id>]`. This writes the newest snapshot, or the named one, as a ZIP with one entry per state key and a `MANIFEST.sha256`. It re-hashes every stored object and fails without writing the output if one is missing or does not match, so the ZIP has the same layout as `tsm-admin state download`. The export does not record a new receipt; the backup that created the snapshot already did.
   - Migrate legacy versions: `tsm-admin state migrate-history [--backup-output <path>] [--limit <1-1000>]`. This calls the admin migration endpoint until no covered legacy `.N` object remains. With `--backup-output` it first writes a full backup to that ZIP and records its receipt. It exits with code 1 if the backup fails, the server requires a backup, any key is not covered by the receipt, or any object could not be migrated.

4. Debugging:
   - Most commands support a `--debug` flag for verbose output.

### Configuring Terraform to use the State Management System

Update your Terraform configuration to use the HTTP backend, pointing to your deployed TSM instance:

```hcl
terraform {
  backend "http" {
    address = "https://your-tsm-instance.workers.dev/api/v1/states/your_project_name/your_state_name"
    lock_address = "https://your-tsm-instance.workers.dev/api/v1/lock/your_project_name/your_state_name"
    unlock_address = "https://your-tsm-instance.workers.dev/api/v1/lock/your_project_name/your_state_name"
  }
}
```

Terraform will prompt for username and password. Use the credentials you set up with the `tsm-admin user add` command.

## Development

To run the project locally:

1. Install dependencies: `npm install`
2. Create a `.dev.vars` file in the project root and define your `AUTH_TOKEN`:
   ```
   AUTH_TOKEN=your_secret_token_here
   ```
3. Start the development server: `wrangler dev`

The `.dev.vars` file allows you to set environment variables for local development without exposing sensitive information in your code or version control.

For local development of cf_tsm (tsm-admin):

1. Clone the cf_tsm repository
2. Install dependencies: `pip install -e .`
3. Set up environment variables as described in the Configuration section
4. Run commands with `python -m cf_tsm.cli` instead of `tsm-admin`

## Testing

Run tests using the command: `npm test`

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

## License

[GNU Affero General Public License v3.0](LICENSE)
