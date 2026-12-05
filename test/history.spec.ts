import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/index';
import { hashPassword } from '../src/utils';
import type { Env } from '../src/types';

// State history with immutable keys. R2 has no rename, so the old scheme
// (current -> .1 -> .2 ... -> .maxBackups) cost up to maxBackups full copies
// per write. Now every write copies the current object ONCE to
// "<key>.history/<YYYYMMDDTHHMMSSmmmZ>" (the time the archived version was
// uploaded), then prunes the history with the borg-style retention policy.
// History keys are never rewritten, which also makes incremental backups
// trivial. Versions are read by their history key; "<key>.<N>" is no longer
// an alias. A one-time admin migration turns the legacy ".N" objects into
// history keys.

const ADMIN_TOKEN = 'test-admin-token';
const BASE_URL = 'http://example.com';
const EXECUTION_CTX = { waitUntil() {}, passThroughOnException() {} };

const DB = (env as unknown as { DB: D1Database }).DB;
const BUCKET = (env as unknown as { BUCKET: R2Bucket }).BUCKET;
const BASE_ENV = { ...env, AUTH_TOKEN: ADMIN_TOKEN } as unknown as Env;

function testKey(seed: number): string {
	const bytes = new Uint8Array(32);
	let value = (seed * 2654435761) >>> 0;
	for (let index = 0; index < bytes.length; index++) {
		value = (value * 1664525 + 1013904223) >>> 0;
		bytes[index] = value & 0xff;
	}
	return btoa(String.fromCharCode(...bytes));
}

const K1_ENV = { ...BASE_ENV, STATE_KEY: testKey(11), STATE_KEY_ID: 'k1' } as unknown as Env;

const HISTORY_KEY = /^(.+)\.history\/(\d{8}T\d{9}Z)$/;
const STATE = 'alpha/terraform.tfstate';

const fetchWorker = worker.fetch as unknown as (
	request: Request,
	env: Env,
	ctx: { waitUntil(): void; passThroughOnException(): void },
) => Promise<Response>;

const basic = (username: string, password: string) => `Basic ${btoa(`${username}:${password}`)}`;
const bearer = (token: string) => `Bearer ${token}`;
const encoder = new TextEncoder();

async function call(method: string, path: string, options: { auth?: string; body?: string; env?: Env } = {}): Promise<Response> {
	const headers: Record<string, string> = {};
	headers.Authorization = options.auth ?? bearer(ADMIN_TOKEN);
	if (options.body !== undefined) {
		headers['Content-Type'] = 'application/json';
		headers['Content-Length'] = String(encoder.encode(options.body).byteLength);
	}
	return fetchWorker(
		new Request(`${BASE_URL}${path}`, { method, headers, body: options.body }),
		options.env ?? K1_ENV,
		EXECUTION_CTX,
	);
}

async function write(key: string, body: string, stateEnv: Env = K1_ENV): Promise<void> {
	const response = await call('POST', `/api/v1/states/${key}`, { body, env: stateEnv });
	expect(response.status, `write ${key}`).toBe(200);
}

async function read(key: string, auth?: string): Promise<Response> {
	return call('GET', `/api/v1/states/${key}`, { auth });
}

async function allKeys(prefix?: string): Promise<string[]> {
	const keys: string[] = [];
	let cursor: string | undefined;
	do {
		const listed = await BUCKET.list({ prefix, cursor });
		keys.push(...listed.objects.map((object) => object.key));
		cursor = listed.truncated ? listed.cursor : undefined;
	} while (cursor);
	return keys;
}

async function historyKeys(key: string): Promise<string[]> {
	return (await allKeys(`${key}.history/`)).sort();
}

// The N-th newest history version of a state, read through the API.
async function version(key: string, n: number, auth?: string): Promise<Response> {
	const history = await historyKeys(key);
	expect(history.length, `history of ${key}`).toBeGreaterThanOrEqual(n);
	return read(history[history.length - n], auth);
}

async function raw(key: string): Promise<Uint8Array | null> {
	const object = await BUCKET.get(key);
	return object ? new Uint8Array(await object.arrayBuffer()) : null;
}

const RETENTION_KEYS = ['keepWithinDays', 'keepLast', 'keepDaily', 'keepWeekly', 'keepMonthly', 'keepYearly'] as const;

// Store a full retention policy in D1 (unlisted rules are 0).
async function setRetention(rules: Partial<Record<(typeof RETENTION_KEYS)[number], number>>): Promise<void> {
	for (const name of RETENTION_KEYS) {
		await DB.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)').bind(name, String(rules[name] ?? 0)).run();
	}
}


// Wraps the real bucket and records every operation and the keys it touched.
function recordingBucket(failDeleteOnce?: (key: string) => boolean) {
	const ops: Array<{ op: string; key: string }> = [];
	let failed = false;
	const bucket = new Proxy(BUCKET, {
		get(target, property) {
			const value = Reflect.get(target, property, target);
			if (typeof value !== 'function') return value;
			return (...args: unknown[]) => {
				const op = String(property);
				const first = args[0];
				if (op === 'delete' && Array.isArray(first)) {
					for (const key of first) ops.push({ op, key: String(key) });
					if (!failed && failDeleteOnce && first.some((key) => failDeleteOnce(String(key)))) {
						failed = true;
						return Promise.reject(new Error('injected delete failure'));
					}
				} else {
					ops.push({ op, key: typeof first === 'string' ? first : '' });
					if (op === 'delete' && !failed && failDeleteOnce && failDeleteOnce(String(first))) {
						failed = true;
						return Promise.reject(new Error('injected delete failure'));
					}
				}
				return (value as (...a: unknown[]) => unknown).apply(target, args);
			};
		},
	});
	return { bucket: bucket as R2Bucket, ops };
}

beforeEach(async () => {
	await DB.batch([DB.prepare('DELETE FROM auth'), DB.prepare('DELETE FROM locks'), DB.prepare('DELETE FROM config')]);
	const keys = await allKeys();
	for (let i = 0; i < keys.length; i += 500) await BUCKET.delete(keys.slice(i, i + 500));
	await DB.prepare('INSERT INTO auth (username, password, project, role) VALUES (?, ?, ?, ?)')
		.bind('alice', await hashPassword('alice-pw'), 'alpha', 'user')
		.run();
});

describe('state history with immutable keys', () => {
	it('H1: the first write has no history; the second archives the first exactly once', async () => {
		await write(STATE, '{"v":1}');
		expect(await historyKeys(STATE)).toEqual([]);
		const firstRaw = await raw(STATE);
		const firstEtag = (await BUCKET.head(STATE))!.etag;
		const firstUploaded = (await BUCKET.head(STATE))!.uploaded;

		await write(STATE, '{"v":2}');
		const history = await historyKeys(STATE);
		expect(history).toHaveLength(1);
		const match = HISTORY_KEY.exec(history[0])!;
		expect(match[1]).toBe(STATE);
		// The timestamp is the upload time of the archived version (UTC, ms).
		const stamp = firstUploaded.toISOString().replace(/[-:.]/g, '').replace(/^(\d{8}T\d{6})(\d{3})Z$/, '$1$2Z');
		expect(match[2]).toBe(stamp);
		// Byte-identical copy of the stored (encrypted) object, so the etag is kept.
		expect(await raw(history[0])).toEqual(firstRaw);
		expect((await BUCKET.head(history[0]))!.etag).toBe(firstEtag);
		// No numbered keys are created any more.
		expect((await allKeys('alpha/')).filter((key) => /\.\d+$/.test(key))).toEqual([]);
		expect(await (await read(STATE)).text()).toBe('{"v":2}');
	});

	it('H2: history is pruned by the retention policy (keepLast), keeping the newest versions', async () => {
		await setRetention({ keepLast: 3 });
		for (let v = 1; v <= 6; v++) await write(STATE, `{"v":${v}}`);
		const history = await historyKeys(STATE);
		expect(history).toHaveLength(3);
		const bodies = [];
		for (const key of history) bodies.push(await (await read(key)).text());
		expect(bodies).toEqual(['{"v":3}', '{"v":4}', '{"v":5}']);
	});

	it('H3: GET <key>.N is no longer an alias; versions are read by their history key', async () => {
		for (let v = 1; v <= 4; v++) await write(STATE, `{"v":${v}}`);
		for (const n of [0, 1, 2, 3, 4]) expect((await read(`${STATE}.${n}`)).status, `.${n}`).toBe(404);
		expect(await (await version(STATE, 1)).text()).toBe('{"v":3}');
		const oldest = await version(STATE, 3);
		expect(oldest.status).toBe(200);
		expect(oldest.headers.get('Content-Length')).toBe(String('{"v":1}'.length));
		expect(await oldest.text()).toBe('{"v":1}');
	});

	it('H4: a write with a pruned history makes one copy, not one per kept version', async () => {
		await setRetention({ keepLast: 5 });
		for (let v = 1; v <= 7; v++) await write(STATE, `{"v":${v}}`);
		const { bucket, ops } = recordingBucket();
		const response = await call('POST', `/api/v1/states/${STATE}`, { body: '{"v":8}', env: { ...K1_ENV, BUCKET: bucket } as Env });
		expect(response.status).toBe(200);
		const puts = ops.filter((entry) => entry.op === 'put').map((entry) => entry.key);
		expect(puts).toHaveLength(2);
		expect(puts.filter((key) => HISTORY_KEY.test(key))).toHaveLength(1);
		expect(puts).toContain(STATE);
		// Reads of the state body: only the current object, once.
		expect(ops.filter((entry) => entry.op === 'get').map((entry) => entry.key)).toEqual([STATE]);
		const deleted = ops.filter((entry) => entry.op === 'delete').map((entry) => entry.key);
		expect(deleted).toHaveLength(1);
		expect(HISTORY_KEY.test(deleted[0])).toBe(true);
		expect(await historyKeys(STATE)).toHaveLength(5);
	});

	it('H5: a history key is never rewritten by later writes', async () => {
		for (let v = 1; v <= 3; v++) await write(STATE, `{"v":${v}}`);
		const before = new Map<string, string>();
		for (const key of await historyKeys(STATE)) before.set(key, (await BUCKET.head(key))!.etag);
		await write(STATE, '{"v":4}');
		for (const [key, etag] of before) expect((await BUCKET.head(key))?.etag, key).toBe(etag);
	});

	it('H6: two archives with the same upload millisecond get distinct keys', async () => {
		await BUCKET.put(STATE, '{"v":1}');
		const uploaded = (await BUCKET.head(STATE))!.uploaded;
		const stamp = uploaded.toISOString().replace(/[-:.]/g, '');
		// Pretend an archive of a version from the same millisecond already exists.
		await BUCKET.put(`${STATE}.history/${stamp}`, '{"v":0}');
		await write(STATE, '{"v":2}');
		const history = await historyKeys(STATE);
		expect(history).toHaveLength(2);
		const bodies = [];
		for (const key of history) bodies.push(await (await read(key)).text());
		expect(bodies.sort()).toEqual(['{"v":0}', '{"v":1}']);
	});

	it('H7: paths with a .history/ segment are reserved for writes and deletes, but readable', async () => {
		await write(STATE, '{"v":1}');
		await write(STATE, '{"v":2}');
		const [historyKey] = await historyKeys(STATE);
		for (const [method, path] of [
			['POST', `${STATE}.history/20990101T000000000Z`],
			['POST', 'alpha/x.history/y'],
			['DELETE', historyKey],
		] as const) {
			const response = await call(method, `/api/v1/states/${path}`, { body: method === 'POST' ? '{}' : undefined });
			expect(response.status, `${method} ${path}`).toBe(400);
			expect(await response.json()).toEqual({ error: 'Reserved state path' });
		}
		expect(await historyKeys(STATE)).toEqual([historyKey]);
		expect(await (await read(historyKey, basic('alice', 'alice-pw'))).text()).toBe('{"v":1}');
	});

	it('H8: deleting a state removes its current object, history and legacy .N copies, and nothing else', async () => {
		for (let v = 1; v <= 3; v++) await write(STATE, `{"v":${v}}`);
		await BUCKET.put(`${STATE}.1`, '{"legacy":1}');
		await BUCKET.put(`${STATE}.9`, '{"legacy":9}');
		const neighbours = ['alpha/terraform.tfstate.bak.tfstate', 'alpha/terraform.tfstate2', 'alpha/terraform.tfstate.x'];
		for (const key of neighbours) await BUCKET.put(key, '{}');

		const response = await call('DELETE', `/api/v1/states/${STATE}`);
		expect(response.status).toBe(200);
		expect((await allKeys('alpha/')).sort()).toEqual(neighbours.sort());
	});

	it('H9: history keys follow project authorization', async () => {
		await write(STATE, '{"v":1}');
		await write(STATE, '{"v":2}');
		await write('beta/terraform.tfstate', '{"b":1}');
		await write('beta/terraform.tfstate', '{"b":2}');
		expect(await (await version(STATE, 1, basic('alice', 'alice-pw'))).text()).toBe('{"v":1}');
		const [betaHistory] = await historyKeys('beta/terraform.tfstate');
		expect((await read(betaHistory, basic('alice', 'alice-pw'))).status).toBe(403);
	});

	it('H10: history keys are listed, so backups include them', async () => {
		await write(STATE, '{"v":1}');
		await write(STATE, '{"v":2}');
		const listed = (await (await call('GET', '/api/v1/states?project=alpha')).json()) as string[];
		expect(listed.filter((key) => HISTORY_KEY.test(key))).toHaveLength(1);
		const own = (await (await call('GET', '/api/v1/states', { auth: basic('alice', 'alice-pw') })).json()) as string[];
		expect(own.filter((key) => HISTORY_KEY.test(key))).toHaveLength(1);
	});
	it('H11: a write retried after a failed state put does not archive the same version twice', async () => {
		await write(STATE, '{"v":1}');
		let failed = false;
		const flaky = new Proxy(BUCKET, {
			get(target, property) {
				const value = Reflect.get(target, property, target);
				if (property === 'put') {
					return (key: string, ...rest: unknown[]) => {
						if (key === STATE && !failed) {
							failed = true;
							return Promise.reject(new Error('injected put failure'));
						}
						return (value as (...a: unknown[]) => unknown).apply(target, [key, ...rest]);
					};
				}
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
		const first = await call('POST', `/api/v1/states/${STATE}`, { body: '{"v":2}', env: { ...K1_ENV, BUCKET: flaky as R2Bucket } as Env });
		expect(first.status).toBe(500);
		expect(await historyKeys(STATE)).toHaveLength(1);
		await write(STATE, '{"v":2}');
		const history = await historyKeys(STATE);
		expect(history).toHaveLength(1);
		expect(await (await read(history[0])).text()).toBe('{"v":1}');
		expect(await (await read(STATE)).text()).toBe('{"v":2}');
	});
	it('H12: with a daily rule, many writes today do not evict yesterday', async () => {
		const yesterday = new Date(Date.now() - 24 * 3600 * 1000);
		const stamp = yesterday.toISOString().replace(/[-:]/g, '').replace('.', '');
		const old = `${STATE}.history/${stamp}`;
		await BUCKET.put(old, '{"yesterday":true}');

		await setRetention({ keepLast: 3, keepDaily: 7 });
		for (let v = 1; v <= 8; v++) await write(STATE, `{"v":${v}}`);
		expect(await BUCKET.head(old)).not.toBeNull();
		expect(await (await read(old)).text()).toBe('{"yesterday":true}');

		await setRetention({ keepLast: 3 });
		await write(STATE, '{"v":9}');
		expect(await BUCKET.head(old)).toBeNull();
		expect(await historyKeys(STATE)).toHaveLength(3);
	});

	it('H13: with the default policy nothing written this week is pruned', async () => {
		for (const name of RETENTION_KEYS) await DB.prepare('DELETE FROM config WHERE key = ?').bind(name).run();
		for (let v = 1; v <= 14; v++) await write(STATE, `{"v":${v}}`);
		expect(await historyKeys(STATE)).toHaveLength(13);
	});
});

describe('legacy .N migration (POST /api/v1/maintenance/history-migration)', () => {
	async function seedLegacy(key: string, versions: number[]): Promise<Map<number, { raw: Uint8Array; etag: string }>> {
		const seeded = new Map<number, { raw: Uint8Array; etag: string }>();
		await write(key, '{"current":true}');
		for (const n of versions) {
			// Encrypted copies, as the old rotation produced them.
			await write(`${key}.tmp-${n}`, `{"legacy":${n}}`);
			const object = await BUCKET.get(`${key}.tmp-${n}`);
			const bytes = new Uint8Array(await object!.arrayBuffer());
			await BUCKET.put(`${key}.${n}`, bytes);
			await BUCKET.delete(`${key}.tmp-${n}`);
			seeded.set(n, { raw: bytes, etag: (await BUCKET.head(`${key}.${n}`))!.etag });
		}
		return seeded;
	}

	// Record a backup receipt for every key currently in the bucket (what a
	// successful `tsm-admin state download` reports).
	async function receipt(keys?: string[]): Promise<void> {
		const body = JSON.stringify({ keys: keys ?? (await allKeys()) });
		const response = await call('POST', '/api/v1/maintenance/backup-receipt', { body });
		expect(response.status).toBe(200);
	}

	async function migrate(query = '', auth?: string, stateEnv: Env = K1_ENV): Promise<Response> {
		return call('POST', `/api/v1/maintenance/history-migration${query}`, { auth, env: stateEnv });
	}

	it('M1: legacy .N objects become history keys in the same order, byte-identical', async () => {
		const seeded = await seedLegacy(STATE, [1, 2, 3, 10]);
		await receipt();
		const response = await migrate();
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ migrated: 4, remaining: 0, errors: [], notBackedUp: [] });

		expect((await allKeys('alpha/')).filter((key) => /\.\d+$/.test(key))).toEqual([]);
		const history = await historyKeys(STATE);
		expect(history).toHaveLength(4);
		// Newest first: .1 was the newest legacy copy, .10 the oldest.
		expect(await (await version(STATE, 1)).text()).toBe('{"legacy":1}');
		expect(await (await version(STATE, 2)).text()).toBe('{"legacy":2}');
		expect(await (await version(STATE, 3)).text()).toBe('{"legacy":3}');
		expect(await (await version(STATE, 4)).text()).toBe('{"legacy":10}');
		const etags = new Set<string>();
		for (const key of history) etags.add((await BUCKET.head(key))!.etag);
		expect(etags).toEqual(new Set([...seeded.values()].map((entry) => entry.etag)));
		expect(await (await read(STATE)).text()).toBe('{"current":true}');
	});

	it('M2: ?limit= migrates in batches and reports what remains', async () => {
		await seedLegacy(STATE, [1, 2, 3, 4]);
		await seedLegacy('beta/terraform.tfstate', [1, 2, 3]);
		await receipt();
		expect(await (await migrate('?limit=3')).json()).toEqual({ migrated: 3, remaining: 4, errors: [], notBackedUp: [] });
		expect(await (await migrate('?limit=3')).json()).toEqual({ migrated: 3, remaining: 1, errors: [], notBackedUp: [] });
		expect(await (await migrate('?limit=3')).json()).toEqual({ migrated: 1, remaining: 0, errors: [], notBackedUp: [] });
		expect(await (await migrate('?limit=3')).json()).toEqual({ migrated: 0, remaining: 0, errors: [], notBackedUp: [] });
		expect(await historyKeys(STATE)).toHaveLength(4);
		expect(await historyKeys('beta/terraform.tfstate')).toHaveLength(3);
		expect(await (await version('beta/terraform.tfstate', 3)).text()).toBe('{"legacy":3}');
	});

	it('M3: a run that dies after the copy is finished by the next run without duplicates', async () => {
		await seedLegacy(STATE, [1, 2]);
		const { bucket } = recordingBucket((key) => key === `${STATE}.2`);
		await receipt();
		const first = await migrate('', undefined, { ...K1_ENV, BUCKET: bucket } as Env);
		const firstBody = (await first.json()) as { migrated: number; remaining: number; errors: string[] };
		expect(firstBody.errors).toEqual([`${STATE}.2`]);
		expect(await (await migrate()).json()).toEqual({ migrated: 1, remaining: 0, errors: [], notBackedUp: [] });
		expect(await historyKeys(STATE)).toHaveLength(2);
		expect(await (await version(STATE, 2)).text()).toBe('{"legacy":2}');
	});

	it('M4: only numbered suffixes 1..999 are migrated', async () => {
		await write(STATE, '{"current":true}');
		const untouched = ['alpha/terraform.tfstate.0', 'alpha/terraform.tfstate.bak', 'alpha/terraform.tfstate.1000', 'alpha/v1'];
		for (const key of untouched) await BUCKET.put(key, '{}');
		await receipt();
		expect(await (await migrate()).json()).toEqual({ migrated: 0, remaining: 0, errors: [], notBackedUp: [] });
		for (const key of untouched) expect(await BUCKET.head(key), key).not.toBeNull();
	});

	it('M5: admin only, POST only, and a bad limit is a 400', async () => {
		await seedLegacy(STATE, [1]);
		expect((await migrate('', basic('alice', 'alice-pw'))).status).toBe(403);
		expect((await call('GET', '/api/v1/maintenance/history-migration')).status).toBe(404);
		for (const bad of ['0', '-1', 'x', '1001']) {
			const response = await migrate(`?limit=${bad}`);
			expect(response.status, `limit=${bad}`).toBe(400);
			expect(await response.json()).toEqual({ error: 'Invalid limit' });
		}
		expect(await BUCKET.head(`${STATE}.1`)).not.toBeNull();
	});
	it('G1: without a backup receipt the migration refuses and touches nothing', async () => {
		await seedLegacy(STATE, [1, 2]);
		const response = await migrate();
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: 'Backup required' });
		expect(await BUCKET.head(`${STATE}.1`)).not.toBeNull();
		expect(await BUCKET.head(`${STATE}.2`)).not.toBeNull();
		expect(await historyKeys(STATE)).toEqual([]);
	});

	it('G2: only keys in the receipt are migrated; the rest are reported and left alone', async () => {
		await seedLegacy(STATE, [1, 2]);
		await seedLegacy('beta/terraform.tfstate', [1]);
		await receipt((await allKeys()).filter((key) => key !== `${STATE}.2`));
		expect(await (await migrate()).json()).toEqual({
			migrated: 2,
			remaining: 0,
			errors: [],
			notBackedUp: [`${STATE}.2`],
		});
		expect(await BUCKET.head(`${STATE}.2`)).not.toBeNull();
		expect(await historyKeys(STATE)).toHaveLength(1);
		expect(await historyKeys('beta/terraform.tfstate')).toHaveLength(1);
	});

	it('G3: a key changed after the receipt is not covered by it', async () => {
		await seedLegacy(STATE, [1, 2]);
		await receipt();
		await new Promise((resolve) => setTimeout(resolve, 5));
		await BUCKET.put(`${STATE}.1`, '{"changed":true}');
		expect(await (await migrate()).json()).toEqual({
			migrated: 1,
			remaining: 0,
			errors: [],
			notBackedUp: [`${STATE}.1`],
		});
		expect(await (await read(`${STATE}.1`)).text()).toBe('{"changed":true}');
	});

	it('G4: uncovered keys do not use up the batch limit', async () => {
		await seedLegacy(STATE, [1, 2, 3]);
		await seedLegacy('beta/terraform.tfstate', [1, 2]);
		await receipt((await allKeys()).filter((key) => !key.startsWith('alpha/')));
		expect(await (await migrate('?limit=2')).json()).toEqual({
			migrated: 2,
			remaining: 0,
			errors: [],
			notBackedUp: [`${STATE}.1`, `${STATE}.2`, `${STATE}.3`],
		});
	});

	it('G5: receipt API: admin only, validated, newest wins, readable summary', async () => {
		const none = await call('GET', '/api/v1/maintenance/backup-receipt');
		expect(none.status).toBe(404);
		expect(await none.json()).toEqual({ error: 'No backup receipt' });

		for (const bad of [{}, { keys: 'x' }, { keys: [1] }, { keys: [''] }, [], { keys: ['a'], extra: 1 }]) {
			const response = await call('POST', '/api/v1/maintenance/backup-receipt', { body: JSON.stringify(bad) });
			expect(response.status, JSON.stringify(bad)).toBe(400);
			expect(await response.json()).toEqual({ error: 'Invalid backup receipt' });
		}
		const alice = await call('POST', '/api/v1/maintenance/backup-receipt', {
			body: JSON.stringify({ keys: ['alpha/terraform.tfstate'] }),
			auth: basic('alice', 'alice-pw'),
		});
		expect(alice.status).toBe(403);
		expect((await call('GET', '/api/v1/maintenance/backup-receipt', { auth: basic('alice', 'alice-pw') })).status).toBe(403);

		const before = Date.now();
		const posted = await call('POST', '/api/v1/maintenance/backup-receipt', { body: JSON.stringify({ keys: ['a/x', 'b/y'] }) });
		expect(posted.status).toBe(200);
		const postedBody = (await posted.json()) as { keys: number; receivedAt: string };
		expect(postedBody.keys).toBe(2);
		expect(Date.parse(postedBody.receivedAt)).toBeGreaterThanOrEqual(before - 1000);

		await call('POST', '/api/v1/maintenance/backup-receipt', { body: JSON.stringify({ keys: ['only/one'] }) });
		const summary = await call('GET', '/api/v1/maintenance/backup-receipt');
		expect(summary.status).toBe(200);
		expect(await summary.json()).toMatchObject({ keys: 1 });
	});

	it('G6: an empty receipt is valid (empty bucket) but covers nothing', async () => {
		const posted = await call('POST', '/api/v1/maintenance/backup-receipt', { body: JSON.stringify({ keys: [] }) });
		expect(posted.status).toBe(200);
		await seedLegacy(STATE, [1]);
		expect(await (await migrate()).json()).toEqual({ migrated: 0, remaining: 0, errors: [], notBackedUp: [`${STATE}.1`] });
	});
});

describe('retention configuration (GET/POST /api/v1/config/retention)', () => {
	const DEFAULTS = { keepWithinDays: 7, keepLast: 10, keepDaily: 30, keepWeekly: 12, keepMonthly: 24, keepYearly: 5 };

	async function post(body: unknown, auth?: string): Promise<Response> {
		return call('POST', '/api/v1/config/retention', { body: JSON.stringify(body), auth });
	}

	it('C1: defaults when nothing is configured; partial updates merge', async () => {
		const initial = await call('GET', '/api/v1/config/retention');
		expect(initial.status).toBe(200);
		expect(await initial.json()).toEqual(DEFAULTS);

		const update = await post({ keepLast: 20, keepYearly: 0 });
		expect(update.status).toBe(200);
		expect(await (await call('GET', '/api/v1/config/retention')).json()).toEqual({ ...DEFAULTS, keepLast: 20, keepYearly: 0 });
	});

	it('C2: invalid values are a 400 and change nothing', async () => {
		for (const bad of [
			{ keepLast: -1 },
			{ keepLast: 1.5 },
			{ keepLast: '3' },
			{ keepHourly: 3 },
			{},
			[],
			{ keepWithinDays: 0, keepLast: 0, keepDaily: 0, keepWeekly: 0, keepMonthly: 0, keepYearly: 0 },
		]) {
			const response = await post(bad);
			expect(response.status, JSON.stringify(bad)).toBe(400);
			expect(await response.json()).toEqual({ error: 'Invalid retention' });
		}
		expect(await (await call('GET', '/api/v1/config/retention')).json()).toEqual(DEFAULTS);
	});

	it('C3: admin only', async () => {
		expect((await call('GET', '/api/v1/config/retention', { auth: basic('alice', 'alice-pw') })).status).toBe(403);
		expect((await post({ keepLast: 1 }, basic('alice', 'alice-pw'))).status).toBe(403);
	});

	it('C4: the old maxBackups config route is gone', async () => {
		expect((await call('GET', '/api/v1/config')).status).toBe(404);
	});
});
