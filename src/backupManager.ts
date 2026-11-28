import { Env } from './types';
import JSZip from 'jszip';
import { createUsersBackup } from './userManager';
import { logger } from './logger';
import { decryptStream, loadKeyring, StateCryptoError } from './stateCrypto';
import type { StateKeyring } from './stateCrypto';

function concatChunks(parts: Uint8Array[]): Uint8Array {
	const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
	const output = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		output.set(part, offset);
		offset += part.byteLength;
	}
	return output;
}

// Decrypt one object without leaving an unhandled rejection behind when a
// chunk fails authentication. The backup endpoint already buffers each state,
// so collecting the plaintext here does not change its memory profile.
async function decryptBody(keyring: StateKeyring, body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	const transform = decryptStream(keyring);
	const source = body.getReader();
	const writer = transform.writable.getWriter();
	const reader = transform.readable.getReader();

	let writeError: unknown;
	const writing = (async () => {
		try {
			while (true) {
				const { done, value } = await source.read();
				if (done) break;
				if (value) await writer.write(value);
			}
			await writer.close();
		} catch (error) {
			writeError = error;
			try {
				await writer.abort(error);
			} catch {
				// The reader reports the same failure.
			}
		}
	})();

	const parts: Uint8Array[] = [];
	let readError: unknown;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value) parts.push(value);
		}
	} catch (error) {
		readError = error;
	}
	await writing;

	const error = readError ?? writeError;
	if (error) throw error;
	return concatChunks(parts);
}

// Function to create a zip file containing all usable Terraform state files.
// Encrypted objects (current states and version copies) are decrypted first so
// the ZIP always contains the JSON Terraform wrote. Legacy objects pass through
// unchanged. Objects that cannot be decrypted are left out and listed in
// BACKUP_ERRORS.txt without any of their content.
export async function createStatesBackup(env: Env): Promise<Response> {
	const zip = new JSZip();
	const errors: string[] = [];

	try {
		const keyring = await loadKeyring(env);

		// List all objects in the bucket, page by page.
		let cursor: string | undefined;
		do {
			const objects = await env.BUCKET.list(cursor ? { cursor } : undefined);

			for (const object of objects.objects) {
				const state = await env.BUCKET.get(object.key);
				if (!state) continue;
				try {
					zip.file(object.key, await decryptBody(keyring, state.body));
				} catch (error) {
					const outcome = error instanceof StateCryptoError ? error.outcome : 'error';
					const keyId = error instanceof StateCryptoError ? error.keyId ?? 'unknown' : 'unknown';
					errors.push(`${object.key}\tkey_id=${keyId}\toutcome=${outcome}`);
					logger.error(`Skipping an undecryptable state in backup (key id ${keyId}, ${outcome})`);
				}
			}

			cursor = objects.truncated ? objects.cursor : undefined;
		} while (cursor);

		if (errors.length > 0) {
			zip.file('BACKUP_ERRORS.txt', `${errors.join('\n')}\n`);
		}

		// Generate the zip file
		const zipBuffer = await zip.generateAsync({ type: 'arraybuffer' });

		return new Response(zipBuffer, {
			status: 200,
			headers: {
				'Content-Type': 'application/zip',
				'Content-Disposition': 'attachment; filename="terraform_states_backup.zip"',
			},
		});
	} catch (error) {
		logger.error('Error creating states backup:', error);
		return new Response(JSON.stringify({ error: 'Error creating backup' }), {
			status: 500,
			headers: { 'Content-Type': 'application/json' },
		});
	}
}

// Function to create a backup of user information
export async function createUsersBackupZip(env: Env): Promise<Response> {
	const usersBackup = await createUsersBackup(env);
	const zip = new JSZip();
	zip.file('users_backup.json', JSON.stringify(usersBackup));

	const zipBuffer = await zip.generateAsync({ type: 'arraybuffer' });

	return new Response(zipBuffer, {
		status: 200,
		headers: {
			'Content-Type': 'application/zip',
			'Content-Disposition': 'attachment; filename="users_backup.zip"',
		},
	});
}
