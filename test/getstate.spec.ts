import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/index';
import { hashPassword } from '../src/utils';
import { encryptedLength } from '../src/stateCrypto';
import type { Env } from '../src/types';

// GET of a state must tell the client how long the body is, so a stream that is
// cut short (for example when the Worker runs out of CPU) is a visible client
// error instead of a 200 with a truncated JSON document.

const ADMIN_TOKEN = 'test-admin-token';
const BASE_URL = 'http://example.com';
const EXECUTION_CTX = { waitUntil() {}, passThroughOnException() {} };
const CHUNK = 64 * 1024;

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
const LONG_ID_ENV = { ...BASE_ENV, STATE_KEY: testKey(12), STATE_KEY_ID: 'key-2026-12' } as unknown as Env;

const fetchWorker = worker.fetch as unknown as (
	request: Request,
	env: Env,
	ctx: { waitUntil(): void; passThroughOnException(): void },
) => Promise<Response>;

const basic = (username: string, password: string) => `Basic ${btoa(`${username}:${password}`)}`;

async function call(method: string, path: string, options: { body?: string; env?: Env } = {}): Promise<Response> {
	const headers: Record<string, string> = { Authorization: basic('alice', 'alice-pw') };
	if (options.body !== undefined) {
		headers['Content-Type'] = 'application/json';
		headers['Content-Length'] = String(new TextEncoder().encode(options.body).byteLength);
	}
	return fetchWorker(
		new Request(`${BASE_URL}${path}`, { method, headers, body: options.body }),
		options.env ?? BASE_ENV,
		EXECUTION_CTX,
	);
}

// A JSON document of exactly `length` bytes (length >= 10).
function jsonOfLength(length: number): string {
	const prefix = '{"pad":"';
	const suffix = '"}';
	return prefix + 'x'.repeat(length - prefix.length - suffix.length) + suffix;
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

beforeEach(async () => {
	await DB.batch([DB.prepare('DELETE FROM auth'), DB.prepare('DELETE FROM locks'), DB.prepare('DELETE FROM config')]);
	await clearBucket();
	await DB.prepare('INSERT INTO auth (username, password, project, role) VALUES (?, ?, ?, ?)')
		.bind('alice', await hashPassword('alice-pw'), 'alpha', 'user')
		.run();
	await DB.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('maxBackups', '5')").run();
});

describe('GET state sends Content-Length', () => {
	for (const size of [10, CHUNK - 1, CHUNK, CHUNK + 1, 3 * CHUNK + 5]) {
		it(`L1: legacy plaintext of ${size} bytes has Content-Length ${size} and the exact body`, async () => {
			const state = jsonOfLength(size);
			await BUCKET.put('alpha/terraform.tfstate', state);
			for (const configured of [BASE_ENV, K1_ENV]) {
				const response = await call('GET', '/api/v1/states/alpha/terraform.tfstate', { env: configured });
				expect(response.status).toBe(200);
				expect(response.headers.get('Content-Length')).toBe(String(size));
				expect(await response.text()).toBe(state);
			}
		});
	}

	it('L2: a legacy object shorter than the magic header is returned as is', async () => {
		await BUCKET.put('alpha/terraform.tfstate', '{}');
		const response = await call('GET', '/api/v1/states/alpha/terraform.tfstate', { env: K1_ENV });
		expect(response.status).toBe(200);
		expect(response.headers.get('Content-Length')).toBe('2');
		expect(await response.text()).toBe('{}');
	});

	for (const [label, keyEnv] of [
		['k1', K1_ENV],
		['a long key id', LONG_ID_ENV],
	] as const) {
		for (const size of [10, CHUNK - 1, CHUNK, CHUNK + 1, 3 * CHUNK + 5]) {
			it(`L3: encrypted (${label}) state of ${size} bytes has Content-Length ${size}`, async () => {
				const state = jsonOfLength(size);
				const write = await call('POST', '/api/v1/states/alpha/terraform.tfstate', { body: state, env: keyEnv });
				expect(write.status).toBe(200);
				const raw = await BUCKET.head('alpha/terraform.tfstate');
				const keyId = (keyEnv as unknown as { STATE_KEY_ID: string }).STATE_KEY_ID;
				expect(raw?.size).toBe(encryptedLength(size, keyId));

				const response = await call('GET', '/api/v1/states/alpha/terraform.tfstate', { env: keyEnv });
				expect(response.status).toBe(200);
				expect(response.headers.get('Content-Length')).toBe(String(size));
				expect(await response.text()).toBe(state);
			});
		}
	}

	it('L4: history versions also carry Content-Length', async () => {
		const first = jsonOfLength(100);
		const second = jsonOfLength(200);
		for (const body of [first, second]) {
			expect((await call('POST', '/api/v1/states/alpha/terraform.tfstate', { body, env: K1_ENV })).status).toBe(200);
		}
		const listed = await BUCKET.list({ prefix: 'alpha/terraform.tfstate.history/' });
		expect(listed.objects).toHaveLength(1);
		const response = await call('GET', `/api/v1/states/${listed.objects[0].key}`, { env: K1_ENV });
		expect(response.status).toBe(200);
		expect(response.headers.get('Content-Length')).toBe('100');
		expect(await response.text()).toBe(first);
	});

	it('L5: an encrypted object whose size does not fit the chunk layout is a 500, not a guessed length', async () => {
		const state = jsonOfLength(1000);
		expect((await call('POST', '/api/v1/states/alpha/terraform.tfstate', { body: state, env: K1_ENV })).status).toBe(200);
		const raw = new Uint8Array(await (await BUCKET.get('alpha/terraform.tfstate'))!.arrayBuffer());
		// Drop part of the final tag: the size no longer matches any plaintext length.
		await BUCKET.put('alpha/terraform.tfstate', raw.subarray(0, raw.byteLength - 3));
		const response = await call('GET', '/api/v1/states/alpha/terraform.tfstate', { env: K1_ENV });
		expect(response.status).toBe(500);
		expect(response.headers.get('Content-Type')).toContain('application/json');
	});

	it('L7: a write between the header read and the body read never returns ciphertext', async () => {
		const legacy = jsonOfLength(500);
		const next = jsonOfLength(700);
		await BUCKET.put('alpha/terraform.tfstate', legacy);
		// Produce the encrypted bytes the concurrent writer will store.
		expect((await call('POST', '/api/v1/states/alpha/other.tfstate', { body: next, env: K1_ENV })).status).toBe(200);
		const encrypted = new Uint8Array(await (await BUCKET.get('alpha/other.tfstate'))!.arrayBuffer());

		let swapped = false;
		const racingBucket = new Proxy(BUCKET, {
			get(target, property, receiver) {
				if (property === 'get') {
					return async (key: string, options?: R2GetOptions) => {
						const result = await target.get(key, options);
						if (!swapped && key === 'alpha/terraform.tfstate' && options?.range) {
							swapped = true;
							await target.put(key, encrypted);
						}
						return result;
					};
				}
				const value = Reflect.get(target, property, receiver);
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
		const response = await call('GET', '/api/v1/states/alpha/terraform.tfstate', {
			env: { ...K1_ENV, BUCKET: racingBucket } as unknown as Env,
		});
		expect(swapped).toBe(true);
		expect(response.status).toBe(200);
		const body = await response.text();
		expect(body).toBe(next);
		expect(response.headers.get('Content-Length')).toBe(String(next.length));
	});

	it('L6: missing states are still a JSON 404', async () => {
		const response = await call('GET', '/api/v1/states/alpha/missing.tfstate', { env: K1_ENV });
		expect(response.status).toBe(404);
	});
});
