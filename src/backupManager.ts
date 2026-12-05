import { Env } from './types';
import { createUsersBackup } from './userManager';
import { logger } from './logger';
import { decryptStream, loadKeyring, StateCryptoError } from './stateCrypto';
import type { StateKeyring } from './stateCrypto';
import { zipStream } from './zipStream';
import type { ZipEntry } from './zipStream';
import type { TelemetryRecorder } from './telemetry';

const encoder = new TextEncoder();

export interface StatesBackupOptions {
	project?: string;
	telemetry?: TelemetryRecorder;
}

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

// Walk the bucket one object at a time so a large backup never has to hold the
// whole archive in memory. Encrypted objects (current states and version
// copies) are decrypted first so the ZIP always contains the JSON Terraform
// wrote. Legacy objects pass through unchanged. Objects that cannot be
// decrypted are left out and listed in BACKUP_ERRORS.txt without any of their
// content.
async function* stateEntries(env: Env, keyring: StateKeyring, project?: string): AsyncGenerator<ZipEntry> {
	const errors: string[] = [];

	let cursor: string | undefined;
	do {
		// A project backup must restrict every page to the project prefix,
		// otherwise a later page would leak keys from other projects.
		let options: R2ListOptions | undefined;
		if (project !== undefined) options = { prefix: `${project}/` };
		if (cursor) options = { ...(options ?? {}), cursor };
		const objects = await env.BUCKET.list(options);

		for (const object of objects.objects) {
			const state = await env.BUCKET.get(object.key);
			if (!state) continue;
			try {
				yield {
					name: object.key,
					data: await decryptBody(keyring, state.body),
					modified: object.uploaded,
				};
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
		yield { name: 'BACKUP_ERRORS.txt', data: encoder.encode(`${errors.join('\n')}\n`) };
	}
}

// Function to create a zip file containing all usable Terraform state files.
// Passing a project limits the archive to that project's keys; without one the
// whole bucket is backed up.
export async function createStatesBackup(env: Env, options: StatesBackupOptions = {}): Promise<Response> {
	const project = options.project;
	// The scope is the only project-derived telemetry attribute. The project
	// name itself must never leave the worker in exported telemetry.
	options.telemetry?.count('tsm.backup.requests', 1, {
		kind: 'states',
		scope: project === undefined ? 'all' : 'project',
	});
	try {
		// Load the keyring before the response starts so a bad key configuration
		// still becomes a JSON 500 instead of a broken ZIP stream.
		const keyring = await loadKeyring(env);
		const filename = project === undefined
			? 'terraform_states_backup.zip'
			: `terraform_states_backup_${project.replace(/[^A-Za-z0-9._-]/g, '_')}.zip`;

		return new Response(zipStream(stateEntries(env, keyring, project)), {
			status: 200,
			headers: {
				'Content-Type': 'application/zip',
				'Content-Disposition': `attachment; filename="${filename}"`,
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
	const entries: ZipEntry[] = [
		{ name: 'users_backup.json', data: encoder.encode(JSON.stringify(usersBackup)) },
	];

	return new Response(zipStream(entries), {
		status: 200,
		headers: {
			'Content-Type': 'application/zip',
			'Content-Disposition': 'attachment; filename="users_backup.zip"',
		},
	});
}
