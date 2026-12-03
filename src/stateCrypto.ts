import type { Env } from './types';

// Chunked AES-256-GCM object format v1.
//
// header  = "TSM1" | version 0x01 | keyIdLen | keyId | noncePrefix (8 bytes)
// chunk_i = AES-256-GCM(key, iv = noncePrefix || uint32_be(i),
//                       aad = header || uint32_be(i) || lastFlag, plaintext_i)
//           -> ciphertext_i || tag (16 bytes)
//
// A plaintext chunk is 65536 bytes. Only the last chunk may be shorter, and it
// carries lastFlag 0x01. An empty state is one empty last chunk.

export const MAGIC = 'TSM1';
export const VERSION = 1;
export const CHUNK_SIZE = 65536;
export const TAG_SIZE = 16;
export const ENCRYPTED_CHUNK_SIZE = CHUNK_SIZE + TAG_SIZE;
export const NONCE_PREFIX_SIZE = 8;
export const HEADER_BASE_LENGTH = 4 + 1 + 1 + NONCE_PREFIX_SIZE;
export const DEFAULT_KEY_ID = 'k1';
// Configured key ids stay short, but the object header stores the length in one
// byte, so a header can carry any key id length up to 255.
export const MAX_KEY_ID_LENGTH = 32;
export const MAX_HEADER_KEY_ID_LENGTH = 255;
export const MAX_CHUNKS = 0xffffffff;

const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const KEY_BYTE_LENGTH = 32;
const MAGIC_BYTES = new TextEncoder().encode(MAGIC);
const EMPTY = new Uint8Array(0);

export type CryptoOutcome = 'ok' | 'auth_failed' | 'no_key' | 'bad_key' | 'legacy';

export class StateCryptoError extends Error {
	readonly outcome: CryptoOutcome;
	readonly keyId?: string;

	constructor(message: string, outcome: CryptoOutcome, keyId?: string) {
		super(message);
		this.name = 'StateCryptoError';
		this.outcome = outcome;
		this.keyId = keyId;
	}
}

export interface StateKeyring {
	enabled: boolean;
	keyId: string | null;
	current: CryptoKey | null;
	keys: Map<string, CryptoKey>;
}

export interface CryptoStreamStats {
	bytes: number;
	chunks: number;
	outcome: CryptoOutcome;
	keyId?: string;
}

export interface CryptoHeaderInfo {
	legacy: boolean;
	keyId: string | null;
	headerLength: number;
}

export interface CryptoStreamObserver {
	onHeader?: (info: CryptoHeaderInfo) => void;
	onFinish?: (stats: CryptoStreamStats) => void;
	onError?: (error: StateCryptoError) => void;
}

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
	if (left.byteLength === 0) return right.slice();
	if (right.byteLength === 0) return left;
	const output = new Uint8Array(left.byteLength + right.byteLength);
	output.set(left, 0);
	output.set(right, left.byteLength);
	return output;
}

function writeUint32BE(target: Uint8Array, offset: number, value: number): void {
	target[offset] = (value >>> 24) & 0xff;
	target[offset + 1] = (value >>> 16) & 0xff;
	target[offset + 2] = (value >>> 8) & 0xff;
	target[offset + 3] = value & 0xff;
}

function hasMagic(bytes: Uint8Array): boolean {
	if (bytes.byteLength < MAGIC_BYTES.byteLength) return false;
	for (let index = 0; index < MAGIC_BYTES.byteLength; index++) {
		if (bytes[index] !== MAGIC_BYTES[index]) return false;
	}
	return true;
}

function buildHeader(keyId: string): Uint8Array {
	const keyIdBytes = new TextEncoder().encode(keyId);
	if (keyIdBytes.byteLength < 1 || keyIdBytes.byteLength > MAX_KEY_ID_LENGTH) {
		throw new StateCryptoError('Invalid state key id', 'bad_key');
	}
	const header = new Uint8Array(HEADER_BASE_LENGTH + keyIdBytes.byteLength);
	header.set(MAGIC_BYTES, 0);
	header[4] = VERSION;
	header[5] = keyIdBytes.byteLength;
	header.set(keyIdBytes, 6);
	header.set(crypto.getRandomValues(new Uint8Array(NONCE_PREFIX_SIZE)), 6 + keyIdBytes.byteLength);
	return header;
}

function noncePrefixOf(header: Uint8Array, keyIdLength: number): Uint8Array {
	const start = 6 + keyIdLength;
	return header.slice(start, start + NONCE_PREFIX_SIZE);
}

function chunkIv(noncePrefix: Uint8Array, index: number): Uint8Array {
	const iv = new Uint8Array(12);
	iv.set(noncePrefix, 0);
	writeUint32BE(iv, 8, index);
	return iv;
}

function chunkAad(header: Uint8Array, index: number, last: boolean): Uint8Array {
	const aad = new Uint8Array(header.byteLength + 5);
	aad.set(header, 0);
	writeUint32BE(aad, header.byteLength, index);
	aad[header.byteLength + 4] = last ? 0x01 : 0x00;
	return aad;
}

async function encryptChunk(
	key: CryptoKey,
	header: Uint8Array,
	noncePrefix: Uint8Array,
	index: number,
	plain: Uint8Array,
	last: boolean,
): Promise<Uint8Array> {
	const encrypted = await crypto.subtle.encrypt(
		{
			name: 'AES-GCM',
			iv: chunkIv(noncePrefix, index),
			additionalData: chunkAad(header, index, last),
			tagLength: TAG_SIZE * 8,
		},
		key,
		plain,
	);
	return new Uint8Array(encrypted);
}

async function decryptChunk(
	key: CryptoKey,
	header: Uint8Array,
	noncePrefix: Uint8Array,
	index: number,
	cipher: Uint8Array,
	last: boolean,
): Promise<Uint8Array> {
	try {
		const plain = await crypto.subtle.decrypt(
			{
				name: 'AES-GCM',
				iv: chunkIv(noncePrefix, index),
				additionalData: chunkAad(header, index, last),
				tagLength: TAG_SIZE * 8,
			},
			key,
			cipher,
		);
		return new Uint8Array(plain);
	} catch {
		throw new StateCryptoError('State chunk authentication failed', 'auth_failed');
	}
}

function decodeKeyMaterial(value: unknown): Uint8Array {
	if (typeof value !== 'string' || value.trim().length === 0) {
		throw new StateCryptoError('Invalid state key material', 'bad_key');
	}
	let binary: string;
	try {
		binary = atob(value.replace(/\s+/g, ''));
	} catch {
		throw new StateCryptoError('Invalid base64 state key material', 'bad_key');
	}
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) {
		bytes[index] = binary.charCodeAt(index);
	}
	if (bytes.byteLength !== KEY_BYTE_LENGTH) {
		throw new StateCryptoError('State key must be exactly 32 bytes', 'bad_key');
	}
	return bytes;
}

async function importKey(value: unknown): Promise<CryptoKey> {
	const bytes = decodeKeyMaterial(value);
	return crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

function envValue(env: Env, name: string): unknown {
	return (env as unknown as Record<string, unknown>)[name];
}

// Imports all configured state keys for one request. Key material is never
// logged, exported or attached to telemetry.
export async function loadKeyring(env: Env): Promise<StateKeyring> {
	const keys = new Map<string, CryptoKey>();

	for (const name of Object.keys(env as unknown as Record<string, unknown>)) {
		if (!name.startsWith('STATE_KEY_') || name === 'STATE_KEY_ID') continue;
		const keyId = name.slice('STATE_KEY_'.length);
		if (!KEY_ID_PATTERN.test(keyId)) {
			throw new StateCryptoError('Invalid old state key id', 'bad_key', keyId);
		}
		const imported = await importKey(envValue(env, name));
		keys.set(keyId, imported);
	}

	const rawCurrent = envValue(env, 'STATE_KEY');
	if (rawCurrent === undefined || rawCurrent === null || (typeof rawCurrent === 'string' && rawCurrent.trim() === '')) {
		return { enabled: false, keyId: null, current: null, keys };
	}

	const rawKeyId = envValue(env, 'STATE_KEY_ID');
	const keyId =
		rawKeyId === undefined || rawKeyId === null || String(rawKeyId).trim() === ''
			? DEFAULT_KEY_ID
			: String(rawKeyId).trim();
	if (!KEY_ID_PATTERN.test(keyId)) {
		throw new StateCryptoError('Invalid STATE_KEY_ID', 'bad_key');
	}

	const current = await importKey(rawCurrent);
	keys.set(keyId, current);
	return { enabled: true, keyId, current, keys };
}

export function encryptedLength(plainLength: number, keyId: string | number = DEFAULT_KEY_ID): number {
	if (!Number.isSafeInteger(plainLength) || plainLength < 0) {
		throw new RangeError('plainLength must be a non-negative safe integer');
	}
	const keyIdLength = typeof keyId === 'number' ? keyId : keyId.length;
	if (!Number.isSafeInteger(keyIdLength) || keyIdLength < 1 || keyIdLength > MAX_HEADER_KEY_ID_LENGTH) {
		throw new RangeError('keyId length is out of range');
	}
	const chunks = plainLength === 0 ? 1 : Math.ceil(plainLength / CHUNK_SIZE);
	if (chunks > MAX_CHUNKS) {
		throw new RangeError('state is too large to encrypt');
	}
	return HEADER_BASE_LENGTH + keyIdLength + plainLength + chunks * TAG_SIZE;
}

// Exact inverse of encryptedLength for a known header key id length. Returns
// null when the object size does not match any chunk layout, which lets the
// caller treat the object as corrupted instead of guessing a length.
export function plaintextLength(objectSize: number, keyIdLength: number): number | null {
	if (!Number.isSafeInteger(objectSize) || objectSize < 0) return null;
	if (!Number.isSafeInteger(keyIdLength) || keyIdLength < 1 || keyIdLength > MAX_HEADER_KEY_ID_LENGTH) {
		return null;
	}
	const cipherLength = objectSize - HEADER_BASE_LENGTH - keyIdLength;
	if (!Number.isSafeInteger(cipherLength) || cipherLength < TAG_SIZE) return null;
	const chunks = Math.ceil(cipherLength / ENCRYPTED_CHUNK_SIZE);
	if (chunks < 1 || chunks > MAX_CHUNKS) return null;
	const plainLength = cipherLength - chunks * TAG_SIZE;
	if (!Number.isSafeInteger(plainLength) || plainLength < 0) return null;
	const expectedChunks = plainLength === 0 ? 1 : Math.ceil(plainLength / CHUNK_SIZE);
	if (expectedChunks !== chunks) return null;
	return plainLength;
}

function finishOnce(observer: CryptoStreamObserver | undefined, stats: CryptoStreamStats): void {
	observer?.onFinish?.(stats);
}

export function encryptStream(
	keyring: StateKeyring,
	observer?: CryptoStreamObserver,
): TransformStream<Uint8Array, Uint8Array> {
	if (!keyring.enabled || !keyring.current || !keyring.keyId) {
		throw new StateCryptoError('State encryption is not enabled', 'bad_key');
	}
	const key = keyring.current;
	const keyId = keyring.keyId;
	const header = buildHeader(keyId);
	const noncePrefix = noncePrefixOf(header, keyId.length);

	let pending: Uint8Array<ArrayBufferLike> = EMPTY;
	let index = 0;
	let chunks = 0;
	let plainBytes = 0;
	let finished = false;

	const reportError = (error: unknown): StateCryptoError => {
		const cryptoError =
			error instanceof StateCryptoError
				? error
				: new StateCryptoError('State encryption failed', 'auth_failed', keyId);
		if (!finished) {
			finished = true;
			observer?.onError?.(cryptoError);
			finishOnce(observer, {
				bytes: plainBytes,
				chunks,
				outcome: cryptoError.outcome,
				keyId,
			});
		}
		return cryptoError;
	};

	return new TransformStream<Uint8Array, Uint8Array>({
		start(controller) {
			controller.enqueue(header);
		},
		async transform(chunk, controller) {
			try {
				if (finished) return;
				plainBytes += chunk.byteLength;
				pending = concatBytes(pending, chunk);
				while (pending.byteLength > CHUNK_SIZE) {
					if (index >= MAX_CHUNKS) {
						throw new StateCryptoError('State has too many chunks', 'auth_failed', keyId);
					}
					const plain = pending.subarray(0, CHUNK_SIZE);
					pending = pending.subarray(CHUNK_SIZE);
					controller.enqueue(await encryptChunk(key, header, noncePrefix, index, plain, false));
					index += 1;
					chunks += 1;
				}
			} catch (error) {
				controller.error(reportError(error));
			}
		},
		async flush(controller) {
			try {
				if (finished) return;
				if (index >= MAX_CHUNKS) {
					throw new StateCryptoError('State has too many chunks', 'auth_failed', keyId);
				}
				const plain = pending;
				pending = EMPTY;
				controller.enqueue(await encryptChunk(key, header, noncePrefix, index, plain, true));
				index += 1;
				chunks += 1;
				finished = true;
				finishOnce(observer, { bytes: plainBytes, chunks, outcome: 'ok', keyId });
			} catch (error) {
				controller.error(reportError(error));
			}
		},
	});
}

export function decryptStream(
	keyring: StateKeyring,
	observer?: CryptoStreamObserver,
): TransformStream<Uint8Array, Uint8Array> {
	let mode: 'detecting' | 'legacy' | 'encrypted' = 'detecting';
	let pending: Uint8Array<ArrayBufferLike> = EMPTY;
	let header: Uint8Array | null = null;
	let key: CryptoKey | null = null;
	let keyId: string | null = null;
	let noncePrefix: Uint8Array | null = null;
	let index = 0;
	let chunks = 0;
	let plainBytes = 0;
	let finished = false;
	let headerReported = false;

	const reportHeader = (info: CryptoHeaderInfo): void => {
		if (headerReported) return;
		headerReported = true;
		observer?.onHeader?.(info);
	};

	const reportError = (error: unknown): StateCryptoError => {
		let cryptoError: StateCryptoError;
		if (error instanceof StateCryptoError) {
			cryptoError =
				error.keyId === undefined && keyId !== null
					? new StateCryptoError(error.message, error.outcome, keyId)
					: error;
		} else {
			cryptoError = new StateCryptoError('State decryption failed', 'auth_failed', keyId ?? undefined);
		}
		if (!finished) {
			finished = true;
			observer?.onError?.(cryptoError);
			finishOnce(observer, {
				bytes: plainBytes,
				chunks,
				outcome: cryptoError.outcome,
				keyId: cryptoError.keyId ?? keyId ?? undefined,
			});
		}
		return cryptoError;
	};

	const process = async (controller: TransformStreamDefaultController<Uint8Array>, atEnd: boolean): Promise<void> => {
		if (finished) return;

		if (mode === 'detecting') {
			if (pending.byteLength < MAGIC_BYTES.byteLength) {
				if (!atEnd) return;
				if (pending.byteLength > 0) {
					plainBytes += pending.byteLength;
					controller.enqueue(pending);
					pending = EMPTY;
				}
				mode = 'legacy';
				reportHeader({ legacy: true, keyId: null, headerLength: 0 });
				return;
			}
			if (!hasMagic(pending)) {
				mode = 'legacy';
				reportHeader({ legacy: true, keyId: null, headerLength: 0 });
			} else {
				mode = 'encrypted';
			}
		}

		if (mode === 'legacy') {
			if (pending.byteLength > 0) {
				plainBytes += pending.byteLength;
				controller.enqueue(pending);
				pending = EMPTY;
			}
			return;
		}

		if (header === null) {
			if (pending.byteLength < 6) {
				if (atEnd) throw new StateCryptoError('Truncated state header', 'auth_failed');
				return;
			}
			if (pending[4] !== VERSION) {
				throw new StateCryptoError('Unsupported state format version', 'auth_failed');
			}
			const keyIdLength = pending[5];
			if (keyIdLength < 1 || keyIdLength > MAX_HEADER_KEY_ID_LENGTH) {
				throw new StateCryptoError('Invalid state key id length', 'auth_failed');
			}
			const headerLength = HEADER_BASE_LENGTH + keyIdLength;
			if (pending.byteLength < headerLength) {
				if (atEnd) throw new StateCryptoError('Truncated state header', 'auth_failed');
				return;
			}

			const parsedHeader = pending.slice(0, headerLength);
			pending = pending.slice(headerLength);
			const parsedKeyId = new TextDecoder().decode(parsedHeader.subarray(6, 6 + keyIdLength));
			const parsedKey = keyring.keys.get(parsedKeyId);
			if (!parsedKey) {
				throw new StateCryptoError('State is encrypted and no key is available', 'no_key', parsedKeyId);
			}
			header = parsedHeader;
			keyId = parsedKeyId;
			key = parsedKey;
			noncePrefix = noncePrefixOf(parsedHeader, keyIdLength);
			reportHeader({ legacy: false, keyId: parsedKeyId, headerLength });
		}

		while (pending.byteLength > ENCRYPTED_CHUNK_SIZE) {
			if (index >= MAX_CHUNKS) {
				throw new StateCryptoError('State has too many chunks', 'auth_failed', keyId ?? undefined);
			}
			const cipher = pending.subarray(0, ENCRYPTED_CHUNK_SIZE);
			pending = pending.subarray(ENCRYPTED_CHUNK_SIZE);
			const plain = await decryptChunk(key!, header!, noncePrefix!, index, cipher, false);
			plainBytes += plain.byteLength;
			chunks += 1;
			index += 1;
			controller.enqueue(plain);
		}

		if (atEnd) {
			if (pending.byteLength < TAG_SIZE) {
				throw new StateCryptoError('Truncated state chunk', 'auth_failed', keyId ?? undefined);
			}
			if (index >= MAX_CHUNKS) {
				throw new StateCryptoError('State has too many chunks', 'auth_failed', keyId ?? undefined);
			}
			const plain = await decryptChunk(key!, header!, noncePrefix!, index, pending, true);
			pending = EMPTY;
			plainBytes += plain.byteLength;
			chunks += 1;
			index += 1;
			controller.enqueue(plain);
		}
	};

	return new TransformStream<Uint8Array, Uint8Array>({
		async transform(chunk, controller) {
			try {
				if (finished) return;
				pending = concatBytes(pending, chunk);
				await process(controller, false);
			} catch (error) {
				controller.error(reportError(error));
			}
		},
		async flush(controller) {
			try {
				if (finished) return;
				await process(controller, true);
				if (finished) return;
				finished = true;
				if (mode === 'legacy') {
					finishOnce(observer, { bytes: plainBytes, chunks: 0, outcome: 'legacy', keyId: keyring.keyId ?? undefined });
				} else {
					finishOnce(observer, { bytes: plainBytes, chunks, outcome: 'ok', keyId: keyId ?? undefined });
				}
			} catch (error) {
				controller.error(reportError(error));
			}
		},
	});
}
