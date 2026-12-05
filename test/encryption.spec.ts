import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import JSZip from 'jszip';
import worker from '../src/index';
import { hashPassword } from '../src/utils';
import { setTelemetryFetchForTesting } from '../src/telemetry';
import type { Env } from '../src/types';

const ADMIN_TOKEN = 'test-admin-token';
const BASE_URL = 'http://example.com';
const OTEL_ENDPOINT = 'https://otel.test';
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

const KEY_K1 = testKey(11);
const KEY_K2 = testKey(22);
const KEY_K9 = testKey(33);

const K1_ENV = { ...BASE_ENV, STATE_KEY: KEY_K1, STATE_KEY_ID: 'k1' } as unknown as Env;
const K2_ENV = {
	...BASE_ENV,
	STATE_KEY: KEY_K2,
	STATE_KEY_ID: 'k2',
	STATE_KEY_k1: KEY_K1,
} as unknown as Env;
const NO_KEY_ENV = BASE_ENV;
const TELEMETRY_ENV = {
	...K1_ENV,
	OTEL_EXPORTER_OTLP_ENDPOINT: OTEL_ENDPOINT,
} as unknown as Env;

const fetchWorker = worker.fetch as unknown as (
	request: Request,
	env: Env,
	ctx: { waitUntil(): void; passThroughOnException(): void },
) => Promise<Response>;

const basic = (username: string, password: string) => `Basic ${btoa(`${username}:${password}`)}`;
const bearer = (token: string) => `Bearer ${token}`;

type CallOptions = {
	auth?: string;
	body?: string;
	env?: Env;
};

async function call(method: string, path: string, options: CallOptions = {}): Promise<Response> {
	const headers: Record<string, string> = {};
	if (options.auth) headers.Authorization = options.auth;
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

async function clearBucket(): Promise<void> {
	let cursor: string | undefined;
	do {
		const listed = await BUCKET.list({ cursor });
		const keys = listed.objects.map((object) => object.key);
		if (keys.length > 0) await BUCKET.delete(keys);
		cursor = listed.truncated ? listed.cursor : undefined;
	} while (cursor);
}

async function seedUsers(): Promise<void> {
	const users: Array<[string, string, string, string]> = [
		['alice', 'alice-pw', 'alpha', 'user'],
		['root', 'root-pw', 'all', 'admin'],
	];
	for (const [username, password, project, role] of users) {
		await DB.prepare('INSERT INTO auth (username, password, project, role) VALUES (?, ?, ?, ?)')
			.bind(username, await hashPassword(password), project, role)
			.run();
	}
	await DB.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('maxBackups', '5')").run();
}

async function rawObject(key: string): Promise<Uint8Array | null> {
	const object = await BUCKET.get(key);
	if (!object) return null;
	return new Uint8Array(await object.arrayBuffer());
}

async function rawText(key: string): Promise<string | null> {
	const bytes = await rawObject(key);
	return bytes ? new TextDecoder().decode(bytes) : null;
}

function keyIdOf(cipher: Uint8Array): string {
	const length = cipher[5];
	return new TextDecoder().decode(cipher.subarray(6, 6 + length));
}

function headerLengthOf(cipher: Uint8Array): number {
	return 14 + cipher[5];
}

beforeEach(async () => {
	await DB.batch([DB.prepare('DELETE FROM auth'), DB.prepare('DELETE FROM locks'), DB.prepare('DELETE FROM config')]);
	await clearBucket();
	await seedUsers();
});

afterEach(() => {
	setTelemetryFetchForTesting(undefined);
});

describe('Encryption at rest (E)', () => {
	it('E1: an encrypted write reaches R2 as TSM1 and reads back byte-identical', async () => {
		const state = '{"version":4,"secret":"plain-secret-value"}';
		const write = await call('POST', '/api/v1/states/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			body: state,
			env: K1_ENV,
		});
		expect(write.status).toBe(200);

		const raw = await rawObject('alpha/terraform.tfstate');
		expect(raw).not.toBeNull();
		expect(new TextDecoder().decode(raw!.subarray(0, 4))).toBe('TSM1');
		expect(new TextDecoder().decode(raw!)).not.toContain('plain-secret-value');
		expect(keyIdOf(raw!)).toBe('k1');

		const read = await call('GET', '/api/v1/states/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			env: K1_ENV,
		});
		expect(read.status).toBe(200);
		expect(await read.text()).toBe(state);
	});

	it('E2: legacy plaintext objects are returned as is and encrypted by the next write', async () => {
		const legacy = '{"legacy":true}';
		await BUCKET.put('alpha/terraform.tfstate', legacy);

		const read = await call('GET', '/api/v1/states/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			env: K1_ENV,
		});
		expect(read.status).toBe(200);
		expect(await read.text()).toBe(legacy);

		const next = '{"legacy":false}';
		const write = await call('POST', '/api/v1/states/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			body: next,
			env: K1_ENV,
		});
		expect(write.status).toBe(200);
		const raw = await rawObject('alpha/terraform.tfstate');
		expect(new TextDecoder().decode(raw!.subarray(0, 4))).toBe('TSM1');
		expect(keyIdOf(raw!)).toBe('k1');
	});

	it('E3: an old key still reads old state and new writes use the new key', async () => {
		const first = '{"generation":1}';
		expect((await call('POST', '/api/v1/states/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			body: first,
			env: K1_ENV,
		})).status).toBe(200);

		const oldRead = await call('GET', '/api/v1/states/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			env: K2_ENV,
		});
		expect(oldRead.status).toBe(200);
		expect(await oldRead.text()).toBe(first);

		const second = '{"generation":2}';
		expect((await call('POST', '/api/v1/states/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			body: second,
			env: K2_ENV,
		})).status).toBe(200);

		const raw = await rawObject('alpha/terraform.tfstate');
		expect(keyIdOf(raw!)).toBe('k2');
		const newRead = await call('GET', '/api/v1/states/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			env: K2_ENV,
		});
		expect(newRead.status).toBe(200);
		expect(await newRead.text()).toBe(second);
	});

	it('E4: an encrypted object without any key returns a JSON 500 and no ciphertext', async () => {
		const state = '{"secret":"must-not-leak"}';
		await call('POST', '/api/v1/states/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			body: state,
			env: K1_ENV,
		});

		const read = await call('GET', '/api/v1/states/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			env: NO_KEY_ENV,
		});
		expect(read.status).toBe(500);
		expect(read.headers.get('Content-Type')).toContain('application/json');
		const body = await read.text();
		expect(JSON.parse(body)).toEqual({ error: 'State is encrypted and no key is available' });
		expect(body).not.toContain('TSM1');
		expect(body).not.toContain('must-not-leak');
	});

	it('E5: a tampered first chunk returns a JSON 500', async () => {
		const state = '{"secret":"tamper-me"}';
		await call('POST', '/api/v1/states/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			body: state,
			env: K1_ENV,
		});
		const raw = await rawObject('alpha/terraform.tfstate');
		const tampered = raw!.slice();
		tampered[headerLengthOf(tampered) + 3] ^= 0x01;
		await BUCKET.put('alpha/terraform.tfstate', tampered);

		const read = await call('GET', '/api/v1/states/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			env: K1_ENV,
		});
		expect(read.status).toBe(500);
		expect(read.headers.get('Content-Type')).toContain('application/json');
		const body = await read.text();
		expect(body).not.toContain('tamper-me');
		expect(body).not.toContain('TSM1');
	});

	it('E6: version copies stay encrypted and decrypt to the earlier state', async () => {
		const first = '{"version":1}';
		const second = '{"version":2}';
		for (const body of [first, second]) {
			expect((await call('POST', '/api/v1/states/alpha/terraform.tfstate', {
				auth: basic('alice', 'alice-pw'),
				body,
				env: K1_ENV,
			})).status).toBe(200);
		}

		const historyKeys = (await BUCKET.list({ prefix: 'alpha/terraform.tfstate.history/' })).objects.map((o) => o.key);
		expect(historyKeys).toHaveLength(1);
		expect(await rawObject('alpha/terraform.tfstate.1')).toBeNull();
		const copy = await rawObject(historyKeys[0]);
		expect(copy).not.toBeNull();
		expect(new TextDecoder().decode(copy!.subarray(0, 4))).toBe('TSM1');
		expect(new TextDecoder().decode(copy!)).not.toContain(first);

		const readCopy = await call('GET', `/api/v1/states/${historyKeys[0]}`, {
			auth: basic('alice', 'alice-pw'),
			env: K1_ENV,
		});
		expect(readCopy.status).toBe(200);
		expect(await readCopy.text()).toBe(first);
	});

	it('E7: the admin states backup ZIP contains decrypted states', async () => {
		const current = '{"backup":"current"}';
		const previous = '{"backup":"previous"}';
		for (const body of [previous, current]) {
			await call('POST', '/api/v1/states/alpha/terraform.tfstate', {
				auth: basic('alice', 'alice-pw'),
				body,
				env: K1_ENV,
			});
		}
		const legacy = '{"backup":"legacy"}';
		await BUCKET.put('alpha/legacy.tfstate', legacy);

		const response = await call('GET', '/api/v1/backup/states', {
			auth: bearer(ADMIN_TOKEN),
			env: K1_ENV,
		});
		expect(response.status).toBe(200);
		const zip = await JSZip.loadAsync(new Uint8Array(await response.arrayBuffer()));
		expect(await zip.file('alpha/terraform.tfstate')!.async('string')).toBe(current);
		const historyEntries = zip.file(/^alpha\/terraform\.tfstate\.history\//);
		expect(historyEntries).toHaveLength(1);
		expect(await historyEntries[0].async('string')).toBe(previous);
		expect(await zip.file('alpha/legacy.tfstate')!.async('string')).toBe(legacy);
	});

	it('E7b: an undecryptable object is left out of the ZIP and listed in BACKUP_ERRORS.txt', async () => {
		const state = '{"unknown":"key"}';
		expect((await call('POST', '/api/v1/states/alpha/unknown.tfstate', {
			auth: basic('alice', 'alice-pw'),
			body: state,
			env: { ...BASE_ENV, STATE_KEY: KEY_K9, STATE_KEY_ID: 'k9' } as unknown as Env,
		})).status).toBe(200);

		const response = await call('GET', '/api/v1/backup/states', {
			auth: bearer(ADMIN_TOKEN),
			env: K1_ENV,
		});
		expect(response.status).toBe(200);
		const zip = await JSZip.loadAsync(new Uint8Array(await response.arrayBuffer()));
		expect(zip.file('alpha/unknown.tfstate')).toBeNull();
		const errors = await zip.file('BACKUP_ERRORS.txt')!.async('string');
		expect(errors).toContain('alpha/unknown.tfstate');
		expect(errors).toContain('k9');
		expect(errors).not.toContain('{"unknown"');
	});

	it('E8: without STATE_KEY the raw object is exactly the plaintext', async () => {
		const state = '{"plain":"text"}';
		const write = await call('POST', '/api/v1/states/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			body: state,
			env: NO_KEY_ENV,
		});
		expect(write.status).toBe(200);
		expect(await rawText('alpha/terraform.tfstate')).toBe(state);

		const read = await call('GET', '/api/v1/states/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			env: NO_KEY_ENV,
		});
		expect(read.status).toBe(200);
		expect(await read.text()).toBe(state);
	});

	it('E9: a large (about 5 MB) state round trips through the streaming path', async () => {
		const state = `{"data":"${'x'.repeat(5 * 1024 * 1024)}"}`;
		const write = await call('POST', '/api/v1/states/alpha/big.tfstate', {
			auth: basic('alice', 'alice-pw'),
			body: state,
			env: K1_ENV,
		});
		expect(write.status).toBe(200);
		const raw = await rawObject('alpha/big.tfstate');
		expect(new TextDecoder().decode(raw!.subarray(0, 4))).toBe('TSM1');
		expect(raw!.byteLength).toBeLessThan(state.length + 64 * 1024);

		const read = await call('GET', '/api/v1/states/alpha/big.tfstate', {
			auth: basic('alice', 'alice-pw'),
			env: K1_ENV,
		});
		expect(read.status).toBe(200);
		expect(await read.text()).toBe(state);
	});

	it('E11: a malformed STATE_KEY returns 500 and never writes plaintext', async () => {
		const state = '{"secret":"must-not-be-stored"}';
		const broken = { ...BASE_ENV, STATE_KEY: 'not-base64!!!', STATE_KEY_ID: 'k1' } as unknown as Env;
		const write = await call('POST', '/api/v1/states/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			body: state,
			env: broken,
		});
		expect(write.status).toBe(500);
		expect(await rawObject('alpha/terraform.tfstate')).toBeNull();

		const read = await call('GET', '/api/v1/states/alpha/terraform.tfstate', {
			auth: basic('alice', 'alice-pw'),
			env: broken,
		});
		expect(read.status).toBe(500);
	});

	it('E12: an old key still decrypts when no current STATE_KEY is configured', async () => {
		const state = '{"generation":"old-key-only"}';
		const oldWriteEnv = { ...BASE_ENV, STATE_KEY: KEY_K2, STATE_KEY_ID: 'k0' } as unknown as Env;
		expect((await call('POST', '/api/v1/states/alpha/old.tfstate', {
			auth: basic('alice', 'alice-pw'),
			body: state,
			env: oldWriteEnv,
		})).status).toBe(200);

		const readOnlyOldEnv = { ...BASE_ENV, STATE_KEY_k0: KEY_K2 } as unknown as Env;
		const read = await call('GET', '/api/v1/states/alpha/old.tfstate', {
			auth: basic('alice', 'alice-pw'),
			env: readOnlyOldEnv,
		});
		expect(read.status).toBe(200);
		expect(await read.text()).toBe(state);
	});

	it('E13: an upload without Content-Length uses the buffered ciphertext path', async () => {
		const state = '{"chunked":"upload"}';
		const request = new Request(`${BASE_URL}/api/v1/states/alpha/chunked.tfstate`, {
			method: 'POST',
			headers: {
				Authorization: basic('alice', 'alice-pw'),
				'Content-Type': 'application/json',
			},
			body: new Response(state).body,
			duplex: 'half',
		} as RequestInit & { duplex: 'half' });
		expect(request.headers.get('Content-Length')).toBeNull();
		const write = await fetchWorker(request, K1_ENV, EXECUTION_CTX);
		expect(write.status).toBe(200);

		const raw = await rawObject('alpha/chunked.tfstate');
		expect(new TextDecoder().decode(raw!.subarray(0, 4))).toBe('TSM1');
		const read = await call('GET', '/api/v1/states/alpha/chunked.tfstate', {
			auth: basic('alice', 'alice-pw'),
			env: K1_ENV,
		});
		expect(read.status).toBe(200);
		expect(await read.text()).toBe(state);
	});

	it('E10: encrypted reads and writes export crypto spans and metrics without payload leaks', async () => {
		const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
		setTelemetryFetchForTesting(((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			calls.push({ url, init });
			return Promise.resolve(new Response('{}', { status: 200 }));
		}) as typeof fetch);

		const secret = '{"secret":"otel-secret-value"}';
		const write = await call('POST', '/api/v1/states/alpha/telemetry.tfstate', {
			auth: basic('alice', 'alice-pw'),
			body: secret,
			env: TELEMETRY_ENV,
		});
		expect(write.status).toBe(200);

		const read = await call('GET', '/api/v1/states/alpha/telemetry.tfstate', {
			auth: basic('alice', 'alice-pw'),
			env: TELEMETRY_ENV,
		});
		expect(read.status).toBe(200);
		expect(await read.text()).toBe(secret);

		const traceCalls = calls.filter((call) => call.url.endsWith('/v1/traces'));
		const metricCalls = calls.filter((call) => call.url.endsWith('/v1/metrics'));
		expect(traceCalls).toHaveLength(2);
		expect(metricCalls).toHaveLength(2);

		const spanNames: string[] = traceCalls.flatMap((trace) => {
			const payload = JSON.parse(String(trace.init?.body));
			return payload.resourceSpans.flatMap((resourceSpan: any) =>
				resourceSpan.scopeSpans.flatMap((scopeSpan: any) => scopeSpan.spans.map((span: any) => span.name)),
			);
		});
		expect(spanNames).toContain('tsm.state.encrypt');
		expect(spanNames).toContain('tsm.state.decrypt');

		const metricList: any[] = metricCalls.flatMap((metric) => {
			const payload = JSON.parse(String(metric.init?.body));
			return payload.resourceMetrics.flatMap((resourceMetric: any) =>
				resourceMetric.scopeMetrics.flatMap((scopeMetric: any) => scopeMetric.metrics),
			);
		});
		const opsPoints = metricList
			.filter((metric) => metric.name === 'tsm.crypto.ops')
			.flatMap((metric) => metric.sum.dataPoints);
		expect(opsPoints.length).toBeGreaterThan(0);
		const operationAttributes = opsPoints.map((point: any) =>
			Object.fromEntries(
				point.attributes.map((attribute: any) => {
					const value =
						attribute.value.stringValue ??
						(attribute.value.intValue !== undefined ? Number(attribute.value.intValue) : attribute.value.boolValue);
					return [attribute.key, value];
				}),
			),
		);
		expect(operationAttributes.map((attributes: any) => attributes.op)).toEqual(
			expect.arrayContaining(['encrypt', 'decrypt']),
		);

		const exported = calls.map((call) => String(call.init?.body)).join('\n');
		expect(exported).not.toContain(secret);
		expect(exported).not.toContain('otel-secret-value');
		expect(exported).not.toContain(KEY_K1);
		expect(exported).not.toContain('telemetry.tfstate');
	});
});
