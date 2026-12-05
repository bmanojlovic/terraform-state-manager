import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/index';
import { hashPassword } from '../src/utils';
import { createTelemetry, setTelemetryFetchForTesting } from '../src/telemetry';
import type { Env } from '../src/types';

const ADMIN_TOKEN = 'test-admin-token';
const BASE_URL = 'http://example.com';
const ENDPOINT = 'https://otel.test';
const OTEL_HEADERS = 'Authorization=Bearer%20abc,X-Test=yes';

const DB = (env as unknown as { DB: D1Database }).DB;
const BUCKET = (env as unknown as { BUCKET: R2Bucket }).BUCKET;
const BASE_ENV = { ...env, AUTH_TOKEN: ADMIN_TOKEN } as unknown as Env;
const ENABLED_ENV = {
	...BASE_ENV,
	OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT,
	OTEL_EXPORTER_OTLP_HEADERS: OTEL_HEADERS,
} as Env;

const fetchWorker = worker.fetch as unknown as (
	request: Request,
	env: Env,
	ctx: { waitUntil(promise: Promise<unknown>): void; passThroughOnException(): void },
) => Promise<Response>;

type FetchCall = { url: string; init: RequestInit | undefined };
type EncodedAttribute = { key: string; value: Record<string, unknown> };
type OtlpSpan = {
	traceId: string;
	spanId: string;
	parentSpanId?: string;
	name: string;
	kind: number;
	status?: { code?: number };
	attributes: EncodedAttribute[];
};
type OtlpMetric = {
	name: string;
	sum?: {
		aggregationTemporality: number;
		isMonotonic: boolean;
		dataPoints: Array<Record<string, unknown> & { attributes: EncodedAttribute[] }>;
	};
	histogram?: {
		aggregationTemporality: number;
		dataPoints: Array<
			Record<string, unknown> & {
				attributes: EncodedAttribute[];
				explicitBounds: number[];
				bucketCounts: string[];
			}
		>;
	};
	gauge?: unknown;
};

const basic = (username: string, password: string) => `Basic ${btoa(`${username}:${password}`)}`;
const bearer = (token: string) => `Bearer ${token}`;

function installFetch(handler?: (url: string, init: RequestInit | undefined) => Promise<Response>): FetchCall[] {
	const calls: FetchCall[] = [];
	const fakeFetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
		calls.push({ url, init });
		if (handler) return handler(url, init);
		return Promise.resolve(new Response('{}', { status: 200 }));
	}) as typeof fetch;
	setTelemetryFetchForTesting(fakeFetch);
	return calls;
}

function decodeAttribute(attribute: EncodedAttribute): unknown {
	if ('stringValue' in attribute.value) return attribute.value.stringValue;
	if ('intValue' in attribute.value) return Number(attribute.value.intValue);
	if ('doubleValue' in attribute.value) return attribute.value.doubleValue;
	if ('boolValue' in attribute.value) return attribute.value.boolValue;
	return undefined;
}

function attributesOf(attributes: EncodedAttribute[]): Record<string, unknown> {
	return Object.fromEntries(attributes.map((attribute) => [attribute.key, decodeAttribute(attribute)]));
}

function parsePayload(call: FetchCall | undefined): any {
	if (!call) throw new Error('missing OTLP export call');
	return JSON.parse(String(call.init?.body));
}

function spansOf(payload: any): OtlpSpan[] {
	return payload.resourceSpans.flatMap((resourceSpan: any) =>
		resourceSpan.scopeSpans.flatMap((scopeSpan: any) => scopeSpan.spans as OtlpSpan[]),
	);
}

function resourceAttributesOf(payload: any): EncodedAttribute[] {
	return payload.resourceSpans[0].resource.attributes;
}

function metricsOf(payload: any): OtlpMetric[] {
	return payload.resourceMetrics.flatMap((resourceMetric: any) =>
		resourceMetric.scopeMetrics.flatMap((scopeMetric: any) => scopeMetric.metrics as OtlpMetric[]),
	);
}

function metricNamed(payload: any, name: string): OtlpMetric | undefined {
	return metricsOf(payload).find((metric) => metric.name === name);
}

async function call(
	method: string,
	path: string,
	options: { auth?: string; body?: string; env?: Env } = {},
): Promise<Response> {
	const headers: Record<string, string> = {};
	if (options.auth) headers.Authorization = options.auth;
	if (options.body !== undefined) headers['Content-Type'] = 'application/json';

	const pending: Promise<unknown>[] = [];
	const ctx = {
		waitUntil(promise: Promise<unknown>) {
			pending.push(promise);
		},
		passThroughOnException() {},
	};
	const response = await fetchWorker(
		new Request(`${BASE_URL}${path}`, { method, headers, body: options.body }),
		options.env ?? BASE_ENV,
		ctx,
	);
	await Promise.all(pending);
	return response;
}

async function seedUser(username: string, password: string, project: string, role: string): Promise<void> {
	await DB.prepare('INSERT INTO auth (username, password, project, role) VALUES (?, ?, ?, ?)')
		.bind(username, await hashPassword(password), project, role)
		.run();
}

beforeEach(async () => {
	await DB.batch([DB.prepare('DELETE FROM auth'), DB.prepare('DELETE FROM locks'), DB.prepare('DELETE FROM config')]);
	let cursor: string | undefined;
	do {
		const listed = await BUCKET.list({ cursor });
		const keys = listed.objects.map((object) => object.key);
		if (keys.length > 0) await BUCKET.delete(keys);
		cursor = listed.truncated ? listed.cursor : undefined;
	} while (cursor);

	await seedUser('alice', 'alice-pw', 'alpha', 'user');
	await seedUser('root', 'root-pw', 'all', 'admin');
	await BUCKET.put('alpha/terraform.tfstate', '{"owner":"alpha"}');
});

afterEach(() => {
	setTelemetryFetchForTesting(undefined);
});

describe('OpenTelemetry export', () => {
	it('T1: telemetry stays off when no endpoint is configured', async () => {
		const calls = installFetch();
		const response = await call('GET', '/api/v1/states', { auth: bearer(ADMIN_TOKEN) });

		expect(response.status).toBe(200);
		expect(calls).toHaveLength(0);
	});

	it('T2: enabled exports one trace and one metric POST with resource attributes', async () => {
		const calls = installFetch();
		const response = await call('GET', '/api/v1/states', { auth: bearer(ADMIN_TOKEN), env: ENABLED_ENV });
		expect(response.status).toBe(200);

		expect(calls).toHaveLength(2);
		expect(calls.map((call) => call.url).sort()).toEqual([`${ENDPOINT}/v1/metrics`, `${ENDPOINT}/v1/traces`]);
		for (const exported of calls) {
			const headers = new Headers(exported.init?.headers);
			expect(headers.get('Content-Type')).toBe('application/json');
			expect(headers.get('Authorization')).toBe('Bearer abc');
			expect(headers.get('X-Test')).toBe('yes');
		}

		const tracesCall = calls.find((call) => call.url.endsWith('/v1/traces'));
		const resourceAttributes = attributesOf(resourceAttributesOf(parsePayload(tracesCall)));
		expect(resourceAttributes['service.name']).toBe('tsm');
		expect(resourceAttributes['tenant.id']).toBe('tsm');
		expect(typeof resourceAttributes['service.version']).toBe('string');

		for (const span of spansOf(parsePayload(tracesCall))) {
			const spanAttributes = attributesOf(span.attributes);
			expect(spanAttributes).not.toHaveProperty('service.name');
			expect(spanAttributes).not.toHaveProperty('tenant.id');
		}
	});

	it('T3: the server span uses the route pattern and client spans share its trace and parent id', async () => {
		const calls = installFetch();
		const response = await call('GET', '/api/v1/states/alpha/terraform.tfstate', {
			auth: bearer(ADMIN_TOKEN),
			env: ENABLED_ENV,
		});
		expect(response.status).toBe(200);
		expect(await response.text()).toBe('{"owner":"alpha"}');

		const spans = spansOf(parsePayload(calls.find((call) => call.url.endsWith('/v1/traces'))));
		const serverSpan = spans.find((span) => span.kind === 2);
		expect(serverSpan).toBeDefined();
		expect(serverSpan?.name).toBe('GET /api/v1/states/:projectName/*');
		const serverAttributes = attributesOf(serverSpan!.attributes);
		expect(serverAttributes['http.route']).toBe('/api/v1/states/:projectName/*');
		expect(serverAttributes['http.request.method']).toBe('GET');
		expect(serverAttributes['http.response.status_code']).toBe(200);
		expect(serverAttributes['tsm.project']).toBe('alpha');
		expect(serverAttributes['tsm.auth.kind']).toBe('bearer');
		expect(serverAttributes['tsm.user.role']).toBe('admin');

		const clientSpans = spans.filter((span) => span.kind === 3);
		expect(clientSpans.length).toBeGreaterThan(0);
		for (const clientSpan of clientSpans) {
			expect(clientSpan.traceId).toBe(serverSpan!.traceId);
			expect(clientSpan.parentSpanId).toBe(serverSpan!.spanId);
			expect(clientSpan.name).toMatch(/^r2\.|^d1\./);
		}
	});

	it('T4: an R2 miss is recorded and a failing backend call produces an error status', async () => {
		const missCalls = installFetch();
		const missing = await call('GET', '/api/v1/states/alpha/missing.tfstate', {
			auth: bearer(ADMIN_TOKEN),
			env: ENABLED_ENV,
		});
		expect(missing.status).toBe(404);

		const missSpans = spansOf(parsePayload(missCalls.find((call) => call.url.endsWith('/v1/traces'))));
		const missGet = missSpans.find((span) => span.name === 'r2.get');
		expect(missGet).toBeDefined();
		expect(attributesOf(missGet!.attributes).outcome).toBe('miss');

		const missMetrics = parsePayload(missCalls.find((call) => call.url.endsWith('/v1/metrics')));
		const backendCalls = metricNamed(missMetrics, 'tsm.backend.calls');
		expect(backendCalls?.sum?.dataPoints).toHaveLength(1);
		expect(attributesOf(backendCalls!.sum!.dataPoints[0].attributes).outcome).toBe('miss');

		const throwingBucket = {
			get: async () => {
				throw new Error('r2 unavailable');
			},
			put: async () => {
				throw new Error('r2 unavailable');
			},
			delete: async () => {
				throw new Error('r2 unavailable');
			},
			list: async () => {
				throw new Error('r2 unavailable');
			},
		} as unknown as R2Bucket;
		const errorCalls = installFetch();
		const failed = await call('GET', '/api/v1/states/alpha/terraform.tfstate', {
			auth: bearer(ADMIN_TOKEN),
			env: { ...ENABLED_ENV, BUCKET: throwingBucket },
		});
		expect(failed.status).toBe(500);

		const errorTraces = parsePayload(errorCalls.find((call) => call.url.endsWith('/v1/traces')));
		const errorSpans = spansOf(errorTraces);
		const errorServerSpan = errorSpans.find((span) => span.kind === 2);
		expect(errorServerSpan?.status?.code).toBe(2);
		expect(attributesOf(errorServerSpan!.attributes)['http.response.status_code']).toBe(500);

		const errorGet = errorSpans.find((span) => span.name === 'r2.get');
		expect(errorGet?.status?.code).toBe(2);
		expect(attributesOf(errorGet!.attributes).outcome).toBe('error');

		const errorMetrics = parsePayload(errorCalls.find((call) => call.url.endsWith('/v1/metrics')));
		const requestMetric = metricNamed(errorMetrics, 'tsm.requests');
		expect(attributesOf(requestMetric!.sum!.dataPoints[0].attributes).outcome).toBe('server_error');
	});

	it('T5: request metrics use a DELTA monotonic sum and a histogram with explicit buckets', async () => {
		const calls = installFetch();
		const response = await call('GET', '/api/v1/states', { auth: bearer(ADMIN_TOKEN), env: ENABLED_ENV });
		expect(response.status).toBe(200);

		const metrics = parsePayload(calls.find((call) => call.url.endsWith('/v1/metrics')));
		const requests = metricNamed(metrics, 'tsm.requests');
		expect(requests?.gauge).toBeUndefined();
		expect(requests?.sum).toBeDefined();
		expect(requests?.sum?.aggregationTemporality).toBe(1);
		expect(requests?.sum?.isMonotonic).toBe(true);
		expect(requests?.sum?.dataPoints).toHaveLength(1);
		expect(requests?.sum?.dataPoints[0].asInt).toBe('1');

		const duration = metricNamed(metrics, 'tsm.request.duration_ms');
		expect(duration?.gauge).toBeUndefined();
		expect(duration?.histogram).toBeDefined();
		expect(duration?.histogram?.aggregationTemporality).toBe(1);
		expect(duration?.histogram?.dataPoints).toHaveLength(1);
		expect(duration?.histogram?.dataPoints[0].explicitBounds).toEqual([
			1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000,
		]);
		expect(duration?.histogram?.dataPoints[0].bucketCounts).toHaveLength(14);
		expect(duration?.histogram?.dataPoints[0].count).toBe('1');
	});

	it('D1 prepared chains and batch keep working through the wrapped env', async () => {
		const calls: FetchCall[] = [];
		const fakeFetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			calls.push({ url, init });
			return Promise.resolve(new Response('{}', { status: 200 }));
		}) as typeof fetch;
		const recorder = createTelemetry(ENABLED_ENV, { fetch: fakeFetch });
		const wrapped = recorder.wrapEnv(ENABLED_ENV);

		const first = await wrapped.DB.prepare('SELECT username FROM auth WHERE username = ?')
			.bind('alice')
			.first<{ username: string }>();
		expect(first?.username).toBe('alice');
		const all = await wrapped.DB.prepare('SELECT username FROM auth').all<{ username: string }>();
		expect(all.results.length).toBeGreaterThanOrEqual(2);
		await wrapped.DB.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)')
			.bind('telemetryTest', '1')
			.run();
		const batch = await wrapped.DB.batch([
			wrapped.DB.prepare('DELETE FROM config WHERE key = ?').bind('telemetryTest'),
			wrapped.DB.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('telemetryTest', '2')"),
		]);
		expect(batch).toHaveLength(2);

		recorder.finishRequest({ method: 'GET', route: '/test', status: 200, authKind: 'none' });
		await recorder.flush();
		const metrics = parsePayload(calls.find((call) => call.url.endsWith('/v1/metrics')));
		const backendCalls = metricNamed(metrics, 'tsm.backend.calls');
		const operations = backendCalls!.sum!.dataPoints.map((point) => attributesOf(point.attributes).operation);
		expect(operations).toEqual(expect.arrayContaining(['first', 'all', 'run', 'batch']));
	});

	it('T6: Basic auth state writes never export credentials, state content or object keys', async () => {
		const calls = installFetch();
		const credentials = basic('alice', 'alice-pw');
		const response = await call('POST', '/api/v1/states/alpha/terraform.tfstate', {
			auth: credentials,
			body: '{"secret":"sekret-value"}',
			env: ENABLED_ENV,
		});
		expect(response.status).toBe(200);
		expect(calls).toHaveLength(2);

		const exported = calls.map((call) => String(call.init?.body)).join('\n');
		for (const forbidden of ['alice-pw', 'alice', btoa('alice:alice-pw'), 'sekret-value', 'terraform.tfstate', 'Authorization']) {
			expect(exported).not.toContain(forbidden);
		}
	});

	it('T7: export failures never change the response', async () => {
		installFetch(() => Promise.reject(new Error('collector unreachable')));
		const rejected = await call('GET', '/api/v1/states', { auth: bearer(ADMIN_TOKEN), env: ENABLED_ENV });
		expect(rejected.status).toBe(200);

		installFetch(async () => new Response('nope', { status: 500 }));
		const serverError = await call('GET', '/api/v1/states', { auth: bearer(ADMIN_TOKEN), env: ENABLED_ENV });
		expect(serverError.status).toBe(200);
	});
	it('T8: the states backup counts requests by scope and never exports the project name', async () => {
		await BUCKET.put('gamma-secret/terraform.tfstate', '{}');
		for (const [query, scope] of [
			['?project=gamma-secret', 'project'],
			['', 'all'],
		] as const) {
			const calls = installFetch();
			const response = await call('GET', `/api/v1/backup/states${query}`, {
				auth: bearer(ADMIN_TOKEN),
				env: ENABLED_ENV,
			});
			expect(response.status).toBe(200);
			await response.arrayBuffer();
			const metricsCall = calls.find((call) => call.url.endsWith('/v1/metrics'));
			const metric = metricNamed(parsePayload(metricsCall), 'tsm.backup.requests');
			expect(metric?.sum?.dataPoints).toHaveLength(1);
			expect(attributesOf(metric!.sum!.dataPoints[0].attributes)).toMatchObject({ kind: 'states', scope });
			for (const exported of calls) expect(String(exported.init?.body)).not.toContain('gamma-secret');
		}
	});
	it('T9: archiving the previous version into history is counted without exporting keys', async () => {
		installFetch();
		await call('POST', '/api/v1/states/alpha/hist-secret.tfstate', { auth: bearer(ADMIN_TOKEN), body: '{"v":1}', env: ENABLED_ENV });
		const calls = installFetch();
		const response = await call('POST', '/api/v1/states/alpha/hist-secret.tfstate', {
			auth: bearer(ADMIN_TOKEN),
			body: '{"v":2}',
			env: ENABLED_ENV,
		});
		expect(response.status).toBe(200);
		const metric = metricNamed(parsePayload(calls.find((call) => call.url.endsWith('/v1/metrics'))), 'tsm.history.ops');
		const points = metric!.sum!.dataPoints.map((point) => attributesOf(point.attributes));
		expect(points).toContainEqual(expect.objectContaining({ op: 'archive', outcome: 'ok' }));
		for (const exported of calls) expect(String(exported.init?.body)).not.toContain('hist-secret');
	});
});

describe('telemetry exporter fetch binding', () => {
	it('calls fetch without a foreign receiver (workerd throws Illegal invocation otherwise)', async () => {
		const urls: string[] = [];
		// Mimics the workerd global fetch: it refuses to run when invoked as a
		// method of some other object.
		const strictFetch = function (this: unknown, input: RequestInfo | URL): Promise<Response> {
			if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
			urls.push(String(input));
			return Promise.resolve(new Response('{}', { status: 200 }));
		} as typeof fetch;
		const recorder = createTelemetry(ENABLED_ENV, { fetch: strictFetch });
		recorder.count('tsm.requests', 1, {});
		await recorder.flush();
		expect(urls).toEqual([`${ENDPOINT}/v1/traces`, `${ENDPOINT}/v1/metrics`]);
	});
});
