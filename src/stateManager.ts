import { Env, AuthContext } from './types';
import { getRetention } from './configManager';
import { sanitizePath } from './utils';
import { logger } from './logger';
import type { TelemetryAttributes, TelemetryRecorder } from './telemetry';
import {
	archiveCurrentVersion,
	deleteStateObjects,
	pruneHistory,
} from './stateHistory';
import {
	CHUNK_SIZE,
	ENCRYPTED_CHUNK_SIZE,
	MAGIC,
	TAG_SIZE,
	StateCryptoError,
	decryptStream,
	encryptStream,
	encryptedLength,
	loadKeyring,
	plaintextLength,
} from './stateCrypto';
import type { CryptoHeaderInfo, CryptoStreamStats, StateKeyring } from './stateCrypto';

export interface GetStateOptions {
	telemetry?: TelemetryRecorder;
	// Internal: how many times the read was restarted because the object changed
	// between the header read and the body read.
	attempt?: number;
}

export interface StateDetail {
	key: string;
	etag: string;
	size: number;
	uploaded: string;
}

const MAX_READ_ATTEMPTS = 3;

export interface SetStateOptions {
	telemetry?: TelemetryRecorder;
	contentLength?: string | number | null;
}

const DECRYPT_SPAN = 'tsm.state.decrypt';
const ENCRYPT_SPAN = 'tsm.state.encrypt';
// A ranged get of the header: 14 base bytes plus any one-byte key id length.
const HEADER_READ_LENGTH = 270;

function startsWithMagic(bytes: Uint8Array): boolean {
	if (bytes.byteLength < MAGIC.length) return false;
	for (let index = 0; index < MAGIC.length; index++) {
		if (bytes[index] !== MAGIC.charCodeAt(index)) return false;
	}
	return true;
}

function parseContentLength(value: string | number | null | undefined): number | undefined {
	if (typeof value === 'number') {
		return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
	}
	if (typeof value === 'string' && /^[0-9]+$/.test(value.trim())) {
		const parsed = Number(value.trim());
		return Number.isSafeInteger(parsed) ? parsed : undefined;
	}
	return undefined;
}

function chunkCountFor(plainLength: number): number {
	return plainLength === 0 ? 1 : Math.ceil(plainLength / CHUNK_SIZE);
}

function cryptoMetricAttributes(
	op: 'encrypt' | 'decrypt',
	outcome: string,
	keyId: string,
	path?: 'native' | 'decrypt',
): TelemetryAttributes {
	const attributes: TelemetryAttributes = { op, outcome, key_id: keyId };
	if (path) attributes.path = path;
	return attributes;
}

function recordCryptoOp(
	telemetry: TelemetryRecorder | undefined,
	op: 'encrypt' | 'decrypt',
	outcome: string,
	keyId: string,
	startedMs: number,
	path?: 'native' | 'decrypt',
): void {
	if (!telemetry) return;
	const attributes = cryptoMetricAttributes(op, outcome, keyId, path);
	telemetry.count('tsm.crypto.ops', 1, attributes);
	telemetry.duration('tsm.crypto.op_ms', Math.max(0, Date.now() - startedMs), attributes);
}

async function withSpan<T>(
	telemetry: TelemetryRecorder | undefined,
	name: string,
	attributes: TelemetryAttributes,
	fn: () => Promise<T>,
): Promise<T> {
	if (!telemetry) return fn();
	return telemetry.span(name, attributes, fn);
}

async function recordFailureSpan(
	telemetry: TelemetryRecorder | undefined,
	name: string,
	attributes: TelemetryAttributes,
	error: unknown,
): Promise<void> {
	if (!telemetry) return;
	try {
		await telemetry.span(name, attributes, () => Promise.reject(error));
	} catch {
		// The failure is already represented by the error response.
	}
}

function invalidKeyResponse(): Response {
	return new Response(JSON.stringify({ error: 'Invalid state encryption key configuration' }), {
		status: 500,
		headers: { 'Content-Type': 'application/json' },
	});
}

function decryptionFailedResponse(): Response {
	return new Response(JSON.stringify({ error: 'State decryption failed' }), {
		status: 500,
		headers: { 'Content-Type': 'application/json' },
	});
}

function missingKeyResponse(): Response {
	return new Response(JSON.stringify({ error: 'State is encrypted and no key is available' }), {
		status: 500,
		headers: { 'Content-Type': 'application/json' },
	});
}

// Name the exact R2 version whose bytes were served. A client can then record
// the bytes under the right etag even if a write lands during the transfer.
function stateEtagHeader(etag: string | undefined): Record<string, string> {
	return etag ? { 'X-State-Etag': etag } : {};
}

const CHANGED = Symbol('changed');

// The body read must return the same object version as the header read: a
// write in between would otherwise pair one version's header decision with
// another version's bytes (for example ciphertext served as legacy plaintext).
async function getSameVersion(
	bucket: R2Bucket,
	key: string,
	etag: string,
): Promise<R2ObjectBody | null | typeof CHANGED> {
	const object = await bucket.get(key, { onlyIf: { etagMatches: etag } });
	if (!object) return null;
	if (!('body' in object)) return CHANGED;
	return object as R2ObjectBody;
}

async function retryChangedRead(
	projectName: string,
	statePath: string,
	env: Env,
	options: GetStateOptions,
	stateName: string,
): Promise<Response> {
	const attempt = (options.attempt ?? 0) + 1;
	if (attempt < MAX_READ_ATTEMPTS) {
		return getState(projectName, statePath, env, { ...options, attempt });
	}
	logger.error(`State ${stateName} kept changing during the read`);
	return new Response(JSON.stringify({ error: 'State changed during read, retry' }), {
		status: 503,
		headers: { 'Content-Type': 'application/json', 'Retry-After': '1' },
	});
}

function stateNotFoundResponse(): Response {
	return new Response(JSON.stringify({ error: 'State not found' }), {
		status: 404,
		headers: { 'Content-Type': 'application/json' },
	});
}

// Some tests and embedders pass a minimal object with only a body stream instead
// of a full R2ObjectBody. Buffer that single object and handle it here so the
// streaming contract above does not depend on the range get being supported.
async function getStateFromBufferedObject(
	object: { body: ReadableStream | null; etag?: string },
	keyring: StateKeyring,
	telemetry: TelemetryRecorder | undefined,
	stateName: string,
): Promise<Response> {
	const startedMs = Date.now();
	const bytes = new Uint8Array(await new Response(object.body as BodyInit | null).arrayBuffer());

	if (!startsWithMagic(bytes)) {
		const attributes: TelemetryAttributes = {
			key_id: 'none',
			outcome: 'legacy',
			bytes: bytes.byteLength,
			chunks: 0,
			path: 'native',
		};
		await withSpan(telemetry, DECRYPT_SPAN, attributes, async () => undefined);
		recordCryptoOp(telemetry, 'decrypt', 'legacy', 'none', startedMs, 'native');
		telemetry?.count('tsm.crypto.legacy_reads', 1);
		return new Response(bytes, {
			headers: {
				'Content-Type': 'application/json',
				'Content-Length': String(bytes.byteLength),
				...stateEtagHeader(object.etag),
			},
		});
	}

	const transform = decryptStream(keyring);
	const pump = new Response(bytes).body?.pipeTo(transform.writable).catch(() => undefined);
	const attributes: TelemetryAttributes = {
		key_id: keyring.keyId ?? 'none',
		outcome: 'ok',
		path: 'decrypt',
	};
	try {
		const plainBytes = new Uint8Array(await new Response(transform.readable).arrayBuffer());
		if (pump) await pump;
		attributes.bytes = plainBytes.byteLength;
		await withSpan(telemetry, DECRYPT_SPAN, attributes, async () => undefined);
		recordCryptoOp(telemetry, 'decrypt', 'ok', String(attributes.key_id), startedMs, 'decrypt');
		return new Response(plainBytes, {
			headers: {
				'Content-Type': 'application/json',
				'Content-Length': String(plainBytes.byteLength),
				...stateEtagHeader(object.etag),
			},
		});
	} catch (error) {
		if (pump) await pump;
		const cryptoError =
			error instanceof StateCryptoError ? error : new StateCryptoError('State decryption failed', 'auth_failed');
		attributes.key_id = cryptoError.keyId ?? keyring.keyId ?? 'none';
		attributes.outcome = cryptoError.outcome;
		recordCryptoOp(telemetry, 'decrypt', cryptoError.outcome, String(attributes.key_id), startedMs, 'decrypt');
		logger.error(`Error decrypting state for ${stateName}: ${cryptoError.outcome}`);
		if (cryptoError.outcome === 'no_key') return missingKeyResponse();
		return decryptionFailedResponse();
	}
}

function decryptStats(
	headerInfo: CryptoHeaderInfo | undefined,
	objectSize: number | undefined,
	keyring: StateKeyring,
	firstChunk: Uint8Array | undefined,
): { keyId: string; outcome: 'ok' | 'legacy'; bytes: number; chunks: number } {
	if (!headerInfo || headerInfo.legacy) {
		return {
			keyId: 'none',
			outcome: 'legacy',
			bytes: objectSize ?? firstChunk?.byteLength ?? 0,
			chunks: 0,
		};
	}
	const keyId = headerInfo.keyId ?? keyring.keyId ?? 'none';
	if (objectSize === undefined) {
		return { keyId, outcome: 'ok', bytes: firstChunk?.byteLength ?? 0, chunks: 1 };
	}
	const cipherLength = Math.max(0, objectSize - headerInfo.headerLength);
	const chunks = cipherLength === 0 ? 1 : Math.ceil(cipherLength / ENCRYPTED_CHUNK_SIZE);
	const bytes = Math.max(0, cipherLength - chunks * TAG_SIZE);
	return { keyId, outcome: 'ok', bytes, chunks };
}

function prependFirstChunk(
	firstChunk: Uint8Array | undefined,
	reader: ReadableStreamDefaultReader<Uint8Array>,
): ReadableStream<Uint8Array> {
	let pendingFirst = firstChunk && firstChunk.byteLength > 0 ? firstChunk : undefined;
	let closed = false;

	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			if (pendingFirst) {
				controller.enqueue(pendingFirst);
				pendingFirst = undefined;
				return;
			}
			try {
				while (!closed) {
					const { done, value } = await reader.read();
					if (done) {
						closed = true;
						controller.close();
						return;
					}
					if (value && value.byteLength > 0) {
						controller.enqueue(value);
						return;
					}
				}
			} catch (error) {
				closed = true;
				controller.error(error);
			}
		},
		async cancel(reason) {
			closed = true;
			await reader.cancel(reason);
		},
	});
}

// Read one object through the normal read path. Returns null when the object
// does not exist, so the caller can try the ".N" history alias.
async function readStateObject(
	bucket: R2Bucket,
	objectKey: string,
	keyring: StateKeyring,
	telemetry: TelemetryRecorder | undefined,
	onChanged: () => Promise<Response>,
): Promise<Response | null> {
	// Read the header first. A ranged get is cheap, and the first four bytes
	// decide whether the object is legacy plaintext or TSM1 ciphertext.
	let headerObject: R2ObjectBody | null;
	try {
		headerObject = await bucket.get(objectKey, {
			range: { offset: 0, length: HEADER_READ_LENGTH },
		});
	} catch {
		// A range request is not supported everywhere (for example on an empty
		// object in some local runtimes). Fall back to one normal get.
		const object = await bucket.get(objectKey);
		if (!object) return null;
		return await getStateFromBufferedObject(object, keyring, telemetry, objectKey);
	}

	if (!headerObject) return null;

	if (typeof (headerObject as { arrayBuffer?: unknown }).arrayBuffer !== 'function') {
		return await getStateFromBufferedObject(headerObject, keyring, telemetry, objectKey);
	}

	const headerBytes = new Uint8Array(await headerObject.arrayBuffer());

	if (!startsWithMagic(headerBytes)) {
		// Legacy plaintext: hand the R2 body to the response untouched, so no
		// JavaScript runs per chunk on large objects.
		const startedMs = Date.now();
		const object = await getSameVersion(bucket, objectKey, headerObject.etag);
		if (object === CHANGED) return onChanged();
		if (!object) return null;
		const attributes: TelemetryAttributes = {
			key_id: 'none',
			outcome: 'legacy',
			bytes: object.size,
			chunks: 0,
			path: 'native',
		};
		await withSpan(telemetry, DECRYPT_SPAN, attributes, async () => undefined);
		recordCryptoOp(telemetry, 'decrypt', 'legacy', 'none', startedMs, 'native');
		telemetry?.count('tsm.crypto.legacy_reads', 1);
		return new Response(object.body, {
			headers: {
				'Content-Type': 'application/json',
				'Content-Length': String(object.size),
				'X-State-Etag': object.etag,
			},
		});
	}

	const keyIdLength = headerBytes.byteLength >= 6 ? headerBytes[5] : 0;
	const object = await getSameVersion(bucket, objectKey, headerObject.etag);
	if (object === CHANGED) return onChanged();
	if (!object) return null;

	const startedMs = Date.now();
	const plainLength = plaintextLength(object.size, keyIdLength);
	if (plainLength === null) {
		const cryptoError = new StateCryptoError('State decryption failed', 'auth_failed');
		const keyId = keyring.keyId ?? 'none';
		recordCryptoOp(telemetry, 'decrypt', 'auth_failed', keyId, startedMs, 'decrypt');
		await recordFailureSpan(
			telemetry,
			DECRYPT_SPAN,
			{ key_id: keyId, outcome: 'auth_failed', path: 'decrypt' },
			cryptoError,
		);
		logger.error(`Error decrypting state for ${objectKey}: auth_failed`);
		return decryptionFailedResponse();
	}

	// Decrypt and authenticate the first chunk before returning a 200. A bad
	// key, a bad header or a tampered first chunk therefore becomes a proper
	// JSON 500 instead of a broken successful response.
	const attributes: TelemetryAttributes = {
		key_id: keyring.keyId ?? 'none',
		outcome: 'ok',
		path: 'decrypt',
	};
	let headerInfo: CryptoHeaderInfo | undefined;
	const transform = decryptStream(keyring, {
		onHeader(info) {
			headerInfo = info;
		},
	});
	// Keep the source-to-transform pump handled: a transform error must not
	// leave an unhandled rejection while the reader reports the same error.
	void (object.body as ReadableStream<Uint8Array>).pipeTo(transform.writable).catch(() => undefined);
	const reader = transform.readable.getReader();

	let primed: ReadableStreamReadResult<Uint8Array>;
	try {
		primed = await withSpan(telemetry, DECRYPT_SPAN, attributes, () => reader.read());
	} catch (error) {
		await reader.cancel(error).catch(() => undefined);
		const cryptoError =
			error instanceof StateCryptoError ? error : new StateCryptoError('State decryption failed', 'auth_failed');
		attributes.key_id = cryptoError.keyId ?? keyring.keyId ?? 'none';
		attributes.outcome = cryptoError.outcome;
		recordCryptoOp(telemetry, 'decrypt', cryptoError.outcome, String(attributes.key_id), startedMs, 'decrypt');
		logger.error(`Error decrypting state for ${objectKey}: ${cryptoError.outcome}`);
		if (cryptoError.outcome === 'no_key') return missingKeyResponse();
		return decryptionFailedResponse();
	}

	const stats = decryptStats(headerInfo, object.size, keyring, primed.value);
	attributes.key_id = stats.keyId;
	attributes.outcome = stats.outcome;
	attributes.bytes = stats.bytes;
	attributes.chunks = stats.chunks;
	recordCryptoOp(telemetry, 'decrypt', stats.outcome, stats.keyId, startedMs, 'decrypt');
	if (stats.outcome === 'legacy') {
		telemetry?.count('tsm.crypto.legacy_reads', 1);
	}

	// A FixedLengthStream makes the announced length part of the stream
	// contract: workerd errors the body if fewer bytes arrive, and a failure
	// in a later chunk can therefore no longer look like a valid 200 body.
	const fixedLength = new FixedLengthStream(plainLength);
	const plainBody = primed.done ? null : prependFirstChunk(primed.value, reader);
	if (plainBody) {
		void plainBody.pipeTo(fixedLength.writable).catch(() => undefined);
	} else {
		void fixedLength.writable.close().catch(() => undefined);
	}
	return new Response(fixedLength.readable, {
		headers: {
			'Content-Type': 'application/json',
			'Content-Length': String(plainLength),
			'X-State-Etag': object.etag,
		},
	});
}

// Function to retrieve a Terraform state file
export async function getState(
	projectName: string,
	statePath: string,
	env: Env,
	options: GetStateOptions = {},
): Promise<Response> {
	const fullStateName = `${projectName}/${statePath}`;
	const sanitizedStateName = sanitizePath(fullStateName);
	const telemetry = options.telemetry;
	logger.debug(`Debug: Getting state for ${sanitizedStateName}`);

	let keyring: StateKeyring;
	try {
		keyring = await loadKeyring(env);
	} catch (error) {
		const outcome = error instanceof StateCryptoError ? error.outcome : 'bad_key';
		const keyId = error instanceof StateCryptoError ? error.keyId ?? 'none' : 'none';
		const startedMs = Date.now();
		const reason = error instanceof Error ? error.message : 'invalid key configuration';
		logger.error(`State decryption key configuration error (${reason}) for ${sanitizedStateName}`);
		recordCryptoOp(telemetry, 'decrypt', outcome, keyId, startedMs);
		await recordFailureSpan(telemetry, DECRYPT_SPAN, { key_id: keyId, outcome }, error);
		return invalidKeyResponse();
	}

	const changed = () => retryChangedRead(projectName, statePath, env, options, fullStateName);

	try {
		const direct = await readStateObject(env.BUCKET, sanitizedStateName, keyring, telemetry, changed);
		if (direct) return direct;

		logger.debug(`Debug: State not found for ${fullStateName}`);
		return stateNotFoundResponse();
	} catch (error) {
		logger.error(`Error getting state for ${fullStateName}:`, error);
		return new Response(JSON.stringify({ error: 'Error getting state' }), {
			status: 500,
			headers: { 'Content-Type': 'application/json' },
		});
	}
}

// Function to list Terraform state files. A project narrows the R2 listing to
// its prefix on every page, so a prefix-sharing neighbour is never included.
// With detail the response is built from the list result alone (no per-object
// get or head), so it stays inside the Workers Free CPU budget.
export async function listStates(
	c: AuthContext,
	project?: string,
	detail = false,
): Promise<string[] | StateDetail[]> {
	logger.debug(`Debug: Listing states`);
	try {
		if (!c.env.BUCKET) {
			logger.error('Debug: BUCKET is undefined');
			throw new Error('Internal server error: BUCKET is undefined');
		}
		const states: string[] = [];
		const details: StateDetail[] = [];
		let cursor: string | undefined;
		do {
			let options: R2ListOptions | undefined;
			if (project !== undefined) options = { prefix: `${project}/` };
			if (cursor) options = { ...(options ?? {}), cursor };
			const objects = await c.env.BUCKET.list(options);
			for (const object of objects.objects) {
				if (detail) {
					details.push({
						key: object.key,
						etag: object.etag,
						size: object.size,
						uploaded: object.uploaded.toISOString(),
					});
				} else {
					states.push(object.key);
				}
			}
			cursor = objects.truncated ? objects.cursor : undefined;
		} while (cursor);

		logger.debug(`Debug: Successfully listed objects from R2 bucket`);
		logger.debug(`Debug: Found ${detail ? details.length : states.length} states`);
		return detail ? details : states;
	} catch (error) {
		logger.error(`Error listing states:`, error);
		throw error;
	}
}

// Function to set a Terraform state file. Accepts a string or a ReadableStream
// so large uploads can be streamed straight to R2 without buffering the whole
// body into the isolate (which would risk exhausting memory -> 503).
export async function setState(
	projectName: string,
	statePath: string,
	state: string | ReadableStream | null,
	env: Env,
	options: SetStateOptions = {},
): Promise<Response> {
	const fullStateName = `${projectName}/${statePath}`;
	const sanitizedStateName = sanitizePath(fullStateName);
	const telemetry = options.telemetry;
	logger.debug(`Debug: Setting state for ${sanitizedStateName}`);

	let keyring: StateKeyring;
	try {
		keyring = await loadKeyring(env);
	} catch (error) {
		const outcome = error instanceof StateCryptoError ? error.outcome : 'bad_key';
		const keyId = error instanceof StateCryptoError ? error.keyId ?? 'none' : 'none';
		const startedMs = Date.now();
		const reason = error instanceof Error ? error.message : 'invalid key configuration';
		logger.error(`State encryption key configuration error (${reason}) for ${sanitizedStateName}`);
		recordCryptoOp(telemetry, 'encrypt', outcome, keyId, startedMs);
		await recordFailureSpan(telemetry, ENCRYPT_SPAN, { key_id: keyId, outcome }, error);
		return invalidKeyResponse();
	}

	try {
		const policy = await getRetention(env);
		const now = new Date();
		// Archive the version that is about to be overwritten exactly once. The
		// history is pruned by the retention policy after the new state is stored.
		const historyKeys = await archiveCurrentVersion(env.BUCKET, sanitizedStateName, telemetry);
		const source = state ?? '';

		if (!keyring.enabled) {
			logger.error(`Warning: STATE_KEY is not set, writing plain text state for ${sanitizedStateName}`);
			telemetry?.count('tsm.crypto.plaintext_writes', 1);
			await env.BUCKET.put(sanitizedStateName, source);
			await pruneHistory(env.BUCKET, historyKeys, policy, now, telemetry);
			logger.debug(`Debug: State updated successfully for ${sanitizedStateName}`);
			return new Response(JSON.stringify({ message: 'State updated successfully' }), {
				status: 200,
				headers: { 'Content-Type': 'application/json' },
			});
		}

		const startedMs = Date.now();
		const attributes: TelemetryAttributes = { key_id: keyring.keyId ?? 'none', outcome: 'ok' };
		let stats: CryptoStreamStats | undefined;
		const transform = encryptStream(keyring, {
			onFinish(value) {
				stats = value;
			},
		});
		const sourceStream =
			typeof source === 'string' ? (new Response(source).body as ReadableStream<Uint8Array>) : (source as ReadableStream<Uint8Array>);
		const pump = sourceStream.pipeTo(transform.writable);
		const cipherStream = transform.readable;
		const plainLength =
			typeof source === 'string' ? new TextEncoder().encode(source).byteLength : parseContentLength(options.contentLength);

		try {
			await withSpan(telemetry, ENCRYPT_SPAN, attributes, async () => {
				if (plainLength !== undefined) {
					const fixedLength = new FixedLengthStream(encryptedLength(plainLength, keyring.keyId as string));
					const piping = cipherStream.pipeTo(fixedLength.writable);
					await Promise.all([env.BUCKET.put(sanitizedStateName, fixedLength.readable), pump, piping]);
				} else {
					logger.error(`Warning: state upload has no Content-Length, buffering encrypted state for ${sanitizedStateName}`);
					telemetry?.count('tsm.crypto.buffered_writes', 1);
					const [buffered] = await Promise.all([new Response(cipherStream).arrayBuffer(), pump]);
					await env.BUCKET.put(sanitizedStateName, buffered);
				}
			});
		} catch (error) {
			if (error instanceof StateCryptoError) {
				attributes.key_id = error.keyId ?? keyring.keyId ?? 'none';
				attributes.outcome = error.outcome;
				recordCryptoOp(telemetry, 'encrypt', error.outcome, String(attributes.key_id), startedMs);
				logger.error(`Error encrypting state for ${sanitizedStateName}: ${error.outcome}`);
				return new Response(JSON.stringify({ error: 'Error setting state' }), {
					status: 500,
					headers: { 'Content-Type': 'application/json' },
				});
			}
			throw error;
		}

		const totalBytes = plainLength ?? stats?.bytes ?? 0;
		const totalChunks = plainLength !== undefined ? chunkCountFor(plainLength) : stats?.chunks ?? 0;
		attributes.bytes = totalBytes;
		attributes.chunks = totalChunks;
		attributes.outcome = 'ok';
		recordCryptoOp(telemetry, 'encrypt', 'ok', String(attributes.key_id), startedMs);
		await pruneHistory(env.BUCKET, historyKeys, policy, now, telemetry);

		logger.debug(`Debug: State updated successfully for ${sanitizedStateName}`);
		return new Response(JSON.stringify({ message: 'State updated successfully' }), {
			status: 200,
			headers: { 'Content-Type': 'application/json' },
		});
	} catch (error) {
		logger.error(`Error setting state for ${fullStateName}:`, error);
		return new Response(JSON.stringify({ error: 'Error setting state' }), {
			status: 500,
			headers: { 'Content-Type': 'application/json' },
		});
	}
}

// Function to delete a Terraform state file and its whole version history
export async function deleteState(projectName: string, statePath: string, env: Env): Promise<Response> {
	const fullStateName = `${projectName}/${statePath}`;
	const sanitizedStateName = sanitizePath(fullStateName);
	await deleteStateObjects(env.BUCKET, sanitizedStateName);
	return new Response(JSON.stringify({ message: 'State and all backups deleted successfully' }), {
		status: 200,
		headers: { 'Content-Type': 'application/json' },
	});
}
