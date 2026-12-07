import hashlib
import io
import json
import os
import sys
import tempfile
import time
import urllib.parse
import zipfile
from contextlib import contextmanager
from datetime import datetime, timezone

import requests
from .utils import BASE_URL, get_auth_header, debug_print, redact_headers

# Seconds to wait for the server on each backup request (connect and read).
REQUEST_TIMEOUT = 120
# Client-side backup retries per state for transient failures.
MAX_ATTEMPTS = 3
# Consecutive rounds without progress before the history migration gives up.
NO_PROGRESS_LIMIT = 3


class _BackupExportError(Exception):
    """A snapshot object is missing or does not match its recorded sha256."""


class StateManager:
    @staticmethod
    def add_parsers(subparsers):
        list_states_parser = subparsers.add_parser("list", help="List Terraform states")
        list_states_parser.add_argument("--project", help="Filter states by project")

        get_state_parser = subparsers.add_parser("get", help="Get a specific Terraform state")
        get_state_parser.add_argument("project", help="Project name")
        get_state_parser.add_argument("state_path", help="State path")

        set_state_parser = subparsers.add_parser("set", help="Set a Terraform state")
        set_state_parser.add_argument("project", help="Project name")
        set_state_parser.add_argument("state_path", help="State path")
        set_state_parser.add_argument("file", help="Path to the state file")

        delete_state_parser = subparsers.add_parser("delete", help="Delete a Terraform state")
        delete_state_parser.add_argument("project", help="Project name")
        delete_state_parser.add_argument("state_path", help="State path")

        download_parser = subparsers.add_parser("download", help="Download all Terraform states")
        download_parser.add_argument(
            "--output",
            default="terraform_states_backup.zip",
            help="Path for the backup ZIP (default: terraform_states_backup.zip)",
        )
        download_parser.add_argument(
            "--server",
            action="store_true",
            help="Ask the server to build the ZIP instead of downloading each state",
        )
        download_parser.add_argument(
            "--project",
            default=None,
            help="Limit the backup to one project",
        )

        backup_parser = subparsers.add_parser(
            "backup",
            help="Incrementally back up Terraform states into a local repository",
        )
        backup_parser.add_argument(
            "--repo",
            required=True,
            help="Backup repository directory",
        )
        backup_parser.add_argument(
            "--project",
            default=None,
            help="Back up only one project",
        )

        backup_export_parser = subparsers.add_parser(
            "backup-export",
            help="Write a ZIP from a snapshot in a local backup repository",
        )
        backup_export_parser.add_argument(
            "--repo",
            required=True,
            help="Backup repository directory",
        )
        backup_export_parser.add_argument(
            "--output",
            required=True,
            help="Path for the ZIP",
        )
        backup_export_parser.add_argument(
            "--snapshot",
            default=None,
            help="Snapshot id (default: the newest snapshot)",
        )

        migrate_parser = subparsers.add_parser(
            "migrate-history",
            help="Migrate legacy .N version objects into immutable history keys",
        )
        migrate_parser.add_argument(
            "--limit",
            type=int,
            default=50,
            help="Legacy objects to migrate per request (default: 50)",
        )
        migrate_parser.add_argument(
            "--backup-output",
            default=None,
            help="Write a backup to this ZIP first and record a receipt",
        )

    @staticmethod
    def handle_action(args):
        if args.state_action == "list":
            StateManager.list_states(args.project, args.debug)
        elif args.state_action == "get":
            StateManager.get_state(args.project, args.state_path, args.debug)
        elif args.state_action == "set":
            StateManager.set_state(args.project, args.state_path, args.file, args.debug)
        elif args.state_action == "delete":
            StateManager.delete_state(args.project, args.state_path, args.debug)
        elif args.state_action == "download":
            failures = StateManager.download_all_states(
                output=args.output,
                server=args.server,
                project=args.project,
                debug=args.debug,
            )
            if failures > 0:
                sys.exit(1)
        elif args.state_action == "backup":
            if StateManager.backup_incremental(
                repo=args.repo,
                project=args.project,
                debug=args.debug,
            ) != 0:
                sys.exit(1)
        elif args.state_action == "backup-export":
            if StateManager.export_backup(
                repo=args.repo,
                output=args.output,
                snapshot=args.snapshot,
                debug=args.debug,
            ) != 0:
                sys.exit(1)
        elif args.state_action == "migrate-history":
            if StateManager.migrate_history(
                limit=args.limit,
                backup_output=args.backup_output,
                debug=args.debug,
            ) != 0:
                sys.exit(1)

    @staticmethod
    def list_states(project=None, debug=False):
        url = f"{BASE_URL}/api/v1/states"
        headers = {
            "Authorization": get_auth_header()
        }
        params = {}
        if project:
            params['project'] = project

        debug_print(f"Sending request to {url}", debug)
        debug_print(f"Headers: {redact_headers(headers)}", debug)
        debug_print(f"Params: {params}", debug)

        response = requests.get(url, headers=headers, params=params)
        debug_print(f"Response status code: {response.status_code}", debug)
        debug_print(f"Response content: {response.text}", debug)

        if response.status_code == 200:
            states = response.json()
            if states:
                print("States:")
                for state in states:
                    print(f"  {state}")
            else:
                print("No states found.")
        elif response.status_code == 401:
            print("Error: Unauthorized. Please check your authentication credentials.")
        else:
            print(f"Error listing states: {response.status_code}")
            print(json.dumps(response.json(), indent=2))

    @staticmethod
    def get_state(project, state_path, debug=False):
        url = f"{BASE_URL}/api/v1/states/{project}/{state_path}"
        headers = {
            "Authorization": get_auth_header()
        }
        debug_print(f"Sending request to {url}", debug)
        debug_print(f"Headers: {redact_headers(headers)}", debug)

        response = requests.get(url, headers=headers)
        debug_print(f"Response status code: {response.status_code}", debug)

        if response.status_code == 200:
            print(response.text)
        else:
            print(f"Error: {response.status_code}")
            print(json.dumps(response.json(), indent=2))

    @staticmethod
    def set_state(project, state_path, file_path, debug=False):
        url = f"{BASE_URL}/api/v1/states/{project}/{state_path}"
        headers = {
            "Authorization": get_auth_header()
        }
        debug_print(f"Sending request to {url}", debug)
        debug_print(f"Headers: {redact_headers(headers)}", debug)

        with open(file_path, 'r') as file:
            state_content = file.read()

        response = requests.post(url, data=state_content, headers=headers)
        debug_print(f"Response status code: {response.status_code}", debug)

        if response.status_code == 200:
            print("State updated successfully")
        else:
            print(f"Error: {response.status_code}")
            print(json.dumps(response.json(), indent=2))

    @staticmethod
    def migrate_history(limit=50, backup_output=None, debug=False):
        """Move legacy .N version objects into immutable history keys.

        Each round migrates at most ``limit`` objects on the server and reports
        how many legacy objects are left, so a big bucket never exceeds the R2
        operation budget of one request. A round that cannot make progress (a
        failing key stays present) is retried a bounded number of times.

        The server only migrates objects covered by the newest backup receipt.
        With ``backup_output`` a full backup is written first, which records
        that receipt; a failed backup stops before any migration request.
        """
        if backup_output:
            backup_failures = StateManager.download_all_states(
                output=backup_output, debug=debug
            )
            if backup_failures != 0:
                print(
                    "Backup failed; the history migration was not started. "
                    "Fix the backup failures and run the command again."
                )
                return 1

        url = f"{BASE_URL}/api/v1/maintenance/history-migration"
        headers = {
            "Authorization": get_auth_header()
        }
        total_migrated = 0
        errors = []
        not_backed_up = []
        no_progress_rounds = 0

        while True:
            debug_print(f"Sending request to {url}", debug)
            debug_print(f"Headers: {redact_headers(headers)}", debug)
            try:
                response = requests.post(
                    url,
                    headers=headers,
                    params={"limit": limit},
                    timeout=REQUEST_TIMEOUT,
                )
            except requests.RequestException as error:
                print(f"Error migrating history: {error.__class__.__name__}")
                return 1

            debug_print(f"Response status code: {response.status_code}", debug)
            if response.status_code == 409:
                print(
                    "Backup required: run tsm-admin state migrate-history "
                    "--backup-output <file.zip>"
                )
                return 1
            if response.status_code != 200:
                print(f"Error: {response.status_code}")
                try:
                    print(json.dumps(response.json(), indent=2))
                except ValueError:
                    print(response.text)
                return 1

            try:
                payload = response.json()
            except ValueError:
                print("Error migrating history: unexpected response")
                return 1
            if not isinstance(payload, dict):
                print("Error migrating history: unexpected response")
                return 1

            migrated = payload.get("migrated", 0)
            remaining = payload.get("remaining", 0)
            if not isinstance(migrated, int) or not isinstance(remaining, int):
                print("Error migrating history: unexpected response")
                return 1
            for key in payload.get("errors") or []:
                if key not in errors:
                    errors.append(key)
            for key in payload.get("notBackedUp") or []:
                if key not in not_backed_up:
                    not_backed_up.append(key)

            total_migrated += migrated
            if remaining <= 0:
                break
            if migrated > 0:
                no_progress_rounds = 0
                continue

            no_progress_rounds += 1
            if no_progress_rounds >= NO_PROGRESS_LIMIT:
                print(
                    "Migration made no progress; giving up with "
                    f"{remaining} legacy object(s) remaining."
                )
                for key in errors:
                    print(f"  {key}")
                StateManager._print_not_backed_up(not_backed_up)
                print(f"Migrated {total_migrated} legacy object(s).")
                return 1
            time.sleep(2 ** no_progress_rounds)

        for key in errors:
            print(f"Failed to migrate: {key}")
        print(f"Migrated {total_migrated} legacy history object(s).")
        if not_backed_up:
            StateManager._print_not_backed_up(not_backed_up)
            return 1
        return 0 if not errors else 1

    @staticmethod
    def _print_not_backed_up(not_backed_up):
        if not not_backed_up:
            return
        print(
            "Not backed up (no current backup receipt covers these legacy objects):"
        )
        for key in not_backed_up:
            print(f"  {key}")
        print(
            "Run tsm-admin state download first so the next migration can cover them."
        )

    @staticmethod
    def delete_state(project, state_path, debug=False):
        url = f"{BASE_URL}/api/v1/states/{project}/{state_path}"
        headers = {
            "Authorization": get_auth_header()
        }
        debug_print(f"Sending request to {url}", debug)
        debug_print(f"Headers: {redact_headers(headers)}", debug)

        response = requests.delete(url, headers=headers)
        debug_print(f"Response status code: {response.status_code}", debug)

        if response.status_code == 200:
            print("State deleted successfully")
        else:
            print(f"Error: {response.status_code}")
            print(json.dumps(response.json(), indent=2))

    @staticmethod
    @contextmanager
    def _temp_archive(output):
        """Build the archive next to the output and replace it only on success."""
        output_dir = os.path.dirname(os.path.abspath(output)) or "."
        descriptor, temp_path = tempfile.mkstemp(
            dir=output_dir, prefix=".tsm-backup-", suffix=".zip"
        )
        os.close(descriptor)
        try:
            with zipfile.ZipFile(temp_path, "w", zipfile.ZIP_DEFLATED) as archive:
                yield archive
            os.replace(temp_path, output)
        except BaseException:
            if os.path.exists(temp_path):
                os.remove(temp_path)
            raise

    @staticmethod
    def _finish_archive(archive, manifest, failures):
        archive.writestr("MANIFEST.sha256", "".join(manifest))
        if failures:
            archive.writestr("BACKUP_ERRORS.txt", "\n".join(failures) + "\n")

    @staticmethod
    def _record_backup_receipt(headers, keys, debug=False):
        """Record the state keys this backup stored, so the migration can trust them."""
        url = f"{BASE_URL}/api/v1/maintenance/backup-receipt"
        debug_print(f"Sending request to {url}", debug)
        debug_print(f"Headers: {redact_headers(headers)}", debug)
        try:
            response = requests.post(
                url,
                headers=headers,
                json={"keys": list(keys)},
                timeout=REQUEST_TIMEOUT,
            )
        except requests.RequestException as error:
            print(
                "Backup saved, but the backup receipt was not recorded: "
                f"{error.__class__.__name__}"
            )
            return False
        debug_print(f"Response status code: {response.status_code}", debug)
        if response.status_code != 200:
            print(
                "Backup saved, but the backup receipt was not recorded: "
                f"HTTP {response.status_code}"
            )
            return False
        return True

    @staticmethod
    def _fetch_state_keys(headers, project=None, debug=False):
        list_url = f"{BASE_URL}/api/v1/states"
        debug_print(f"Sending request to {list_url}", debug)
        debug_print(f"Headers: {redact_headers(headers)}", debug)
        request_kwargs = {"headers": headers, "timeout": REQUEST_TIMEOUT}
        if project is not None:
            request_kwargs["params"] = {"project": project}
        try:
            list_response = requests.get(list_url, **request_kwargs)
        except requests.RequestException as error:
            return None, f"Error listing states: {error.__class__.__name__}"
        debug_print(f"Response status code: {list_response.status_code}", debug)
        if list_response.status_code != 200:
            return None, f"Error listing states: {list_response.status_code}"
        try:
            keys = list_response.json()
        except ValueError:
            return None, "Error listing states: unexpected response"
        if not isinstance(keys, list):
            return None, "Error listing states: unexpected response"
        return keys, None

    @staticmethod
    def _fetch_state(headers, key, debug=False):
        """Fetch one state with the download retry rules.

        Returns ``(body, etag, failure)``. Exactly one of ``body`` and
        ``failure`` is None. ``etag`` is the X-State-Etag response header, or
        None when the server did not send one.
        """
        state_url = f"{BASE_URL}/api/v1/states/{urllib.parse.quote(key, safe='/')}"
        debug_print(f"Sending request to {state_url}", debug)
        debug_print(f"Headers: {redact_headers(headers)}", debug)
        body = None
        etag = None
        failure = None
        for attempt in range(MAX_ATTEMPTS):
            try:
                state_response = requests.get(
                    state_url, headers=headers, timeout=REQUEST_TIMEOUT
                )
            except requests.RequestException as error:
                failure = f"{key}\t{error.__class__.__name__}"
                retry = True
            else:
                debug_print(
                    f"Response status code: {state_response.status_code}", debug
                )
                if state_response.status_code == 200:
                    candidate = state_response.content
                    try:
                        json.loads(candidate)
                    except (TypeError, ValueError):
                        failure = f"{key}\tinvalid JSON"
                        retry = True
                    else:
                        body = candidate
                        response_headers = getattr(state_response, "headers", None)
                        if response_headers is not None:
                            etag = response_headers.get("X-State-Etag")
                        retry = False
                else:
                    failure = f"{key}\tHTTP {state_response.status_code}"
                    retry = 500 <= state_response.status_code < 600

            if body is not None or not retry:
                break
            if attempt < MAX_ATTEMPTS - 1:
                time.sleep(2 ** attempt)
                debug_print(
                    f"Retrying {key} after attempt {attempt + 1}", debug
                )
        return body, etag, failure

    @staticmethod
    def _fetch_project_archive(headers, project, debug=False):
        """Fetch and validate one project ZIP, retrying transient failures."""
        url = f"{BASE_URL}/api/v1/backup/states"
        debug_print(f"Sending request to {url} for project {project}", debug)
        debug_print(f"Headers: {redact_headers(headers)}", debug)
        failure = None
        for attempt in range(MAX_ATTEMPTS):
            retry = False
            try:
                response = requests.get(
                    url,
                    headers=headers,
                    params={"project": project},
                    timeout=REQUEST_TIMEOUT,
                )
            except requests.RequestException as error:
                failure = error.__class__.__name__
                retry = True
            else:
                debug_print(f"Response status code: {response.status_code}", debug)
                if response.status_code == 200:
                    archive = None
                    try:
                        archive = zipfile.ZipFile(io.BytesIO(response.content))
                        bad_entry = archive.testzip()
                        if bad_entry is not None:
                            raise zipfile.BadZipFile(bad_entry)
                    except (
                        zipfile.BadZipFile,
                        zipfile.LargeZipFile,
                        OSError,
                        EOFError,
                        ValueError,
                    ):
                        if archive is not None:
                            archive.close()
                        failure = "invalid zip"
                        retry = True
                    else:
                        return archive, None
                else:
                    failure = f"HTTP {response.status_code}"
                    retry = 500 <= response.status_code < 600

            if not retry:
                break
            if attempt < MAX_ATTEMPTS - 1:
                time.sleep(2 ** attempt)
                debug_print(
                    f"Retrying backup of {project} after attempt {attempt + 1}", debug
                )
        return None, failure

    @staticmethod
    def _projects_from_keys(keys, project):
        if project is not None:
            return [project]
        projects = set()
        for key in keys:
            if not isinstance(key, str):
                continue
            first = key.split("/", 1)[0]
            if first:
                projects.add(first)
        return sorted(projects)

    @staticmethod
    def _download_server_archive(output, headers, keys, project, debug=False):
        projects = StateManager._projects_from_keys(keys, project)
        stored = 0
        failures = []
        manifest = []
        stored_keys = []
        with StateManager._temp_archive(output) as archive:
            for name in projects:
                project_archive, failure = StateManager._fetch_project_archive(
                    headers, name, debug
                )
                if project_archive is None:
                    failures.append(f"{name}/\t{failure}")
                    print(f"{name}/: failed ({failure})")
                    continue
                entries = 0
                try:
                    for info in project_archive.infolist():
                        body = project_archive.read(info)
                        if info.filename == "BACKUP_ERRORS.txt":
                            for line in body.decode("utf-8", "replace").splitlines():
                                if line.strip():
                                    failures.append(line)
                            continue
                        archive.writestr(info.filename, body)
                        manifest.append(
                            f"{hashlib.sha256(body).hexdigest()}  {info.filename}\n"
                        )
                        if info.filename != "MANIFEST.sha256":
                            stored_keys.append(info.filename)
                        entries += 1
                        stored += 1
                finally:
                    project_archive.close()
                print(f"{name}/: {entries} state(s)")
            StateManager._finish_archive(archive, manifest, failures)

        receipt_failed = False
        if not failures:
            receipt_failed = not StateManager._record_backup_receipt(
                headers, stored_keys, debug
            )
        failure_count = len(failures) + (1 if receipt_failed else 0)
        print(
            f"Backup written to {output}: {stored} state(s), {failure_count} failure(s)."
        )
        return failure_count

    @staticmethod
    def download_all_states(
        output="terraform_states_backup.zip", server=False, project=None, debug=False
    ):
        headers = {
            "Authorization": get_auth_header()
        }

        keys, list_failure = StateManager._fetch_state_keys(headers, project, debug)
        if list_failure is not None:
            print(list_failure)
            return 1

        if server:
            return StateManager._download_server_archive(
                output, headers, keys, project, debug
            )

        # Client mode downloads each state separately, so the server never has
        # to build a large archive. A project only narrows what is downloaded.
        if project is not None:
            keys = [
                key
                for key in keys
                if isinstance(key, str) and key.startswith(f"{project}/")
            ]

        # Write each state into the archive as soon as it arrives, so memory use
        # stays at one state no matter how large the bucket is.
        stored = 0
        failures = []
        manifest = []
        stored_keys = []
        with StateManager._temp_archive(output) as archive:
            for key in keys:
                body, _, failure = StateManager._fetch_state(headers, key, debug)
                if body is None:
                    failures.append(failure)
                    debug_print(f"Failed to download {key}: {failure}", debug)
                    continue
                archive.writestr(key, body)
                if key not in ("MANIFEST.sha256", "BACKUP_ERRORS.txt"):
                    stored_keys.append(key)
                manifest.append(f"{hashlib.sha256(body).hexdigest()}  {key}\n")
                stored += 1
            StateManager._finish_archive(archive, manifest, failures)

        receipt_failed = False
        if not failures:
            receipt_failed = not StateManager._record_backup_receipt(
                headers, stored_keys, debug
            )
        failure_count = len(failures) + (1 if receipt_failed else 0)
        print(
            f"Backup written to {output}: {stored} state(s), {failure_count} failure(s)."
        )
        return failure_count

    # ---- incremental repository -------------------------------------------

    @staticmethod
    def _write_atomic(path, data):
        """Write bytes or text next to the target and replace it on success."""
        directory = os.path.dirname(os.path.abspath(path))
        os.makedirs(directory, exist_ok=True)
        descriptor, temp_path = tempfile.mkstemp(dir=directory, prefix=".tsm-")
        try:
            with os.fdopen(descriptor, "wb") as handle:
                handle.write(
                    data if isinstance(data, bytes) else data.encode("utf-8")
                )
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temp_path, path)
        except BaseException:
            if os.path.exists(temp_path):
                os.remove(temp_path)
            raise

    @staticmethod
    def _backup_object_path(repo, digest):
        return os.path.join(repo, "objects", digest[:2], digest)

    @staticmethod
    def _store_object(repo, digest, body):
        path = StateManager._backup_object_path(repo, digest)
        if os.path.exists(path):
            return
        StateManager._write_atomic(path, body)

    @staticmethod
    def _load_snapshots(repo):
        directory = os.path.join(repo, "snapshots")
        if not os.path.isdir(directory):
            return []
        snapshots = []
        for name in sorted(os.listdir(directory)):
            if not name.endswith(".json"):
                continue
            try:
                with open(os.path.join(directory, name), encoding="utf-8") as handle:
                    payload = json.load(handle)
            except (OSError, ValueError):
                continue
            if isinstance(payload, dict):
                snapshots.append(payload)
        return snapshots

    @staticmethod
    def _latest_snapshot(snapshots, project):
        for snapshot in reversed(snapshots):
            if snapshot.get("project") == project:
                return snapshot
        return None

    @staticmethod
    def _known_versions(repo, snapshots):
        """Map (key, etag) to the object metadata already stored by a snapshot."""
        known = {}
        for snapshot in snapshots:
            states = snapshot.get("states")
            if not isinstance(states, dict):
                continue
            for key, info in states.items():
                if not isinstance(info, dict):
                    continue
                etag = info.get("etag")
                digest = info.get("sha256")
                if etag is None or not isinstance(digest, str):
                    continue
                if not os.path.isfile(StateManager._backup_object_path(repo, digest)):
                    continue
                known[(key, etag)] = {"sha256": digest, "size": info.get("size")}
        return known

    @staticmethod
    def _snapshot_is_current(repo, snapshot, entries):
        states = snapshot.get("states")
        if not isinstance(states, dict) or snapshot.get("failures"):
            return False
        stored = set()
        for key, info in states.items():
            if not isinstance(info, dict):
                return False
            digest = info.get("sha256")
            if not isinstance(digest, str):
                return False
            if not os.path.isfile(StateManager._backup_object_path(repo, digest)):
                return False
            stored.add((key, info.get("etag")))
        listed = {(entry["key"], entry.get("etag")) for entry in entries}
        return listed == stored

    @staticmethod
    def _next_snapshot_id(repo):
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        directory = os.path.join(repo, "snapshots")
        counter = 0
        while os.path.exists(os.path.join(directory, f"{stamp}-{counter:02d}.json")):
            counter += 1
        return f"{stamp}-{counter:02d}"

    @staticmethod
    def backup_incremental(repo, project=None, debug=False):
        """Back up only state versions a local repository does not have yet.

        The server listing carries every object's etag. A (key, etag) pair that
        an existing snapshot already recorded is reused instead of downloaded,
        so a run where nothing changed writes nothing at all.
        """
        repo = os.path.abspath(repo)
        marker = os.path.join(repo, "tsm-backup.json")
        if os.path.exists(repo) and not os.path.isdir(repo):
            print(f"Error: {repo} is not a tsm backup repository.")
            return 1
        if os.path.isdir(repo) and os.listdir(repo):
            if not os.path.isfile(marker):
                print(
                    f"Error: {repo} is not a tsm backup repository "
                    "(tsm-backup.json is missing)."
                )
                return 1
        else:
            os.makedirs(repo, exist_ok=True)
            StateManager._write_atomic(marker, json.dumps({"version": 1}) + "\n")

        headers = {
            "Authorization": get_auth_header()
        }
        url = f"{BASE_URL}/api/v1/states"
        params = {"detail": "1"}
        if project is not None:
            params["project"] = project
        debug_print(f"Sending request to {url}", debug)
        debug_print(f"Headers: {redact_headers(headers)}", debug)
        debug_print(f"Params: {params}", debug)
        try:
            response = requests.get(
                url,
                headers=headers,
                params=params,
                timeout=REQUEST_TIMEOUT,
            )
        except requests.RequestException as error:
            print(f"Error listing states: {error.__class__.__name__}")
            return 1
        debug_print(f"Response status code: {response.status_code}", debug)
        if response.status_code != 200:
            print(f"Error listing states: {response.status_code}")
            return 1
        try:
            entries = response.json()
        except ValueError:
            print("Error listing states: unexpected response")
            return 1
        if not isinstance(entries, list):
            print("Error listing states: unexpected response")
            return 1
        if any(not isinstance(entry, dict) for entry in entries):
            print(
                "This tsm server does not support detailed state listings. "
                "Please upgrade the tsm server to use incremental backups."
            )
            return 1
        if any(not isinstance(entry.get("key"), str) for entry in entries):
            print("Error listing states: unexpected response")
            return 1
        if project is not None:
            prefix = f"{project}/"
            entries = [entry for entry in entries if entry["key"].startswith(prefix)]

        snapshots = StateManager._load_snapshots(repo)
        latest = StateManager._latest_snapshot(snapshots, project)
        if latest is not None and StateManager._snapshot_is_current(
            repo, latest, entries
        ):
            print(f"Up to date: {len(entries)} state version(s) already stored.")
            return 0

        known = StateManager._known_versions(repo, snapshots)
        states = {}
        failures = []
        downloaded = 0
        reused = 0
        for entry in entries:
            key = entry["key"]
            listed_etag = entry.get("etag")
            known_info = None
            if listed_etag is not None:
                known_info = known.get((key, listed_etag))
            if known_info is not None:
                states[key] = {
                    "etag": listed_etag,
                    "sha256": known_info["sha256"],
                    "size": known_info["size"],
                }
                reused += 1
                continue

            body, served_etag, failure = StateManager._fetch_state(
                headers, key, debug
            )
            if body is None:
                failures.append(failure)
                debug_print(f"Failed to download {key}: {failure}", debug)
                continue
            digest = hashlib.sha256(body).hexdigest()
            StateManager._store_object(repo, digest, body)
            states[key] = {
                "etag": served_etag,
                "sha256": digest,
                "size": len(body),
            }
            downloaded += 1

        # Record the receipt before the snapshot, so a receipt that could not
        # be recorded is a failure in the snapshot and the next run is not a
        # no-op: it reuses every object and tries the receipt again.
        if not failures and not StateManager._record_backup_receipt(
            headers, states.keys(), debug
        ):
            failures.append("<backup receipt>\tnot recorded")

        snapshot_id = StateManager._next_snapshot_id(repo)
        snapshot = {
            "version": 1,
            "created": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "project": project,
            "states": states,
            "failures": failures,
        }
        snapshot_path = os.path.join(repo, "snapshots", f"{snapshot_id}.json")
        StateManager._write_atomic(
            snapshot_path, json.dumps(snapshot, indent=2, sort_keys=True) + "\n"
        )

        failure_count = len(failures)
        print(
            f"Backup {snapshot_id}: downloaded {downloaded}, reused {reused}, "
            f"failures {failure_count}."
        )
        return failure_count

    @staticmethod
    def export_backup(repo, output, snapshot=None, debug=False):
        """Write a ZIP from one snapshot, verifying every object's sha256."""
        repo = os.path.abspath(repo)
        snapshots_dir = os.path.join(repo, "snapshots")
        if snapshot is not None:
            snapshot_path = os.path.join(snapshots_dir, f"{snapshot}.json")
        else:
            if not os.path.isdir(snapshots_dir):
                print(f"Error: no snapshots found in {repo}.")
                return 1
            names = sorted(
                name
                for name in os.listdir(snapshots_dir)
                if name.endswith(".json")
            )
            if not names:
                print(f"Error: no snapshots found in {repo}.")
                return 1
            snapshot_path = os.path.join(snapshots_dir, names[-1])
        if not os.path.isfile(snapshot_path):
            print(f"Error: snapshot {snapshot_path} was not found.")
            return 1
        try:
            with open(snapshot_path, encoding="utf-8") as handle:
                payload = json.load(handle)
        except (OSError, ValueError):
            print(f"Error: snapshot {snapshot_path} is not valid JSON.")
            return 1
        states = payload.get("states") if isinstance(payload, dict) else None
        if not isinstance(states, dict):
            print(f"Error: snapshot {snapshot_path} has no states.")
            return 1

        if payload.get("failures"):
            print(
                f"Warning: snapshot {snapshot_path} is incomplete, "
                f"{len(payload['failures'])} failure(s) were recorded when it was taken."
            )
        debug_print(f"Writing {output} from {snapshot_path}", debug)
        try:
            with StateManager._temp_archive(output) as archive:
                manifest = []
                for key in sorted(states):
                    info = states[key]
                    digest = info.get("sha256") if isinstance(info, dict) else None
                    if not isinstance(digest, str):
                        print(f"{key}: no sha256 recorded")
                        raise _BackupExportError(key)
                    object_file = StateManager._backup_object_path(repo, digest)
                    try:
                        with open(object_file, "rb") as handle:
                            body = handle.read()
                    except OSError:
                        print(f"{key}: object file is missing")
                        raise _BackupExportError(key)
                    if hashlib.sha256(body).hexdigest() != digest:
                        print(f"{key}: sha256 mismatch")
                        raise _BackupExportError(key)
                    archive.writestr(key, body)
                    manifest.append(f"{digest}  {key}\n")
                StateManager._finish_archive(archive, manifest, [])
        except _BackupExportError:
            return 1
        print(f"Exported {len(states)} state(s) to {output}.")
        return 0
