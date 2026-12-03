import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import JSZip from 'jszip';
import worker from '../src/index';
import { hashPassword } from '../src/utils';
import { zipStream } from '../src/zipStream';
import type { ZipEntry } from '../src/zipStream';
import type { Env } from '../src/types';

const ADMIN_TOKEN = 'test-admin-token';
const BASE_URL = 'http://example.com';
const EXECUTION_CTX = { waitUntil() {}, passThroughOnException() {} };

const DB = (env as unknown as { DB: D1Database }).DB;
const BUCKET = (env as unknown as { BUCKET: R2Bucket }).BUCKET;
const BASE_ENV = { ...env, AUTH_TOKEN: ADMIN_TOKEN } as unknown as Env;

// More than one R2 list page (the default page size is 1000 keys).
const BULK_COUNT = 1005;
// Sorts before "alpha/", so alpha's keys land on the second list page.
const BULK_PREFIX = 'aaa-bulk';

const fetchWorker = worker.fetch as unknown as (
	request: Request,
	env: Env,
	ctx: { waitUntil(): void; passThroughOnException(): void },
) => Promise<Response>;

const basic = (username: string, password: string) => `Basic ${btoa(`${username}:${password}`)}`;
const bearer = (token: string) => `Bearer ${token}`;

async function call(method: string, path: string, options: { auth?: string; env?: Env } = {}): Promise<Response> {
	const headers: Record<string, string> = {};
	if (options.auth) headers.Authorization = options.auth;
	return fetchWorker(new Request(`${BASE_URL}${path}`, { method, headers }), options.env ?? BASE_ENV, EXECUTION_CTX);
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

async function seedBulk(): Promise<void> {
	const keys = Array.from({ length: BULK_COUNT }, (_, i) => `${BULK_PREFIX}/s${String(i).padStart(4, '0')}.tfstate`);
	for (let i = 0; i < keys.length; i += 100) {
		await Promise.all(keys.slice(i, i + 100).map((key) => BUCKET.put(key, `{"key":"${key}"}`)));
	}
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

type CentralEntry = { name: string; method: number; flags: number };

// Minimal central-directory reader so the tests check the archive layout
// independently of the ZIP library under test.
function centralDirectory(zip: Uint8Array): CentralEntry[] {
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
	let eocd = -1;
	for (let i = zip.byteLength - 22; i >= 0; i--) {
		if (view.getUint32(i, true) === 0x06054b50) {
			eocd = i;
			break;
		}
	}
	expect(eocd).toBeGreaterThanOrEqual(0);
	const count = view.getUint16(eocd + 10, true);
	let offset = view.getUint32(eocd + 16, true);
	const entries: CentralEntry[] = [];
	for (let i = 0; i < count; i++) {
		expect(view.getUint32(offset, true)).toBe(0x02014b50);
		const flags = view.getUint16(offset + 8, true);
		const method = view.getUint16(offset + 10, true);
		const nameLength = view.getUint16(offset + 28, true);
		const extraLength = view.getUint16(offset + 30, true);
		const commentLength = view.getUint16(offset + 32, true);
		const name = new TextDecoder().decode(zip.subarray(offset + 46, offset + 46 + nameLength));
		entries.push({ name, method, flags });
		offset += 46 + nameLength + extraLength + commentLength;
	}
	return entries;
}

beforeEach(async () => {
	await DB.batch([DB.prepare('DELETE FROM auth'), DB.prepare('DELETE FROM locks'), DB.prepare('DELETE FROM config')]);
	await clearBucket();
	await DB.prepare('INSERT INTO auth (username, password, project, role) VALUES (?, ?, ?, ?)')
		.bind('alice', await hashPassword('alice-pw'), 'alpha', 'user')
		.run();
});

describe('zipStream', () => {
	const encoder = new TextEncoder();

	it('Z1: writes a valid archive (CRC checked) with an empty entry and a UTF-8 name', async () => {
		const entries: ZipEntry[] = [
			{ name: 'alpha/terraform.tfstate', data: encoder.encode('{"a":1}') },
			{ name: 'alpha/empty.tfstate', data: new Uint8Array(0) },
			{ name: 'beta/čšž/terraform.tfstate', data: encoder.encode('{"utf8":"ćđ"}') },
		];
		const bytes = await readAll(zipStream(entries));
		const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
		expect(await zip.file('alpha/terraform.tfstate')!.async('string')).toBe('{"a":1}');
		expect(await zip.file('alpha/empty.tfstate')!.async('string')).toBe('');
		expect(await zip.file('beta/čšž/terraform.tfstate')!.async('string')).toBe('{"utf8":"ćđ"}');
		const central = centralDirectory(bytes);
		expect(central.map((entry) => entry.name)).toEqual(entries.map((entry) => entry.name));
		for (const entry of central) expect(entry.flags & 0x0800).toBe(0x0800);
	});

	it('Z2: stores entries without compression', async () => {
		const data = encoder.encode('x'.repeat(10_000));
		const bytes = await readAll(zipStream([{ name: 'big.tfstate', data }]));
		expect(centralDirectory(bytes)).toEqual([{ name: 'big.tfstate', method: 0, flags: expect.any(Number) }]);
		expect(bytes.byteLength).toBeGreaterThan(data.byteLength);
	});

	it('Z3: pulls entries lazily from an async iterable', async () => {
		let produced = 0;
		async function* entries(): AsyncGenerator<ZipEntry> {
			for (let i = 0; i < 3; i++) {
				produced += 1;
				yield { name: `s${i}.tfstate`, data: encoder.encode(`{"i":${i}}`) };
			}
		}
		const stream = zipStream(entries());
		await Promise.resolve();
		expect(produced).toBe(0);
		const zip = await JSZip.loadAsync(await readAll(stream), { checkCRC32: true });
		expect(Object.keys(zip.files).sort()).toEqual(['s0.tfstate', 's1.tfstate', 's2.tfstate']);
		expect(produced).toBe(3);
	});

	it('Z4: an error from the entry source errors the stream', async () => {
		async function* entries(): AsyncGenerator<ZipEntry> {
			yield { name: 'ok.tfstate', data: encoder.encode('{}') };
			throw new Error('source failed');
		}
		// Read through the stream's own reader: wrapping an erroring stream in a
		// Response makes workerd report the same rejection a second time.
		const reader = zipStream(entries()).getReader();
		await expect(
			(async () => {
				while (!(await reader.read()).done) {
					// drain
				}
			})(),
		).rejects.toThrow('source failed');
	});
});

describe('state listing across R2 pages', () => {
	it('P1: the admin list contains every object when there are more than 1000', async () => {
		await seedBulk();
		await BUCKET.put('alpha/terraform.tfstate', '{"alpha":true}');
		const response = await call('GET', '/api/v1/states', { auth: bearer(ADMIN_TOKEN) });
		expect(response.status).toBe(200);
		const states = (await response.json()) as string[];
		expect(states.filter((key) => key.startsWith(`${BULK_PREFIX}/`))).toHaveLength(BULK_COUNT);
		expect(states).toContain('alpha/terraform.tfstate');
		expect(new Set(states).size).toBe(states.length);
	});

	it('P2: a project user sees their state even when it is on the second page', async () => {
		await seedBulk();
		await BUCKET.put('alpha/terraform.tfstate', '{"alpha":true}');
		const response = await call('GET', '/api/v1/states', { auth: basic('alice', 'alice-pw') });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(['alpha/terraform.tfstate']);
	});

	it('P3: a failing R2 list returns 500, not an empty list', async () => {
		const failingBucket = new Proxy(BUCKET, {
			get(target, property, receiver) {
				if (property === 'list') return () => Promise.reject(new Error('r2 unavailable'));
				const value = Reflect.get(target, property, receiver);
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
		const response = await call('GET', '/api/v1/states', {
			auth: bearer(ADMIN_TOKEN),
			env: { ...BASE_ENV, BUCKET: failingBucket } as Env,
		});
		expect(response.status).toBe(500);
	});
});

describe('states backup endpoint', () => {
	it('B1: the backup streams every object, uncompressed, past the first R2 page', async () => {
		await seedBulk();
		await BUCKET.put('alpha/terraform.tfstate', '{"alpha":true}');
		const response = await call('GET', '/api/v1/backup/states', { auth: bearer(ADMIN_TOKEN) });
		expect(response.status).toBe(200);
		expect(response.headers.get('Content-Type')).toBe('application/zip');
		expect(response.headers.get('Content-Disposition')).toBe('attachment; filename="terraform_states_backup.zip"');
		const bytes = new Uint8Array(await response.arrayBuffer());
		const central = centralDirectory(bytes);
		expect(central.filter((entry) => entry.name.startsWith(`${BULK_PREFIX}/`))).toHaveLength(BULK_COUNT);
		expect(central.every((entry) => entry.method === 0)).toBe(true);
		const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
		expect(await zip.file('alpha/terraform.tfstate')!.async('string')).toBe('{"alpha":true}');
		expect(await zip.file(`${BULK_PREFIX}/s1004.tfstate`)!.async('string')).toBe(`{"key":"${BULK_PREFIX}/s1004.tfstate"}`);
	});

	it('B2: the backup body is a stream, not a pre-built buffer', async () => {
		await BUCKET.put('alpha/terraform.tfstate', '{"alpha":true}');
		const response = await call('GET', '/api/v1/backup/states', { auth: bearer(ADMIN_TOKEN) });
		expect(response.status).toBe(200);
		expect(response.headers.get('Content-Length')).toBeNull();
		expect(response.body).toBeInstanceOf(ReadableStream);
		await response.arrayBuffer();
	});

	it('B3: an empty bucket gives a valid empty archive', async () => {
		const response = await call('GET', '/api/v1/backup/states', { auth: bearer(ADMIN_TOKEN) });
		expect(response.status).toBe(200);
		const bytes = new Uint8Array(await response.arrayBuffer());
		expect(centralDirectory(bytes)).toEqual([]);
	});
});
