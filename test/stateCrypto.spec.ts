import { describe, expect, it } from 'vitest';
import {
	CHUNK_SIZE,
	ENCRYPTED_CHUNK_SIZE,
	TAG_SIZE,
	decryptStream,
	encryptStream,
	encryptedLength,
	loadKeyring,
	plaintextLength,
} from '../src/stateCrypto';
import type { StateKeyring } from '../src/stateCrypto';
import type { Env } from '../src/types';

// Fixed test keys only. They are generated here and are never production keys.
function testKey(seed: number): string {
	const bytes = new Uint8Array(32);
	let value = (seed * 2654435761) >>> 0;
	for (let index = 0; index < bytes.length; index++) {
		value = (value * 1664525 + 1013904223) >>> 0;
		bytes[index] = value & 0xff;
	}
	return btoa(String.fromCharCode(...bytes));
}

const KEY_1 = testKey(1);
const KEY_2 = testKey(2);

function envWith(values: Record<string, string>): Env {
	return values as unknown as Env;
}

async function keyring(values: Record<string, string> = { STATE_KEY: KEY_1, STATE_KEY_ID: 'k1' }): Promise<StateKeyring> {
	return loadKeyring(envWith(values));
}

function patternBytes(length: number): Uint8Array {
	const bytes = new Uint8Array(length);
	let value = 0x12345678;
	for (let index = 0; index < length; index++) {
		value = (value * 1664525 + 1013904223) >>> 0;
		bytes[index] = value & 0xff;
	}
	return bytes;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
	if (left.byteLength !== right.byteLength) return false;
	for (let index = 0; index < left.byteLength; index++) {
		if (left[index] !== right[index]) return false;
	}
	return true;
}

function concat(parts: Uint8Array[]): Uint8Array {
	const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
	const output = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		output.set(part, offset);
		offset += part.byteLength;
	}
	return output;
}

async function transformThrough(
	transform: { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> },
	input: Uint8Array,
	pieces: number[],
): Promise<{ output: Uint8Array; error?: unknown }> {
	const writer = transform.writable.getWriter();
	const reader = transform.readable.getReader();
	const parts: Uint8Array[] = [];

	let readError: unknown;
	const readPromise = (async () => {
		while (true) {
			const { done, value } = await reader.read();
			if (done) return;
			if (value) parts.push(value);
		}
	})().catch((caught) => {
		readError = caught;
	});

	let error: unknown;
	try {
		let offset = 0;
		let pieceIndex = 0;
		while (offset < input.byteLength) {
			const size = pieces[pieceIndex % pieces.length] ?? 4096;
			pieceIndex += 1;
			const end = Math.min(offset + size, input.byteLength);
			await writer.write(input.subarray(offset, end));
			offset = end;
		}
		await writer.close();
	} catch (caught) {
		error = caught;
	}

	await readPromise;
	if (error === undefined) error = readError;

	return { output: concat(parts), error };
}

async function encrypt(ring: StateKeyring, plain: Uint8Array, pieces: number[]): Promise<Uint8Array> {
	const result = await transformThrough(encryptStream(ring), plain, pieces);
	if (result.error) throw result.error;
	return result.output;
}

async function decrypt(ring: StateKeyring, cipher: Uint8Array, pieces: number[] = [4096]) {
	return transformThrough(decryptStream(ring), cipher, pieces);
}

async function decryptOrThrow(ring: StateKeyring, cipher: Uint8Array, pieces: number[] = [4096]): Promise<Uint8Array> {
	const result = await decrypt(ring, cipher, pieces);
	if (result.error) throw result.error;
	return result.output;
}

function headerLength(cipher: Uint8Array): number {
	return 14 + cipher[5];
}

describe('stateCrypto object format v1', () => {
	it('C1: round trips all boundary sizes with writes that do not align with chunks', async () => {
		const ring = await keyring();
		const sizes = [0, 1, 65535, 65536, 65537, 3 * 65536, 1024 * 1024 + 17];
		for (const size of sizes) {
			const plain = patternBytes(size);
			const pieces = size > 3 * CHUNK_SIZE ? [7, 4096, 70000] : [1, 7, 4096, 70000];
			const cipher = await encrypt(ring, plain, pieces);
			expect(cipher.byteLength, `cipher length for ${size}`).toBe(encryptedLength(size));
			expect(new TextDecoder().decode(cipher.subarray(0, 4))).toBe('TSM1');
			const restored = await decryptOrThrow(ring, cipher, [1, 7, 4096, 70000]);
			expect(restored.byteLength, `restored length for ${size}`).toBe(size);
			expect(bytesEqual(restored, plain), `round trip for ${size}`).toBe(true);
		}
	});

	it('C2: encryptedLength matches the real output length, including longer key ids', async () => {
		const ring = await keyring({ STATE_KEY: KEY_1, STATE_KEY_ID: 'longer-key-id' });
		for (const size of [0, 1, 65535, 65536, 65537, 3 * 65536, 1024 * 1024 + 17]) {
			const plain = patternBytes(size);
			const cipher = await encrypt(ring, plain, [4096]);
			expect(cipher.byteLength).toBe(encryptedLength(size, 'longer-key-id'));
		}
	});

	it('C3: tampering in the header or any chunk fails without yielding the tampered chunk', async () => {
		const ring = await keyring();
		const plain = patternBytes(3 * CHUNK_SIZE);
		const cipher = await encrypt(ring, plain, [4096]);
		const header = headerLength(cipher);

		const cases: Array<[string, number, number]> = [
			['header nonce', header - 1, 0],
			['first chunk', header + 5, 0],
			['middle chunk', header + ENCRYPTED_CHUNK_SIZE + 5, CHUNK_SIZE],
			['last chunk', header + 2 * ENCRYPTED_CHUNK_SIZE + 5, 2 * CHUNK_SIZE],
		];

		for (const [name, offset, expectedOutputBytes] of cases) {
			const tampered = cipher.slice();
			tampered[offset] ^= 0x01;
			const result = await decrypt(ring, tampered);
			expect(result.error, `${name} must fail`).toBeDefined();
			expect(result.output.byteLength, `${name} must not yield the tampered chunk`).toBe(expectedOutputBytes);
		}
	});

	it('C4: truncation, mid-chunk cuts and reordered chunks fail', async () => {
		const ring = await keyring();
		const plain = patternBytes(3 * CHUNK_SIZE);
		const cipher = await encrypt(ring, plain, [70000]);
		const header = headerLength(cipher);

		const withoutLast = cipher.subarray(0, cipher.byteLength - ENCRYPTED_CHUNK_SIZE);
		expect((await decrypt(ring, withoutLast)).error).toBeDefined();

		const cutMidChunk = cipher.subarray(0, cipher.byteLength - 10);
		expect((await decrypt(ring, cutMidChunk)).error).toBeDefined();

		const chunk0 = cipher.subarray(header, header + ENCRYPTED_CHUNK_SIZE);
		const chunk1 = cipher.subarray(header + ENCRYPTED_CHUNK_SIZE, header + 2 * ENCRYPTED_CHUNK_SIZE);
		const reordered = concat([
			cipher.subarray(0, header),
			chunk1,
			chunk0,
			cipher.subarray(header + 2 * ENCRYPTED_CHUNK_SIZE),
		]);
		const reorderedResult = await decrypt(ring, reordered);
		expect(reorderedResult.error).toBeDefined();
		expect(reorderedResult.output.byteLength).toBe(0);
	});

	it('C5: wrong keys, old keys and unknown key ids behave as specified', async () => {
		const plain = patternBytes(70000);
		const cipher = await encrypt(await keyring(), plain, [4096]);

		const wrongKey = await keyring({ STATE_KEY: KEY_2, STATE_KEY_ID: 'k1' });
		expect((await decrypt(wrongKey, cipher)).error).toBeDefined();

		const oldCipher = await encrypt(await keyring({ STATE_KEY: KEY_2, STATE_KEY_ID: 'k0' }), plain, [4096]);
		const rotated = await keyring({ STATE_KEY: KEY_1, STATE_KEY_ID: 'k1', STATE_KEY_k0: KEY_2 });
		const restored = await decryptOrThrow(rotated, oldCipher);
		expect(bytesEqual(restored, plain)).toBe(true);

		const unknown = await keyring({ STATE_KEY: KEY_1, STATE_KEY_ID: 'k1' });
		const unknownResult = await decrypt(unknown, oldCipher);
		expect(unknownResult.error).toBeDefined();
		expect((unknownResult.error as { outcome?: string }).outcome).toBe('no_key');
	});

	it('C6: two encryptions of the same plaintext differ because the nonce prefix is fresh', async () => {
		const ring = await keyring();
		const plain = new TextEncoder().encode('{"same":"plaintext"}');
		const first = await encrypt(ring, plain, [1, 7]);
		const second = await encrypt(ring, plain, [1, 7]);
		expect(bytesEqual(first, second)).toBe(false);
		expect(await decryptOrThrow(ring, first)).toEqual(plain);
		expect(await decryptOrThrow(ring, second)).toEqual(plain);
	});

	it('C7: plaintext legacy objects pass through unchanged', async () => {
		const ring = await keyring();
		const plain = new TextEncoder().encode(' { "legacy": true }\n');
		const result = await decrypt(ring, plain, [1, 2]);
		expect(result.error).toBeUndefined();
		expect(result.output).toEqual(plain);
	});

	it('C8: encryptedLength counts the forced empty last chunk at size 0', () => {
		expect(encryptedLength(0)).toBe(14 + 2 + TAG_SIZE);
		expect(encryptedLength(CHUNK_SIZE)).toBe(14 + 2 + CHUNK_SIZE + TAG_SIZE);
		expect(encryptedLength(CHUNK_SIZE + 1)).toBe(14 + 2 + CHUNK_SIZE + 1 + 2 * TAG_SIZE);
	});

	it('C9: plaintextLength inverts encryptedLength across boundaries and key id lengths', () => {
		const sizes = [0, 1, CHUNK_SIZE - 1, CHUNK_SIZE, CHUNK_SIZE + 1, 10 * 1024 * 1024];
		for (const keyIdLength of [1, 2, 255]) {
			for (const size of sizes) {
				const objectSize = encryptedLength(size, keyIdLength);
				const restored = plaintextLength(objectSize, keyIdLength);
				expect(restored, `plaintext length for ${size} bytes and key id length ${keyIdLength}`).toBe(size);
				expect(encryptedLength(restored as number, keyIdLength)).toBe(objectSize);
			}
		}
	});

	it('C10: plaintextLength rejects object sizes that match no chunk layout', () => {
		for (const keyIdLength of [1, 2, 255]) {
			const header = 14 + keyIdLength;
			const invalidCipherLengths = [
				0,
				1,
				TAG_SIZE - 1,
				ENCRYPTED_CHUNK_SIZE + 1,
				ENCRYPTED_CHUNK_SIZE + TAG_SIZE,
				2 * ENCRYPTED_CHUNK_SIZE + 1,
			];
			for (const cipherLength of invalidCipherLengths) {
				expect(
					plaintextLength(header + cipherLength, keyIdLength),
					`cipher length ${cipherLength} with key id length ${keyIdLength}`,
				).toBeNull();
			}
			expect(plaintextLength(-1, keyIdLength)).toBeNull();
			expect(plaintextLength(1.5, keyIdLength)).toBeNull();
		}
		expect(plaintextLength(20, 0)).toBeNull();
		expect(plaintextLength(20, 256)).toBeNull();
	});
});
