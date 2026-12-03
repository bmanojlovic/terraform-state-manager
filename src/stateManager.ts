import { Env, AuthContext } from './types';
import { getConfig } from './configManager';
import { sanitizePath } from './utils';
import { logger } from './logger';
import type { TelemetryAttributes, TelemetryRecorder } from './telemetry';
import {
	CHUNK_SIZE,
	ENCRYPTED_CHUNK_SIZE,
	TAG_SIZE,
	StateCryptoError,
	decryptStream,
	encryptStream,
	encryptedLength,
	loadKeyring,
} from './stateCrypto';
import type { CryptoHeaderInfo, CryptoStreamStats, StateKeyring } from './stateCrypto';

export interface GetStateOptions {
	telemetry?: TelemetryRecorder;
}

export interface SetStateOptions {
	telemetry?: TelemetryRecorder;
	contentLength?: string | number | null;
}

const DECRYPT_SPAN = 'tsm.state.decrypt';
const ENCRYPT_SPAN = 'tsm.state.encrypt';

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
): TelemetryAttributes {
	return { op, outcome, key_id: keyId };
}

function recordCryptoOp(
	telemetry: TelemetryRecorder | undefined,
	op: 'encrypt' | 'decrypt',
	outcome: string,
	keyId: string,
	startedMs: number,
): void {
	if (!telemetry) return;
	const attributes = cryptoMetricAttributes(op, outcome, keyId);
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

	try {
		const object = await env.BUCKET.get(sanitizedStateName);

		if (!object) {
			logger.debug(`Debug: State not found for ${fullStateName}`);
			return new Response(JSON.stringify({ error: 'State not found' }), {
				status: 404,
				headers: { 'Content-Type': 'application/json' },
			});
		}

		// Decrypt and authenticate the first chunk before returning a 200. A bad
		// key, a bad header or a tampered first chunk therefore becomes a proper
		// JSON 500 instead of a broken successful response.
		const startedMs = Date.now();
		const attributes: TelemetryAttributes = { key_id: keyring.keyId ?? 'none', outcome: 'ok' };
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
				error instanceof StateCryptoError
					? error
					: new StateCryptoError('State decryption failed', 'auth_failed');
			attributes.key_id = cryptoError.keyId ?? keyring.keyId ?? 'none';
			attributes.outcome = cryptoError.outcome;
			recordCryptoOp(telemetry, 'decrypt', cryptoError.outcome, String(attributes.key_id), startedMs);
			logger.error(`Error decrypting state for ${sanitizedStateName}: ${cryptoError.outcome}`);
			if (cryptoError.outcome === 'no_key') return missingKeyResponse();
			return decryptionFailedResponse();
		}

		const objectSize = typeof (object as { size?: unknown }).size === 'number' ? (object as { size: number }).size : undefined;
		const stats = decryptStats(headerInfo, objectSize, keyring, primed.value);
		attributes.key_id = stats.keyId;
		attributes.outcome = stats.outcome;
		attributes.bytes = stats.bytes;
		attributes.chunks = stats.chunks;
		recordCryptoOp(telemetry, 'decrypt', stats.outcome, stats.keyId, startedMs);
		if (stats.outcome === 'legacy') {
			telemetry?.count('tsm.crypto.legacy_reads', 1);
		}

		// A failure in a later chunk can only abort this stream: the 200 has
		// already been sent, so the client sees a truncated, invalid body and
		// never unauthenticated plaintext bytes.
		const body = primed.done ? null : prependFirstChunk(primed.value, reader);
		return new Response(body, {
			headers: { 'Content-Type': 'application/json' },
		});
	} catch (error) {
		logger.error(`Error getting state for ${fullStateName}:`, error);
		return new Response(JSON.stringify({ error: 'Error getting state' }), {
			status: 500,
			headers: { 'Content-Type': 'application/json' },
		});
	}
}

// Function to list Terraform state files
export async function listStates(c: AuthContext): Promise<string[]> {
	logger.debug(`Debug: Listing states`);
	try {
		if (!c.env.BUCKET) {
			logger.error('Debug: BUCKET is undefined');
			throw new Error('Internal server error: BUCKET is undefined');
		}
		const states: string[] = [];
		let cursor: string | undefined;
		do {
			const objects = await c.env.BUCKET.list(cursor ? { cursor } : undefined);
			for (const object of objects.objects) states.push(object.key);
			cursor = objects.truncated ? objects.cursor : undefined;
		} while (cursor);

		logger.debug(`Debug: Successfully listed objects from R2 bucket`);
		logger.debug(`Debug: Found ${states.length} states`);
		return states;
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
		await rotateBackups(sanitizedStateName, env);
		const source = state ?? '';

		if (!keyring.enabled) {
			logger.error(`Warning: STATE_KEY is not set, writing plain text state for ${sanitizedStateName}`);
			telemetry?.count('tsm.crypto.plaintext_writes', 1);
			await env.BUCKET.put(sanitizedStateName, source);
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

// Function to delete a Terraform state file and its backups
export async function deleteState(projectName: string, statePath: string, env: Env): Promise<Response> {
	const fullStateName = `${projectName}/${statePath}`;
	const sanitizedStateName = sanitizePath(fullStateName);
	await env.BUCKET.delete(sanitizedStateName);
	// Delete all backups
	const config = await getConfig(env);
	for (let i = 1; i <= config.maxBackups; i++) {
		await env.BUCKET.delete(`${sanitizedStateName}.${i}`);
	}
	return new Response(JSON.stringify({ message: 'State and all backups deleted successfully' }), {
		status: 200,
		headers: { 'Content-Type': 'application/json' },
	});
}

// Function to rotate backups of a Terraform state file
async function rotateBackups(fullStateName: string, env: Env): Promise<void> {
	const sanitizedStateName = sanitizePath(fullStateName);
	const config = await getConfig(env);

	// Delete the oldest backup if it exists
	await env.BUCKET.delete(`${sanitizedStateName}.${config.maxBackups}`);

	// Rotate existing backups
	for (let i = config.maxBackups - 1; i > 0; i--) {
		const oldKey = `${sanitizedStateName}.${i}`;
		const newKey = `${sanitizedStateName}.${i + 1}`;
		const object = await env.BUCKET.get(oldKey);
		if (object) {
			await env.BUCKET.put(newKey, object.body);
			await env.BUCKET.delete(oldKey);
		}
	}

	// Move the current state to .1
	const currentState = await env.BUCKET.get(sanitizedStateName);
	if (currentState) {
		await env.BUCKET.put(`${sanitizedStateName}.1`, currentState.body);
	}
}
