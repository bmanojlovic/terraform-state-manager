import packageJson from '../package.json';
import type { Next } from 'hono';
import { logger } from './logger';
import type { AuthContext, Env, User } from './types';

export type TelemetryAttributeValue = string | number | boolean;
export type TelemetryAttribute = TelemetryAttributeValue | undefined;
export type TelemetryAttributes = Record<string, TelemetryAttribute>;

export interface RequestTelemetryInfo {
	method: string;
	route: string;
	status: number;
	authKind: 'bearer' | 'basic' | 'none';
	project?: string;
	role?: string;
	requestContentLength?: number;
	responseContentLength?: number;
}

export interface TelemetryRecorder {
	readonly enabled: boolean;
	span<T>(name: string, attributes: TelemetryAttributes, fn: () => T | Promise<T>): Promise<T>;
	count(name: string, value: number, attributes?: TelemetryAttributes): void;
	duration(name: string, milliseconds: number, attributes?: TelemetryAttributes): void;
	wrapEnv(env: Env): Env;
	finishRequest(info: RequestTelemetryInfo): void;
	flush(): Promise<void>;
}

export interface CreateTelemetryOptions {
	fetch?: typeof fetch;
	now?: () => number;
}

const SERVICE_NAME = 'tsm';
const TENANT_ID = 'tsm';
const SCOPE_NAME = 'tsm.telemetry';

// Explicit buckets required for tsm.request.duration_ms. The same buckets are
// used for backend call durations so both histograms stay comparable.
export const DURATION_BUCKETS_MS = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];

type SpanKind = 1 | 2 | 3; // OTLP INTERNAL, SERVER, CLIENT
type Backend = 'r2' | 'd1';
type BackendOperation = 'get' | 'put' | 'delete' | 'list' | 'first' | 'run' | 'all' | 'batch';

interface StoredSpan {
	name: string;
	spanId: string;
	kind: SpanKind;
	startMs: number;
	endMs: number;
	attributes: TelemetryAttributes;
	error: boolean;
	parentSpanId?: string;
}

interface CountEvent {
	name: string;
	value: number;
	attributes: TelemetryAttributes;
}

interface DurationEvent {
	name: string;
	value: number;
	attributes: TelemetryAttributes;
}

interface EncodedAttribute {
	key: string;
	value: Record<string, string | number | boolean>;
}

const toNanos = (milliseconds: number): string => String(Math.max(0, Math.round(milliseconds * 1_000_000)));

function randomHex(byteLength: number): string {
	const bytes = new Uint8Array(byteLength);
	crypto.getRandomValues(bytes);
	let output = '';
	for (const byte of bytes) output += byte.toString(16).padStart(2, '0');
	return output;
}

function cleanAttributes(attributes?: TelemetryAttributes): TelemetryAttributes {
	const cleaned: TelemetryAttributes = {};
	if (!attributes) return cleaned;
	for (const [key, value] of Object.entries(attributes)) {
		if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
			cleaned[key] = value;
		}
	}
	return cleaned;
}

function encodeValue(value: TelemetryAttributeValue): Record<string, string | number | boolean> {
	if (typeof value === 'boolean') return { boolValue: value };
	if (typeof value === 'number') {
		return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
	}
	return { stringValue: value };
}

function encodeAttributes(attributes: TelemetryAttributes): EncodedAttribute[] {
	return Object.entries(cleanAttributes(attributes)).map(([key, value]) => ({
		key,
		value: encodeValue(value as TelemetryAttributeValue),
	}));
}

function attributeKey(attributes: TelemetryAttributes): string {
	return JSON.stringify(
		Object.entries(cleanAttributes(attributes)).sort(([left], [right]) => left.localeCompare(right)),
	);
}

function parseHeaders(rawHeaders: string | undefined): Record<string, string> {
	const headers: Record<string, string> = {};
	if (rawHeaders) {
		for (const header of rawHeaders.split(',')) {
			const separator = header.indexOf('=');
			if (separator <= 0) continue;
			const key = header.slice(0, separator).trim();
			if (!key) continue;
			let value = header.slice(separator + 1).trim();
			try {
				value = decodeURIComponent(value);
			} catch {
				// Keep the raw value when it is not valid percent-encoded text.
			}
			headers[key] = value;
		}
	}
	headers['Content-Type'] = 'application/json';
	return headers;
}

function objectSize(value: unknown): number | undefined {
	if (value === null || typeof value !== 'object') return undefined;
	const size = (value as { size?: unknown }).size;
	return typeof size === 'number' && Number.isFinite(size) ? size : undefined;
}

class ActiveTelemetry implements TelemetryRecorder {
	readonly enabled = true;
	private readonly endpoint: string;
	private readonly headers: Record<string, string>;
	private readonly fetchFn: typeof fetch;
	private readonly now: () => number;
	private readonly startedAtMs: number;
	private readonly traceId: string;
	private readonly rootSpanId: string;
	private readonly spans: StoredSpan[] = [];
	private readonly counts: CountEvent[] = [];
	private readonly durations: DurationEvent[] = [];
	private finished = false;
	private flushed = false;

	constructor(env: Env, endpoint: string, options: CreateTelemetryOptions) {
		this.endpoint = endpoint.replace(/\/+$/, '');
		this.headers = parseHeaders(env.OTEL_EXPORTER_OTLP_HEADERS);
		// Keep fetch unbound from this object: workerd throws "Illegal invocation"
		// when its global fetch is called as a method of another receiver.
		const fetchImpl = options.fetch ?? globalThis.fetch;
		this.fetchFn = (input, init) => fetchImpl(input, init);
		this.now = options.now ?? (() => Date.now());
		this.startedAtMs = this.now();
		this.traceId = randomHex(16);
		this.rootSpanId = randomHex(8);
	}

	async span<T>(
		name: string,
		attributes: TelemetryAttributes,
		fn: () => T | Promise<T>,
		kind: SpanKind = 1,
	): Promise<T> {
		const startMs = this.now();
		try {
			const result = await fn();
			this.spans.push({
				name,
				spanId: randomHex(8),
				kind,
				parentSpanId: this.rootSpanId,
				startMs,
				endMs: this.now(),
				attributes,
				error: false,
			});
			return result;
		} catch (error) {
			this.spans.push({
				name,
				spanId: randomHex(8),
				kind,
				parentSpanId: this.rootSpanId,
				startMs,
				endMs: this.now(),
				attributes,
				error: true,
			});
			throw error;
		}
	}

	count(name: string, value: number, attributes?: TelemetryAttributes): void {
		this.counts.push({ name, value, attributes: attributes ?? {} });
	}

	duration(name: string, milliseconds: number, attributes?: TelemetryAttributes): void {
		this.durations.push({ name, value: milliseconds, attributes: attributes ?? {} });
	}

	wrapEnv(env: Env): Env {
		const wrapped: Env = { ...env };
		if (env.DB) wrapped.DB = wrapD1Database(env.DB, this);
		if (env.BUCKET) wrapped.BUCKET = wrapR2Bucket(env.BUCKET, this);
		return wrapped;
	}

	finishRequest(info: RequestTelemetryInfo): void {
		if (this.finished) return;
		this.finished = true;

		const endMs = this.now();
		const outcome = info.status >= 500 ? 'server_error' : info.status >= 400 ? 'client_error' : 'ok';
		const requestAttributes: TelemetryAttributes = {
			'http.route': info.route,
			'http.request.method': info.method,
			'http.response.status_code': info.status,
		};
		const metricAttributes: TelemetryAttributes = { ...requestAttributes, outcome };
		const spanAttributes: TelemetryAttributes = { ...requestAttributes, 'tsm.auth.kind': info.authKind };

		if (info.project) spanAttributes['tsm.project'] = info.project;
		if (info.role) spanAttributes['tsm.user.role'] = info.role;
		if (info.requestContentLength !== undefined) spanAttributes['http.request.body.size'] = info.requestContentLength;
		if (info.responseContentLength !== undefined) spanAttributes['http.response.body.size'] = info.responseContentLength;

		this.spans.push({
			name: `${info.method} ${info.route}`,
			spanId: this.rootSpanId,
			kind: 2,
			startMs: this.startedAtMs,
			endMs,
			attributes: spanAttributes,
			error: info.status >= 500,
		});
		this.count('tsm.requests', 1, metricAttributes);
		this.duration('tsm.request.duration_ms', endMs - this.startedAtMs, metricAttributes);
	}

	async backendCall<T>(backend: Backend, operation: BackendOperation, fn: () => Promise<T>): Promise<T> {
		const spanAttributes: TelemetryAttributes = { backend, operation };
		return this.span(`${backend}.${operation}`, spanAttributes, async () => {
			const startMs = this.now();
			try {
				const result = await fn();
				const outcome = backend === 'r2' && operation === 'get' && result === null ? 'miss' : 'ok';
				const metricAttributes: TelemetryAttributes = { backend, operation, outcome };
				const size = objectSize(result);
				if (backend === 'r2' && size !== undefined) spanAttributes['tsm.backend.object.size'] = size;
				spanAttributes.outcome = outcome;
				this.duration('tsm.backend.call_ms', this.now() - startMs, metricAttributes);
				this.count('tsm.backend.calls', 1, metricAttributes);
				return result;
			} catch (error) {
				const metricAttributes: TelemetryAttributes = { backend, operation, outcome: 'error' };
				spanAttributes.outcome = 'error';
				this.duration('tsm.backend.call_ms', this.now() - startMs, metricAttributes);
				this.count('tsm.backend.calls', 1, metricAttributes);
				throw error;
			}
		}, 3);
	}

	async flush(): Promise<void> {
		if (this.flushed) return;
		this.flushed = true;

		try {
			const payloads: Array<[string, unknown]> = [
				['/v1/traces', this.buildTracePayload()],
				['/v1/metrics', this.buildMetricPayload()],
			];
			let failures = 0;
			for (const [path, payload] of payloads) {
				if (!(await this.post(path, payload))) failures += 1;
			}
			if (failures > 0) {
				// Never log headers, bodies or endpoint credentials. A count is enough
				// to notice that the collector is unreachable.
				logger.error(`Telemetry export failed for ${failures} of ${payloads.length} payloads`);
			}
		} catch {
			logger.error('Telemetry export failed');
		}
	}

	private async post(path: string, payload: unknown): Promise<boolean> {
		try {
			const response = await this.fetchFn(`${this.endpoint}${path}`, {
				method: 'POST',
				headers: { ...this.headers },
				body: JSON.stringify(payload),
			});
			if (!response.ok) logger.error(`Telemetry export ${path} returned HTTP ${response.status}`);
			return response.ok;
		} catch (error) {
			logger.error(`Telemetry export ${path} failed: ${error instanceof Error ? error.name : 'unknown error'}`);
			return false;
		}
	}

	private buildTracePayload(): unknown {
		const resourceAttributes = encodeAttributes({
			'service.name': SERVICE_NAME,
			'service.version': packageJson.version,
			'tenant.id': TENANT_ID,
		});

		const spans = this.spans.map((span) => {
			const encoded: Record<string, unknown> = {
				traceId: this.traceId,
				spanId: span.spanId,
				name: span.name,
				kind: span.kind,
				startTimeUnixNano: toNanos(span.startMs),
				endTimeUnixNano: toNanos(span.endMs),
				attributes: encodeAttributes(span.attributes),
				status: { code: span.error ? 2 : 0 },
			};
			if (span.parentSpanId) encoded.parentSpanId = span.parentSpanId;
			return encoded;
		});

		return {
			resourceSpans: [
				{
					resource: { attributes: resourceAttributes },
					scopeSpans: [
						{
							scope: { name: SCOPE_NAME, version: packageJson.version },
							spans,
						},
					],
				},
			],
		};
	}

	private buildMetricPayload(): unknown {
		const resourceAttributes = encodeAttributes({
			'service.name': SERVICE_NAME,
			'service.version': packageJson.version,
			'tenant.id': TENANT_ID,
		});
		const startTimeUnixNano = toNanos(this.startedAtMs);
		const timeUnixNano = toNanos(this.now());
		const metrics: unknown[] = [];

		const sums = new Map<string, { name: string; points: Map<string, { attributes: TelemetryAttributes; value: number }> }>();
		for (const event of this.counts) {
			let series = sums.get(event.name);
			if (!series) {
				series = { name: event.name, points: new Map() };
				sums.set(event.name, series);
			}
			const pointKey = attributeKey(event.attributes);
			const point = series.points.get(pointKey);
			if (point) point.value += event.value;
			else series.points.set(pointKey, { attributes: event.attributes, value: event.value });
		}

		for (const series of sums.values()) {
			const dataPoints = Array.from(series.points.values()).map((point) => {
				const dataPoint: Record<string, unknown> = {
					attributes: encodeAttributes(point.attributes),
					startTimeUnixNano,
					timeUnixNano,
				};
				if (Number.isInteger(point.value)) dataPoint.asInt = String(point.value);
				else dataPoint.asDouble = point.value;
				return dataPoint;
			});
			metrics.push({
				name: series.name,
				sum: {
					aggregationTemporality: 1,
					isMonotonic: true,
					dataPoints,
				},
			});
		}

		const histograms = new Map<
			string,
			{ name: string; points: Map<string, { attributes: TelemetryAttributes; values: number[] }> }
		>();
		for (const event of this.durations) {
			let series = histograms.get(event.name);
			if (!series) {
				series = { name: event.name, points: new Map() };
				histograms.set(event.name, series);
			}
			const pointKey = attributeKey(event.attributes);
			const point = series.points.get(pointKey);
			if (point) point.values.push(event.value);
			else series.points.set(pointKey, { attributes: event.attributes, values: [event.value] });
		}

		for (const series of histograms.values()) {
			const dataPoints = Array.from(series.points.values()).map((point) => {
				const bucketCounts = new Array(DURATION_BUCKETS_MS.length + 1).fill(0) as number[];
				let sum = 0;
				for (const value of point.values) {
					sum += value;
					const bucket = DURATION_BUCKETS_MS.findIndex((bound) => value <= bound);
					bucketCounts[bucket === -1 ? DURATION_BUCKETS_MS.length : bucket] += 1;
				}
				return {
					attributes: encodeAttributes(point.attributes),
					startTimeUnixNano,
					timeUnixNano,
					count: String(point.values.length),
					sum,
					bucketCounts: bucketCounts.map((count) => String(count)),
					explicitBounds: [...DURATION_BUCKETS_MS],
				};
			});
			metrics.push({
				name: series.name,
				unit: 'ms',
				histogram: {
					aggregationTemporality: 1,
					dataPoints,
				},
			});
		}

		return {
			resourceMetrics: [
				{
					resource: { attributes: resourceAttributes },
					scopeMetrics: [
						{
							scope: { name: SCOPE_NAME, version: packageJson.version },
							metrics,
						},
					],
				},
			],
		};
	}
}

const NOOP_RECORDER: TelemetryRecorder = {
	enabled: false,
	async span<T>(_name: string, _attributes: TelemetryAttributes, fn: () => T | Promise<T>): Promise<T> {
		return await fn();
	},
	count() {},
	duration() {},
	wrapEnv(env: Env): Env {
		return env;
	},
	finishRequest() {},
	async flush() {},
};

export function createTelemetry(env: Env, options: CreateTelemetryOptions = {}): TelemetryRecorder {
	const endpoint = typeof env.OTEL_EXPORTER_OTLP_ENDPOINT === 'string' ? env.OTEL_EXPORTER_OTLP_ENDPOINT.trim() : '';
	const fetchFn = options.fetch ?? globalThis.fetch;
	if (!endpoint || typeof fetchFn !== 'function') return NOOP_RECORDER;
	return new ActiveTelemetry(env, endpoint, { ...options, fetch: fetchFn });
}

// Test hook: keeps the exporter independent from the global fetch so tests can
// capture OTLP payloads without any network access. Passing undefined restores
// the global fetch implementation.
let fetchOverrideForTesting: typeof fetch | undefined;

export function setTelemetryFetchForTesting(fetchImpl: typeof fetch | undefined): void {
	fetchOverrideForTesting = fetchImpl;
}

function wrapD1Statement(
	statement: D1PreparedStatement,
	recorder: ActiveTelemetry,
	originals: WeakMap<object, D1PreparedStatement>,
): D1PreparedStatement {
	const wrapped = new Proxy(statement as unknown as Record<PropertyKey, unknown>, {
		get(target, property) {
			const original = target as unknown as D1PreparedStatement;
			if (property === 'bind') {
				return (...values: unknown[]) => wrapD1Statement(original.bind(...values), recorder, originals);
			}
			if (property === 'first' || property === 'run' || property === 'all') {
				return (...args: unknown[]) => {
					const method = original[property] as (...methodArgs: unknown[]) => Promise<unknown>;
					return recorder.backendCall('d1', property, () => method.apply(original, args));
				};
			}
			const value = Reflect.get(target, property, original);
			return typeof value === 'function' ? value.bind(original) : value;
		},
	}) as unknown as D1PreparedStatement;
	originals.set(wrapped as object, statement);
	return wrapped;
}

function wrapD1Database(database: D1Database, recorder: ActiveTelemetry): D1Database {
	const originals = new WeakMap<object, D1PreparedStatement>();
	return new Proxy(database as unknown as Record<PropertyKey, unknown>, {
		get(target, property) {
			const original = target as unknown as D1Database;
			if (property === 'prepare') {
				return (query: string) => wrapD1Statement(original.prepare(query), recorder, originals);
			}
			if (property === 'batch') {
				return (statements: D1PreparedStatement[]) => {
					const unwrapped = statements.map((statement) => originals.get(statement as object) ?? statement);
					return recorder.backendCall('d1', 'batch', () => original.batch(unwrapped));
				};
			}
			const value = Reflect.get(target, property, original);
			return typeof value === 'function' ? value.bind(original) : value;
		},
	}) as unknown as D1Database;
}

function wrapR2Bucket(bucket: R2Bucket, recorder: ActiveTelemetry): R2Bucket {
	const operations = new Set<BackendOperation>(['get', 'put', 'delete', 'list']);
	return new Proxy(bucket as unknown as Record<PropertyKey, unknown>, {
		get(target, property) {
			const original = target as unknown as R2Bucket;
			if (typeof property === 'string' && operations.has(property as BackendOperation)) {
				return (...args: unknown[]) => {
					const method = original[property as 'get' | 'put' | 'delete' | 'list'] as (
						...methodArgs: unknown[]
					) => Promise<unknown>;
					return recorder.backendCall('r2', property as BackendOperation, () => method.apply(original, args));
				};
			}
			const value = Reflect.get(target, property, original);
			return typeof value === 'function' ? value.bind(original) : value;
		},
	}) as unknown as R2Bucket;
}

function authKindFromHeader(header: string | undefined): 'bearer' | 'basic' | 'none' {
	if (!header) return 'none';
	if (/^bearer\s/i.test(header)) return 'bearer';
	if (/^basic\s/i.test(header)) return 'basic';
	return 'none';
}

function contentLength(header: string | null | undefined): number | undefined {
	if (!header) return undefined;
	const value = Number(header);
	return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function routePattern(c: AuthContext): string {
	// Prefer the most specific matched route. This also yields the handler's
	// route pattern for requests that stop in auth middleware with a 401/403.
	try {
		const matchedRoutes = c.req.matchedRoutes;
		for (let index = matchedRoutes.length - 1; index >= 0; index--) {
			const route = matchedRoutes[index]?.path;
			if (route && route !== '*') return route;
		}
	} catch {
		// Fall through to routePath, then to the generic route name.
	}
	try {
		const route = c.req.routePath;
		if (route && route !== '*') return route;
	} catch {
		// Fall through to the generic route name.
	}
	return 'unknown';
}

function projectFromRequest(c: AuthContext, route: string): string | undefined {
	let project: string | undefined;
	try {
		project = c.req.param('projectName');
	} catch {
		project = undefined;
	}
	if (project) return project;

	const routeParts = route.split('/');
	const projectIndex = routeParts.indexOf(':projectName');
	if (projectIndex < 0) return undefined;
	const pathParts = c.req.path.split('/');
	const rawProject = pathParts[projectIndex];
	if (!rawProject) return undefined;
	try {
		return decodeURIComponent(rawProject);
	} catch {
		return rawProject;
	}
}

export async function telemetryMiddleware(c: AuthContext, next: Next): Promise<void> {
	const recorder = createTelemetry(c.env, fetchOverrideForTesting ? { fetch: fetchOverrideForTesting } : undefined);
	if (!recorder.enabled) {
		c.set('telemetry', recorder);
		await next();
		return;
	}

	const authKind = authKindFromHeader(c.req.header('Authorization'));
	const requestContentLength = contentLength(c.req.header('Content-Length'));
	c.set('telemetry', recorder);
	c.env = recorder.wrapEnv(c.env);

	let status = 500;
	let thrown: unknown;
	try {
		await next();
		status = c.res.status;
	} catch (error) {
		thrown = error;
	}

	const user = c.get('user') as User | undefined;
	const route = routePattern(c);
	const responseContentLength = contentLength(c.res.headers.get('Content-Length'));
	recorder.finishRequest({
		method: c.req.method,
		route,
		status,
		authKind,
		project: projectFromRequest(c, route),
		role: user?.role,
		requestContentLength,
		responseContentLength,
	});

	try {
		c.executionCtx.waitUntil(recorder.flush());
	} catch {
		// Some tests call worker.fetch without an execution context. Awaiting here
		// keeps those tests deterministic; flush never rejects.
		await recorder.flush();
	}

	if (thrown !== undefined) throw thrown;
}
