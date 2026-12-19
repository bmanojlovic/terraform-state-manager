import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/index';
import { hashPassword } from '../src/utils';
import type { Env } from '../src/types';

const ADMIN_TOKEN = 'test-admin-token';
const BASE_URL = 'http://example.com';
const EXECUTION_CTX = {
	waitUntil() {},
	passThroughOnException() {},
};

const DB = (env as unknown as { DB: D1Database }).DB;
const BUCKET = (env as unknown as { BUCKET: R2Bucket }).BUCKET;
const TEST_ENV = { ...env, AUTH_TOKEN: ADMIN_TOKEN } as unknown as Env;
const fetchWorker = worker.fetch as unknown as (
	request: Request,
	env: Env,
	ctx: { waitUntil(): void; passThroughOnException(): void },
) => Promise<Response>;

const basic = (username: string, password: string) => `Basic ${btoa(`${username}:${password}`)}`;
const bearer = (token: string) => `Bearer ${token}`;

type CallOptions = {
	auth?: string;
	body?: unknown;
};

async function call(method: string, path: string, options: CallOptions = {}): Promise<Response> {
	const headers: Record<string, string> = {};
	if (options.auth) {
		headers.Authorization = options.auth;
	}

	let body: BodyInit | undefined;
	if (options.body !== undefined) {
		headers['Content-Type'] = 'application/json';
		body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
	}

	const request = new Request(`${BASE_URL}${path}`, { method, headers, body });
	return fetchWorker(request, TEST_ENV, EXECUTION_CTX);
}

async function countRows(table: 'auth' | 'locks' | 'config'): Promise<number> {
	const row = await DB.prepare(`SELECT COUNT(*) AS count FROM ${table}`).first<{ count: number }>();
	return row?.count ?? 0;
}

async function rowFor(table: 'auth' | 'locks' | 'config', column: string, value: string): Promise<Record<string, unknown> | null> {
	const row = await DB.prepare(`SELECT * FROM ${table} WHERE ${column} = ?`).bind(value).first<Record<string, unknown>>();
	return row ?? null;
}

async function configValue(): Promise<string | null> {
	const row = await rowFor('config', 'key', 'keepLast');
	return row ? String(row.value) : null;
}

async function lockFor(project: string, name: string): Promise<Record<string, unknown> | null> {
	const row = await DB.prepare('SELECT * FROM locks WHERE project = ? AND name = ?')
		.bind(project, name)
		.first<Record<string, unknown>>();
	return row ?? null;
}

async function r2Text(key: string): Promise<string | null> {
	const object = await BUCKET.get(key);
	return object ? await object.text() : null;
}

async function listR2Keys(): Promise<string[]> {
	const keys: string[] = [];
	let cursor: string | undefined;
	do {
		const listed = await BUCKET.list({ cursor });
		keys.push(...listed.objects.map((object) => object.key));
		cursor = listed.truncated ? listed.cursor : undefined;
	} while (cursor);
	return keys;
}

async function clearBucket(): Promise<void> {
	let cursor: string | undefined;
	do {
		const listed = await BUCKET.list({ cursor });
		const keys = listed.objects.map((object) => object.key);
		if (keys.length > 0) {
			await BUCKET.delete(keys);
		}
		cursor = listed.truncated ? listed.cursor : undefined;
	} while (cursor);
}

const SEED_USERS: Array<[username: string, password: string, project: string, role: string]> = [
	['alice', 'alice-pw', 'alpha', 'user'],
	['bob', 'bob-pw', 'beta', 'user'],
	['root', 'root-pw', 'all', 'admin'],
];

const STATE_ALPHA = '{"owner":"alpha"}';
const STATE_BETA = '{"owner":"beta"}';
const STATE_BETA_PROD = '{"owner":"beta-prod"}';

async function resetFixtures(): Promise<void> {
	await DB.batch([DB.prepare('DELETE FROM auth'), DB.prepare('DELETE FROM locks'), DB.prepare('DELETE FROM config')]);
	await clearBucket();

	for (const [username, password, project, role] of SEED_USERS) {
		const hashedPassword = await hashPassword(password);
		await DB.prepare('INSERT INTO auth (username, password, project, role) VALUES (?, ?, ?, ?)')
			.bind(username, hashedPassword, project, role)
			.run();
	}

	await BUCKET.put('alpha/terraform.tfstate', STATE_ALPHA);
	await BUCKET.put('beta/terraform.tfstate', STATE_BETA);
	await BUCKET.put('beta/env/prod.tfstate', STATE_BETA_PROD);

	await DB.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('keepLast', '5')").run();
}

beforeEach(async () => {
	await resetFixtures();
});

describe('A. Authentication basics', () => {
	it('A1: rejects a state request with no Authorization header', async () => {
		const response = await call('GET', '/api/v1/states/alpha/terraform.tfstate');
		expect(response.status).toBe(401);
	});

	it('A2: rejects an invalid Bearer token', async () => {
		const response = await call('GET', '/api/v1/states/alpha/terraform.tfstate', { auth: bearer('wrong-token') });
		expect(response.status).toBe(401);
	});

	it('A3: rejects a Basic request with the wrong password', async () => {
		const response = await call('GET', '/api/v1/states/alpha/terraform.tfstate', { auth: basic('alice', 'wrong-pw') });
		expect(response.status).toBe(401);
	});

	it('A4: rejects Basic auth for an unknown user', async () => {
		const response = await call('GET', '/api/v1/states/alpha/terraform.tfstate', { auth: basic('nobody', 'whatever') });
		expect(response.status).toBe(401);
	});

	it('A5: rejects a malformed Authorization scheme', async () => {
		const response = await call('GET', '/api/v1/states/alpha/terraform.tfstate', { auth: 'Token xyz' });
		expect(response.status).toBe(401);
	});

	it('A6: an empty Bearer token never matches, even when AUTH_TOKEN is unset or empty', async () => {
		// 'Bearer  x' (two spaces) splits into an empty token.
		for (const secret of ['', undefined]) {
			for (const header of ['Bearer ', 'Bearer  x']) {
				const request = new Request(`${BASE_URL}/api/v1/states/beta/terraform.tfstate`, {
					headers: { Authorization: header },
				});
				const response = await fetchWorker(request, { ...env, AUTH_TOKEN: secret } as unknown as Env, EXECUTION_CTX);
				expect.soft(response.status, `AUTH_TOKEN=${JSON.stringify(secret)} header=${JSON.stringify(header)}`).toBe(401);
			}
		}
	});

	it('A7: a created user can log in with a password that contains colons', async () => {
		const create = await call('POST', '/api/v1/users', {
			auth: bearer(ADMIN_TOKEN),
			body: { username: 'carol', password: 'pa:ss:word', project: 'alpha', role: 'user' },
		});
		expect(create.status).toBe(201);

		const withFullPassword = await call('GET', '/api/v1/states/alpha/terraform.tfstate', {
			auth: basic('carol', 'pa:ss:word'),
		});
		expect.soft(withFullPassword.status).toBe(200);
		expect.soft(await withFullPassword.text()).toBe(STATE_ALPHA);

		const withTruncatedPassword = await call('GET', '/api/v1/states/alpha/terraform.tfstate', {
			auth: basic('carol', 'pa'),
		});
		expect(withTruncatedPassword.status).toBe(401);
	});

	it('A8: a Basic header that is not valid base64 or has no colon is rejected with 401', async () => {
		const invalidBase64 = await call('GET', '/api/v1/states/alpha/terraform.tfstate', { auth: 'Basic %%%' });
		expect.soft(invalidBase64.status).toBe(401);

		const noColon = await call('GET', '/api/v1/states/alpha/terraform.tfstate', { auth: `Basic ${btoa('nocolon')}` });
		expect.soft(noColon.status).toBe(401);
	});

	it('A9: Bearer comparison accepts only the exact token', async () => {
		const correct = await call('GET', '/api/v1/states', { auth: bearer(ADMIN_TOKEN) });
		expect(correct.status).toBe(200);

		const variants = [
			`${ADMIN_TOKEN}x`,
			ADMIN_TOKEN.slice(0, -1),
			`${ADMIN_TOKEN.slice(0, -1)}Z`,
		];
		for (const token of variants) {
			const response = await call('GET', '/api/v1/states', { auth: bearer(token) });
			expect.soft(response.status, `token ${JSON.stringify(token)} must be rejected`).toBe(401);
		}
	});
});

describe('B. State routes, own project (positive controls)', () => {
	it('B1: alice can read her own project state', async () => {
		const response = await call('GET', '/api/v1/states/alpha/terraform.tfstate', { auth: basic('alice', 'alice-pw') });
		expect(response.status).toBe(200);
		expect(await response.text()).toBe(STATE_ALPHA);
	});

	it('B2: alice can write her own project state', async () => {
		const newState = '{"owner":"alice-updated"}';
		const response = await call('POST', '/api/v1/states/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			body: newState,
		});
		expect(response.status).toBe(200);
		expect(await r2Text('alpha/terraform.tfstate')).toBe(newState);
	});

	it('B3: alice can delete her own project state', async () => {
		const response = await call('DELETE', '/api/v1/states/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
		});
		expect(response.status).toBe(200);
		expect(await r2Text('alpha/terraform.tfstate')).toBeNull();
	});

	it('B4: alice only sees state keys from her own project when listing', async () => {
		const response = await call('GET', '/api/v1/states', { auth: basic('alice', 'alice-pw') });
		expect(response.status).toBe(200);
		const keys = (await response.json()) as string[];
		expect(keys.length).toBeGreaterThan(0);
		expect(keys.every((key) => key.startsWith('alpha/'))).toBe(true);
		expect(keys.some((key) => key.startsWith('beta/'))).toBe(false);
	});

	it('B5: the Bearer admin can read any project state', async () => {
		const response = await call('GET', '/api/v1/states/beta/terraform.tfstate', { auth: bearer(ADMIN_TOKEN) });
		expect(response.status).toBe(200);
		expect(await response.text()).toBe(STATE_BETA);
	});

	it('B6: an admin user can read any project state', async () => {
		const response = await call('GET', '/api/v1/states/beta/env/prod.tfstate', { auth: basic('root', 'root-pw') });
		expect(response.status).toBe(200);
		expect(await response.text()).toBe(STATE_BETA_PROD);
	});
});

describe('C. State routes, other project (must be denied)', () => {
	it('C1: alice cannot read beta state', async () => {
		const response = await call('GET', '/api/v1/states/beta/terraform.tfstate', { auth: basic('alice', 'alice-pw') });
		const body = await response.text();
		expect.soft(response.status).toBe(403);
		expect.soft(body).not.toContain('beta');
	});

	it('C2: alice cannot read nested beta state', async () => {
		const response = await call('GET', '/api/v1/states/beta/env/prod.tfstate', { auth: basic('alice', 'alice-pw') });
		const body = await response.text();
		expect.soft(response.status).toBe(403);
		expect.soft(body).not.toContain('beta-prod');
	});

	it('C3: alice cannot write beta state and beta state is unchanged', async () => {
		const response = await call('POST', '/api/v1/states/beta/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			body: '{"owner":"alice-was-here"}',
		});
		expect.soft(response.status).toBe(403);
		expect.soft(await r2Text('beta/terraform.tfstate')).toBe(STATE_BETA);
	});

	it('C4: alice cannot delete beta state and the object still exists', async () => {
		const response = await call('DELETE', '/api/v1/states/beta/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
		});
		expect.soft(response.status).toBe(403);
		expect.soft(await r2Text('beta/terraform.tfstate')).toBe(STATE_BETA);
	});

	it('C5: path traversal does not expose beta state', async () => {
		const paths = [
			'/api/v1/states/alpha/../beta/terraform.tfstate',
			'/api/v1/states/alpha/%2e%2e/beta/terraform.tfstate',
		];

		for (const path of paths) {
			const response = await call('GET', path, { auth: basic('alice', 'alice-pw') });
			const body = await response.text();
			expect.soft([403, 404], `expected denial for ${path}, got ${response.status}`).toContain(response.status);
			expect.soft(body, `beta content leaked for ${path}`).not.toContain('"owner":"beta"');
		}
	});

	it('C6: percent-encoded beta project name cannot read beta state', async () => {
		const response = await call('GET', '/api/v1/states/bet%61/terraform.tfstate', { auth: basic('alice', 'alice-pw') });
		const body = await response.text();
		expect.soft(response.status).toBe(403);
		expect.soft(body).not.toContain('"owner":"beta"');
	});

	it('C7: a double slash before the project name cannot read beta state', async () => {
		const response = await call('GET', '/api/v1/states//beta/terraform.tfstate', { auth: basic('alice', 'alice-pw') });
		const body = await response.text();
		expect.soft(response.status).not.toBe(200);
		expect.soft(body).not.toContain('"owner":"beta"');
	});

	it('C8: a double slash before the states segment cannot read beta state', async () => {
		const response = await call('GET', '/api/v1//states/beta/terraform.tfstate', { auth: basic('alice', 'alice-pw') });
		const body = await response.text();
		expect.soft(response.status).not.toBe(200);
		expect.soft(body).not.toContain('"owner":"beta"');
	});

	it('C9: percent-encoded beta project name cannot write or delete beta state', async () => {
		const write = await call('POST', '/api/v1/states/bet%61/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			body: '{"owner":"alice-was-here"}',
		});
		expect.soft(write.status).not.toBe(200);
		expect.soft(await r2Text('beta/terraform.tfstate')).toBe(STATE_BETA);

		const remove = await call('DELETE', '/api/v1/states/bet%61/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
		});
		expect.soft(remove.status).not.toBe(200);
		expect.soft(await r2Text('beta/terraform.tfstate')).toBe(STATE_BETA);
	});

	it('C10: percent-encoded own project name still works', async () => {
		const response = await call('GET', '/api/v1/states/alph%61/terraform.tfstate', { auth: basic('alice', 'alice-pw') });
		expect.soft(response.status).toBe(200);
		expect.soft(await response.text()).toBe(STATE_ALPHA);
	});

	it('C11: a user whose project is literally states cannot read beta state', async () => {
		const hashedPassword = await hashPassword('steve-pw');
		await DB.prepare('INSERT INTO auth (username, password, project, role) VALUES (?, ?, ?, ?)')
			.bind('steve', hashedPassword, 'states', 'user')
			.run();

		const response = await call('GET', '/api/v1/states/beta/terraform.tfstate', { auth: basic('steve', 'steve-pw') });
		const body = await response.text();
		expect.soft(response.status).toBe(403);
		expect.soft(body).not.toContain('"owner":"beta"');
	});

	it('C12: encoded line breaks in the path never skip auth middleware (GHSA-h7mg-cq63-vhpq)', async () => {
		const lineBreaks = ['%0A', '%0D', '%E2%80%A8', '%E2%80%A9'];
		for (const t of lineBreaks) {
			for (const path of [
				`/api/v1/states/beta/terraform${t}.tfstate`,
				`/api/v1/states/beta${t}/terraform.tfstate`,
				`/api/v1/lock/beta/terraform${t}.tfstate`,
				`/api/v1/backup/states${t}`,
				`/api/v1/config/retention${t}`,
			]) {
				for (const auth of [undefined, basic('alice', 'alice-pw')]) {
					const response = await call('GET', path, { auth });
					const body = await response.text();
					expect.soft(response.status, `${path} auth=${auth ? 'alice' : 'none'}`).not.toBe(200);
					expect.soft(body, `${path} leaked beta`).not.toContain('"owner":"beta');
				}
			}
		}
	});
});

describe('D. Lock routes, other project', () => {
	it('D1: alice cannot lock beta state and no lock row is created', async () => {
		const response = await call('POST', '/api/v1/lock/beta/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			body: { ID: 'alice-lock' },
		});
		expect.soft(response.status).toBe(403);
		expect.soft(await lockFor('beta', 'terraform.tfstate')).toBeNull();
		expect.soft(await countRows('locks')).toBe(0);
	});

	it('D2: alice cannot release bob lock on beta state', async () => {
		const acquire = await call('POST', '/api/v1/lock/beta/terraform.tfstate', {
			auth: basic('bob', 'bob-pw'),
			body: { ID: 'bob-lock' },
		});
		expect(acquire.status).toBe(200);

		const response = await call('DELETE', '/api/v1/lock/beta/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			body: { ID: 'bob-lock' },
		});
		expect.soft(response.status).toBe(403);
		expect.soft(await lockFor('beta', 'terraform.tfstate')).not.toBeNull();
	});

	it('D3: alice cannot release bob lock through the unlock alias', async () => {
		const acquire = await call('POST', '/api/v1/lock/beta/terraform.tfstate', {
			auth: basic('bob', 'bob-pw'),
			body: { ID: 'bob-lock' },
		});
		expect(acquire.status).toBe(200);

		const response = await call('DELETE', '/api/v1/unlock/beta/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			body: { ID: 'bob-lock' },
		});
		expect.soft(response.status).toBe(403);
		expect.soft(await lockFor('beta', 'terraform.tfstate')).not.toBeNull();
	});

	it('D4: alice cannot read lock info for beta state', async () => {
		const response = await call('GET', '/api/v1/lock/beta/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
		});
		expect.soft(response.status).toBe(403);
	});

	it('D5: alice can acquire and release a lock on her own state', async () => {
		const acquire = await call('POST', '/api/v1/lock/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			body: { ID: 'alice-lock' },
		});
		expect(acquire.status).toBe(200);

		const release = await call('DELETE', '/api/v1/lock/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			body: { ID: 'alice-lock' },
		});
		expect(release.status).toBe(200);
		expect(await lockFor('alpha', 'terraform.tfstate')).toBeNull();
	});
});

describe('E. Initial admin creation', () => {
	const initBody = { username: 'mallory', password: 'pw' };

	it('E1: /config/init requires authentication and creates no user without it', async () => {
		const response = await call('POST', '/config/init', { body: initBody });
		expect.soft(response.status).toBe(401);
		expect.soft(await rowFor('auth', 'username', 'mallory')).toBeNull();
	});

	it('E2: a non-admin cannot create the initial admin user', async () => {
		const response = await call('POST', '/config/init', {
			auth: basic('alice', 'alice-pw'),
			body: initBody,
		});
		expect.soft(response.status).toBe(403);
		expect.soft(await rowFor('auth', 'username', 'mallory')).toBeNull();
	});

	it('E3: the Bearer admin can create the initial admin user', async () => {
		const response = await call('POST', '/config/init', {
			auth: bearer(ADMIN_TOKEN),
			body: initBody,
		});
		expect.soft(response.status).toBe(201);

		const mallory = await rowFor('auth', 'username', 'mallory');
		expect(mallory).not.toBeNull();
		expect(mallory?.role).toBe('admin');
	});

	it('E4: an admin Basic user cannot create the initial admin user', async () => {
		const response = await call('POST', '/config/init', {
			auth: basic('root', 'root-pw'),
			body: initBody,
		});
		expect.soft(response.status).toBe(403);
		expect.soft(await rowFor('auth', 'username', 'mallory')).toBeNull();
	});

	it('E5: an existing username is rejected with 409 and keeps its password', async () => {
		const response = await call('POST', '/config/init', {
			auth: bearer(ADMIN_TOKEN),
			body: { username: 'root', password: 'other' },
		});
		expect.soft(response.status).toBe(409);

		const withOldPassword = await call('GET', '/api/v1/users', { auth: basic('root', 'root-pw') });
		expect.soft(withOldPassword.status).toBe(200);

		const withAttemptedPassword = await call('GET', '/api/v1/users', { auth: basic('root', 'other') });
		expect.soft(withAttemptedPassword.status).toBe(401);
	});

	it('E6: a missing or empty password is rejected with 400', async () => {
		const missing = await call('POST', '/config/init', {
			auth: bearer(ADMIN_TOKEN),
			body: { username: 'mallory' },
		});
		expect.soft(missing.status).toBe(400);
		expect.soft(await rowFor('auth', 'username', 'mallory')).toBeNull();

		const empty = await call('POST', '/config/init', {
			auth: bearer(ADMIN_TOKEN),
			body: { username: 'mallory', password: '' },
		});
		expect.soft(empty.status).toBe(400);
		expect.soft(await rowFor('auth', 'username', 'mallory')).toBeNull();
	});

	it('E7: a non-JSON body is rejected with 400 and creates no user', async () => {
		const response = await call('POST', '/config/init', {
			auth: bearer(ADMIN_TOKEN),
			body: 'not json',
		});
		expect.soft(response.status).toBe(400);
		expect.soft(await rowFor('auth', 'username', 'mallory')).toBeNull();
	});

	it('E8: an invalid Bearer token cannot create the initial admin user', async () => {
		const response = await call('POST', '/config/init', {
			auth: bearer('wrong-token'),
			body: initBody,
		});
		expect.soft(response.status).toBe(401);
		expect.soft(await rowFor('auth', 'username', 'mallory')).toBeNull();
	});

	it('E9: the created admin can authenticate with Basic auth and read any project state', async () => {
		const created = await call('POST', '/config/init', {
			auth: bearer(ADMIN_TOKEN),
			body: initBody,
		});
		expect.soft(created.status).toBe(201);

		const response = await call('GET', '/api/v1/states/beta/terraform.tfstate', {
			auth: basic('mallory', 'pw'),
		});
		expect.soft(response.status).toBe(200);
		expect.soft(await response.text()).toBe(STATE_BETA);
	});
});

describe('F. Backup and config routes (admin only)', () => {
	it('F1: alice cannot download the states backup', async () => {
		const response = await call('GET', '/api/v1/backup/states', { auth: basic('alice', 'alice-pw') });
		expect.soft(response.status).toBe(403);
	});

	it('F2: alice cannot download the users backup', async () => {
		const response = await call('GET', '/api/v1/backup/users', { auth: basic('alice', 'alice-pw') });
		expect.soft(response.status).toBe(403);
	});

	it('F3: alice cannot change the retention policy and it is unchanged', async () => {
		const response = await call('POST', '/api/v1/config/retention', {
			auth: basic('alice', 'alice-pw'),
			body: { keepLast: 1 },
		});
		expect.soft(response.status).toBe(403);
		expect.soft(await configValue()).toBe('5');
	});

	it('F4: alice cannot read configuration', async () => {
		const response = await call('GET', '/api/v1/config/retention', { auth: basic('alice', 'alice-pw') });
		expect.soft(response.status).toBe(403);
	});

	it('F5: the admin can use backup and config routes', async () => {
		const backup = await call('GET', '/api/v1/backup/states', { auth: bearer(ADMIN_TOKEN) });
		expect(backup.status).toBe(200);
		expect(backup.headers.get('Content-Type')).toBe('application/zip');

		const update = await call('POST', '/api/v1/config/retention', {
			auth: bearer(ADMIN_TOKEN),
			body: { keepLast: 7 },
		});
		expect(update.status).toBe(200);
		expect(await configValue()).toBe('7');

		const read = await call('GET', '/api/v1/config/retention', { auth: bearer(ADMIN_TOKEN) });
		expect(read.status).toBe(200);
		expect(await read.json()).toMatchObject({ keepLast: 7 });
	});

	it('F6: bob (another non-admin) cannot use backup or config routes', async () => {
		const stateBackup = await call('GET', '/api/v1/backup/states', { auth: basic('bob', 'bob-pw') });
		expect.soft(stateBackup.status).toBe(403);

		const usersBackup = await call('GET', '/api/v1/backup/users', { auth: basic('bob', 'bob-pw') });
		expect.soft(usersBackup.status).toBe(403);

		const read = await call('GET', '/api/v1/config/retention', { auth: basic('bob', 'bob-pw') });
		expect.soft(read.status).toBe(403);

		const update = await call('POST', '/api/v1/config/retention', {
			auth: basic('bob', 'bob-pw'),
			body: { keepLast: 1 },
		});
		expect.soft(update.status).toBe(403);
		expect.soft(await configValue()).toBe('5');
	});

	it('F7: a Basic admin user can use backup and config routes', async () => {
		const stateBackup = await call('GET', '/api/v1/backup/states', { auth: basic('root', 'root-pw') });
		expect.soft(stateBackup.status).toBe(200);
		expect.soft(stateBackup.headers.get('Content-Type')).toBe('application/zip');

		const usersBackup = await call('GET', '/api/v1/backup/users', { auth: basic('root', 'root-pw') });
		expect.soft(usersBackup.status).toBe(200);
		expect.soft(usersBackup.headers.get('Content-Type')).toBe('application/zip');

		const update = await call('POST', '/api/v1/config/retention', {
			auth: basic('root', 'root-pw'),
			body: { keepLast: 4 },
		});
		expect.soft(update.status).toBe(200);
		expect.soft(await configValue()).toBe('4');
	});

	it('F8: backup and config routes reject requests without credentials', async () => {
		const backup = await call('GET', '/api/v1/backup/states');
		expect.soft(backup.status).toBe(401);

		const config = await call('GET', '/api/v1/config/retention');
		expect.soft(config.status).toBe(401);
	});

	it('F9: the old maxBackups config route is gone', async () => {
		for (const method of ['GET', 'POST'] as const) {
			const response = await call(method, '/api/v1/config', {
				auth: bearer(ADMIN_TOKEN),
				body: method === 'POST' ? { maxBackups: 3 } : undefined,
			});
			expect.soft(response.status, method).toBe(404);
		}
	});
});

describe('H. Routing and middleware scope', () => {
	it('H1: alice can list users without a missing project name error', async () => {
		const response = await call('GET', '/api/v1/users', { auth: basic('alice', 'alice-pw') });
		expect.soft(response.status).toBe(200);

		const body = await response.text();
		expect.soft(body).not.toContain('Missing project name');

		const users = JSON.parse(body) as Array<Record<string, unknown>>;
		expect.soft(users).toHaveLength(1);
		expect.soft(users[0].username).toBe('alice');
	});

	it('H2: an unknown path under /api/v1 without credentials returns 404', async () => {
		const response = await call('GET', '/api/v1/does-not-exist');
		expect(response.status).toBe(404);
	});

	it('H3: alice can list states and only sees keys from her own project', async () => {
		const response = await call('GET', '/api/v1/states', { auth: basic('alice', 'alice-pw') });
		expect.soft(response.status).toBe(200);

		const keys = (await response.json()) as string[];
		expect.soft(keys).toContain('alpha/terraform.tfstate');
		expect.soft(keys.every((key) => key.startsWith('alpha/'))).toBe(true);
	});

	it('H4: alice still cannot read or unlock state in another project', async () => {
		const read = await call('GET', '/api/v1/states/beta/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
		});
		expect.soft(read.status).toBe(403);

		const unlock = await call('DELETE', '/api/v1/unlock/beta/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
		});
		expect.soft(unlock.status).toBe(403);
	});
});

const INVALID_USER_BODIES: Array<[name: string, body: unknown]> = [
	['a non-string username', { username: { evil: 'x' }, password: 'pw', project: 'alpha', role: 'user' }],
	['a missing project', { username: 'gina', password: 'pw', role: 'user' }],
	['an empty password', { username: 'gina', password: '', project: 'alpha', role: 'user' }],
	['an unknown role', { username: 'gina', password: 'pw', project: 'alpha', role: 'superuser' }],
];

describe('G. User management', () => {
	it('G1: alice lists only herself without a password field', async () => {
		const response = await call('GET', '/api/v1/users', { auth: basic('alice', 'alice-pw') });
		expect(response.status).toBe(200);
		const users = (await response.json()) as Array<Record<string, unknown>>;
		expect(users).toHaveLength(1);
		expect(users[0].username).toBe('alice');
		expect(Object.prototype.hasOwnProperty.call(users[0], 'password')).toBe(false);
	});

	it('G2: the admin lists users without password fields', async () => {
		const response = await call('GET', '/api/v1/users', { auth: bearer(ADMIN_TOKEN) });
		expect(response.status).toBe(200);
		const users = (await response.json()) as Array<Record<string, unknown>>;
		expect(users.length).toBeGreaterThanOrEqual(3);
		for (const user of users) {
			expect(Object.prototype.hasOwnProperty.call(user, 'password')).toBe(false);
		}
	});

	it('G3: alice cannot create a user', async () => {
		const response = await call('POST', '/api/v1/users', {
			auth: basic('alice', 'alice-pw'),
			body: { username: 'eve', password: 'eve-pw', project: 'alpha', role: 'user' },
		});
		expect.soft(response.status).toBe(403);
		expect.soft(await rowFor('auth', 'username', 'eve')).toBeNull();
	});

	it('G4: alice cannot change bob password and bob can still log in', async () => {
		const response = await call('PUT', '/api/v1/users/bob', {
			auth: basic('alice', 'alice-pw'),
			body: { password: 'x' },
		});
		expect.soft(response.status).toBe(403);

		const bobLogin = await call('GET', '/api/v1/lock/beta/terraform.tfstate', { auth: basic('bob', 'bob-pw') });
		expect.soft(bobLogin.status).toBe(200);
	});

	it('G5: alice cannot promote herself or change her project', async () => {
		const response = await call('PUT', '/api/v1/users/alice', {
			auth: basic('alice', 'alice-pw'),
			body: { role: 'admin', project: 'all' },
		});
		expect.soft([200, 400]).toContain(response.status);

		const alice = await rowFor('auth', 'username', 'alice');
		expect.soft(alice?.role).toBe('user');
		expect.soft(alice?.project).toBe('alpha');
	});

	it('G6: alice cannot delete bob', async () => {
		const response = await call('DELETE', '/api/v1/users/bob', { auth: basic('alice', 'alice-pw') });
		expect.soft(response.status).toBe(403);
		expect.soft(await rowFor('auth', 'username', 'bob')).not.toBeNull();
	});

	it('G7: alice can change her own password', async () => {
		const response = await call('PUT', '/api/v1/users/alice', {
			auth: basic('alice', 'alice-pw'),
			body: { password: 'new-pw' },
		});
		expect(response.status).toBe(200);

		const withNewPassword = await call('GET', '/api/v1/lock/alpha/terraform.tfstate', {
			auth: basic('alice', 'new-pw'),
		});
		expect(withNewPassword.status).toBe(200);

		const withOldPassword = await call('GET', '/api/v1/lock/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
		});
		expect(withOldPassword.status).toBe(401);
	});

	it('G8: invalid create-user input is rejected with 400 and creates no row', async () => {
		for (const [name, body] of INVALID_USER_BODIES) {
			const before = await countRows('auth');
			const response = await call('POST', '/api/v1/users', { auth: bearer(ADMIN_TOKEN), body });
			expect.soft(response.status, `expected 400 for ${name}`).toBe(400);
			expect.soft(await countRows('auth'), `no row must be created for ${name}`).toBe(before);
		}

		expect.soft(await rowFor('auth', 'username', 'gina')).toBeNull();
	});

	it('G9: user route error bodies do not include a details key', async () => {
		const responses: Response[] = [];
		for (const [, body] of INVALID_USER_BODIES) {
			responses.push(await call('POST', '/api/v1/users', { auth: bearer(ADMIN_TOKEN), body }));
		}

		responses.push(
			await call('POST', '/api/v1/users', {
				auth: bearer(ADMIN_TOKEN),
				body: { username: 'root', password: 'other', project: 'all', role: 'admin' },
			}),
		);

		for (const response of responses) {
			if (response.status === 400 || response.status === 409 || response.status === 500) {
				const body = (await response.json()) as Record<string, unknown>;
				expect.soft(Object.prototype.hasOwnProperty.call(body, 'details'), `details leaked in ${response.status} body`).toBe(false);
			}
		}
	});
});

describe('S. Security review fixes', () => {
	const ADMIN = () => bearer(ADMIN_TOKEN);
	const ALICE = () => basic('alice', 'alice-pw');
	const HIST = 'alpha/terraform.tfstate.history/20261205T112233123Z';

	it('S1: a backslash spelling of the history directory cannot write or delete history', async () => {
		await BUCKET.put(HIST, 'genuine');
		const path = '/api/v1/states/alpha/terraform.tfstate.history%5C20261205T112233123Z';
		const post = await call('POST', path, { auth: ALICE(), body: '{"forged":true}' });
		expect(post.status).toBe(400);
		const del = await call('DELETE', path, { auth: ALICE() });
		expect(del.status).toBe(400);
		expect(await r2Text(HIST)).toBe('genuine');
	});

	it('S2: a state path ending in .history is reserved for writes', async () => {
		const res = await call('POST', '/api/v1/states/alpha/terraform.tfstate.history', { auth: ALICE(), body: '{}' });
		expect(res.status).toBe(400);
		expect(await r2Text('alpha/terraform.tfstate.history')).toBeNull();
	});

	it('S3: an empty state path is rejected and never touches a sibling project', async () => {
		await BUCKET.put('alpha.history/x.tfstate', 'sibling');
		for (const path of ['/api/v1/states/alpha/', '/api/v1/states/alpha/..%5C', '/api/v1/states/alpha/.']) {
			for (const method of ['GET', 'POST', 'DELETE']) {
				const res = await call(method, path, { auth: ALICE(), body: method === 'POST' ? '{}' : undefined });
				expect(res.status, `${method} ${path}`).toBe(400);
			}
		}
		const lock = await call('LOCK', '/api/v1/lock/alpha/', { auth: ALICE(), body: { ID: 'x' } });
		expect(lock.status).toBe(400);
		expect(await countRows('locks')).toBe(0);
		expect(await r2Text('alpha.history/x.tfstate')).toBe('sibling');
		expect(await r2Text('alpha')).toBeNull();
	});

	it('S4: reading own history is still allowed (read-only guard is only for writes)', async () => {
		await BUCKET.put(HIST, '{"v":1}');
		const res = await call('GET', `/api/v1/states/${HIST}`, { auth: ALICE() });
		expect(res.status).toBe(200);
	});

	it('S5: a non-admin bound to project "all" does not get the global listing', async () => {
		const hashed = await hashPassword('carol-pw');
		await DB.prepare('INSERT INTO auth (username, password, project, role) VALUES (?, ?, ?, ?)')
			.bind('carol', hashed, 'all', 'developer')
			.run();
		for (const q of ['', '?detail=1']) {
			const res = await call('GET', `/api/v1/states${q}`, { auth: basic('carol', 'carol-pw') });
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual([]);
		}
	});

	it('S6: an admin user bound to one project still gets the global listing', async () => {
		const hashed = await hashPassword('dave-pw');
		await DB.prepare('INSERT INTO auth (username, password, project, role) VALUES (?, ?, ?, ?)')
			.bind('dave', hashed, 'alpha', 'admin')
			.run();
		const res = await call('GET', '/api/v1/states', { auth: basic('dave', 'dave-pw') });
		const keys = (await res.json()) as string[];
		expect(keys).toContain('beta/terraform.tfstate');
	});

	it('S7: creating a user rejects project "all" for a non-admin and history-like project names', async () => {
		const bad: Array<[string, string]> = [
			['all', 'developer'],
			['all', 'user'],
			['x.history', 'user'],
			['a/b', 'user'],
			['..', 'user'],
		];
		for (const [project, role] of bad) {
			const res = await call('POST', '/api/v1/users', {
				auth: ADMIN(),
				body: { username: `u-${role}-${project.length}`, password: 'pw', project, role },
			});
			expect(res.status, `${project}/${role}`).toBe(400);
		}
		expect(await countRows('auth')).toBe(SEED_USERS.length);
		const ok = await call('POST', '/api/v1/users', { auth: ADMIN(), body: { username: 'erin', password: 'pw', project: 'all', role: 'admin' } });
		expect(ok.status).toBe(201);
	});

	it('S8: updating a user validates role and the resulting project/role pair', async () => {
		const badRole = await call('PUT', '/api/v1/users/alice', { auth: ADMIN(), body: { role: 'superuser' } });
		expect(badRole.status).toBe(400);
		const demoteRoot = await call('PUT', '/api/v1/users/root', { auth: ADMIN(), body: { role: 'developer' } });
		expect(demoteRoot.status).toBe(400);
		const toAll = await call('PUT', '/api/v1/users/alice', { auth: ADMIN(), body: { project: 'all' } });
		expect(toAll.status).toBe(400);
		const toHistory = await call('PUT', '/api/v1/users/alice', { auth: ADMIN(), body: { project: 'beta.history' } });
		expect(toHistory.status).toBe(400);
		expect(await rowFor('auth', 'username', 'alice')).toMatchObject({ project: 'alpha', role: 'user' });
		expect(await rowFor('auth', 'username', 'root')).toMatchObject({ project: 'all', role: 'admin' });

		const moveAndDemote = await call('PUT', '/api/v1/users/root', { auth: ADMIN(), body: { role: 'developer', project: 'beta' } });
		expect(moveAndDemote.status).toBe(200);
		expect(await rowFor('auth', 'username', 'root')).toMatchObject({ project: 'beta', role: 'developer' });

		const missing = await call('PUT', '/api/v1/users/nobody', { auth: ADMIN(), body: { role: 'user' } });
		expect(missing.status).toBe(404);
		const notJson = await call('PUT', '/api/v1/users/alice', { auth: ADMIN(), body: 'not json' });
		expect(notJson.status).toBe(400);
	});

	it('S9: a non-admin can still change only their own password', async () => {
		const res = await call('PUT', '/api/v1/users/alice', { auth: ALICE(), body: { password: 'new-pw', role: 'admin', project: 'beta' } });
		expect(res.status).toBe(200);
		expect(await rowFor('auth', 'username', 'alice')).toMatchObject({ project: 'alpha', role: 'user' });
		const again = await call('GET', '/api/v1/states/alpha/terraform.tfstate', { auth: basic('alice', 'new-pw') });
		expect(again.status).toBe(200);
	});
});
