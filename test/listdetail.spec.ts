import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/index';
import { hashPassword } from '../src/utils';
import type { Env } from '../src/types';

// Support for the client-side incremental backup:
//   GET /states?detail=1  lists {key, etag, size, uploaded} per object (one R2
//                         list per 1000 keys, no object reads), so a client can
//                         tell which versions it already has.
//   X-State-Etag          every state GET names the R2 etag of the exact version
//                         it served, so a write between the listing and the GET
//                         cannot be recorded under the wrong etag.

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

const fetchWorker = worker.fetch as unknown as (
	request: Request,
	env: Env,
	ctx: { waitUntil(): void; passThroughOnException(): void },
) => Promise<Response>;

const basic = (username: string, password: string) => `Basic ${btoa(`${username}:${password}`)}`;
const ADMIN = `Bearer ${ADMIN_TOKEN}`;
const ALICE = basic('alice', 'alice-pw');
const encoder = new TextEncoder();

async function call(method: string, path: string, options: { auth?: string; body?: string; env?: Env } = {}): Promise<Response> {
	const headers: Record<string, string> = { Authorization: options.auth ?? ADMIN };
	if (options.body !== undefined) {
		headers['Content-Type'] = 'application/json';
		headers['Content-Length'] = String(encoder.encode(options.body).byteLength);
	}
	return fetchWorker(new Request(`${BASE_URL}${path}`, { method, headers, body: options.body }), options.env ?? K1_ENV, EXECUTION_CTX);
}

async function clearBucket(): Promise<void> {
	let cursor: string | undefined;
	do {
		const listed = await BUCKET.list({ cursor });
		const keys = listed.objects.map((object) => object.key);
		if (keys.length > 0) await BUCKET.delete(keys);
		cursor = listed.truncated ? listed.cursor : undefined;
	} while (cursor);
}

type Detail = { key: string; etag: string; size: number; uploaded: string };

async function expected(keys: string[]): Promise<Detail[]> {
	const result: Detail[] = [];
	for (const key of keys) {
		const head = await BUCKET.head(key);
		expect(head, key).not.toBeNull();
		result.push({ key, etag: head!.etag, size: head!.size, uploaded: head!.uploaded.toISOString() });
	}
	return result;
}

const byKey = (a: Detail, b: Detail) => a.key.localeCompare(b.key);

beforeEach(async () => {
	await DB.batch([DB.prepare('DELETE FROM auth'), DB.prepare('DELETE FROM locks'), DB.prepare('DELETE FROM config')]);
	await clearBucket();
	await DB.prepare('INSERT INTO auth (username, password, project, role) VALUES (?, ?, ?, ?)')
		.bind('alice', await hashPassword('alice-pw'), 'alpha', 'user')
		.run();
	await BUCKET.put('alpha/terraform.tfstate', '{"serial":1}');
	await BUCKET.put('alpha/terraform.tfstate.history/20261201T100000000Z', '{"serial":0}');
	await BUCKET.put('beta/terraform.tfstate', '{"beta":true}');
});

describe('GET /states?detail=1', () => {
	it('S1: lists key, etag, size and uploaded for every object, history included', async () => {
		const response = await call('GET', '/api/v1/states?detail=1');
		expect(response.status).toBe(200);
		const body = (await response.json()) as Detail[];
		const all = ['alpha/terraform.tfstate', 'alpha/terraform.tfstate.history/20261201T100000000Z', 'beta/terraform.tfstate'];
		expect([...body].sort(byKey)).toEqual((await expected(all)).sort(byKey));
	});

	it('S2: a project user only sees its own project', async () => {
		const response = await call('GET', '/api/v1/states?detail=1', { auth: ALICE });
		expect(response.status).toBe(200);
		const keys = ((await response.json()) as Detail[]).map((entry) => entry.key).sort();
		expect(keys).toEqual(['alpha/terraform.tfstate', 'alpha/terraform.tfstate.history/20261201T100000000Z']);
	});

	it('S3: detail combines with ?project=', async () => {
		const response = await call('GET', '/api/v1/states?detail=1&project=beta');
		expect(response.status).toBe(200);
		expect(((await response.json()) as Detail[]).map((entry) => entry.key)).toEqual(['beta/terraform.tfstate']);
	});

	it('S4: without detail the list is still plain keys', async () => {
		const response = await call('GET', '/api/v1/states');
		expect(response.status).toBe(200);
		const body = (await response.json()) as unknown[];
		expect(body.every((entry) => typeof entry === 'string')).toBe(true);
		expect(body).toHaveLength(3);
	});
});

describe('X-State-Etag on state reads', () => {
	it('E1: a legacy plaintext object carries its R2 etag', async () => {
		const response = await call('GET', '/api/v1/states/alpha/terraform.tfstate', { env: BASE_ENV });
		expect(response.status).toBe(200);
		expect(response.headers.get('X-State-Etag')).toBe((await BUCKET.head('alpha/terraform.tfstate'))!.etag);
		expect(await response.text()).toBe('{"serial":1}');
	});

	it('E2: an encrypted state carries the etag of the stored ciphertext', async () => {
		const write = await call('POST', '/api/v1/states/gamma/terraform.tfstate', { body: '{"serial":5}' });
		expect(write.status).toBe(200);
		const response = await call('GET', '/api/v1/states/gamma/terraform.tfstate');
		expect(response.status).toBe(200);
		expect(response.headers.get('X-State-Etag')).toBe((await BUCKET.head('gamma/terraform.tfstate'))!.etag);
		expect(await response.text()).toBe('{"serial":5}');
	});

	it('E3: history versions carry their etag too', async () => {
		const key = 'alpha/terraform.tfstate.history/20261201T100000000Z';
		const response = await call('GET', `/api/v1/states/${key}`, { auth: ALICE });
		expect(response.status).toBe(200);
		expect(response.headers.get('X-State-Etag')).toBe((await BUCKET.head(key))!.etag);
	});
});
