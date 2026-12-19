import { logger } from './logger';
import { selectRetained } from './retention';
import type { RetentionPolicy } from './retention';
import type { TelemetryRecorder } from './telemetry';

// State history with immutable keys.
//
// R2 has no rename, so the old scheme shifted the current state into ".1" and
// every ".N" into ".N+1" on each write (many full copies plus deletes). A
// history key is written once and never touched again:
//
//   <key>.history/<YYYYMMDDTHHMMSSmmmZ>
//
// The stamp is the upload time of the archived version, so the lexicographic
// order of the keys is also their time order.

export const HISTORY_DIRECTORY = '.history/';

// Version keys written by the old rotation: <key>.1 ... <key>.999
const LEGACY_VERSION_KEY = /^(.+)\.([1-9][0-9]{0,2})$/;

// R2 accepts at most 1000 keys per delete call.
const DELETE_BATCH_SIZE = 1000;

// A bounded search for a free history stamp. A collision only happens when two
// versions share the same upload millisecond, so one or two steps are enough.
const MAX_STAMP_BUMP = 1000;

export interface LegacyVersionKey {
	base: string;
	version: number;
}

export interface HistoryMigrationResult {
	migrated: number;
	remaining: number;
	errors: string[];
	notBackedUp: string[];
}

export interface BackupReceipt {
	receivedAt: string;
	keys: string[];
}

// One row in the D1 config table: the keys stored by the newest successful
// `tsm-admin state download`.
export const BACKUP_RECEIPT_CONFIG_KEY = 'backupReceipt';

export interface BackupReceiptSummary {
	receivedAt: string;
	keys: number;
}

// The body must be exactly {"keys": [non-empty string, ...]}; an empty array
// is a valid receipt for an empty bucket.
export function parseBackupReceiptBody(body: unknown): string[] | null {
	if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
	const entries = Object.entries(body as Record<string, unknown>);
	if (entries.length !== 1 || entries[0][0] !== 'keys') return null;
	const keys = entries[0][1];
	if (!Array.isArray(keys)) return null;
	for (const key of keys) {
		if (typeof key !== 'string' || key.length === 0) return null;
	}
	return keys as string[];
}

export function summarizeBackupReceipt(receipt: BackupReceipt): BackupReceiptSummary {
	return { receivedAt: receipt.receivedAt, keys: receipt.keys.length };
}

export async function storeBackupReceipt(
	db: D1Database,
	keys: string[],
	now: Date = new Date(),
): Promise<BackupReceipt> {
	const receipt: BackupReceipt = { receivedAt: now.toISOString(), keys };
	await db
		.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)')
		.bind(BACKUP_RECEIPT_CONFIG_KEY, JSON.stringify(receipt))
		.run();
	return receipt;
}

function parseStoredReceipt(value: string): BackupReceipt | null {
	let stored: unknown;
	try {
		stored = JSON.parse(value);
	} catch {
		return null;
	}
	if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return null;
	const receipt = stored as { receivedAt?: unknown; keys?: unknown };
	if (typeof receipt.receivedAt !== 'string' || Number.isNaN(Date.parse(receipt.receivedAt))) return null;
	if (!Array.isArray(receipt.keys)) return null;
	if (!receipt.keys.every((key) => typeof key === 'string')) return null;
	return { receivedAt: receipt.receivedAt, keys: receipt.keys as string[] };
}

export async function getBackupReceipt(db: D1Database): Promise<BackupReceipt | null> {
	const row = await db
		.prepare('SELECT value FROM config WHERE key = ?')
		.bind(BACKUP_RECEIPT_CONFIG_KEY)
		.first<{ value: string }>();
	if (!row) return null;
	return parseStoredReceipt(row.value);
}

export function historyPrefix(key: string): string {
	return `${key}${HISTORY_DIRECTORY}`;
}

// UTC, compact, with milliseconds: 2026-12-05T11:22:33.123Z -> 20261205T112233123Z
export function historyStamp(date: Date): string {
	return date.toISOString().replace(/[-:]/g, '').replace('.', '');
}

// Parse a legacy rotation key. The base must not itself live under a history
// prefix, and only versions 1..999 count.
export function parseLegacyVersionKey(key: string): LegacyVersionKey | null {
	const match = LEGACY_VERSION_KEY.exec(key);
	if (!match) return null;
	const base = match[1];
	if (base.includes(HISTORY_DIRECTORY)) return null;
	return { base, version: Number(match[2]) };
}

// A path reserved for history objects (the routes reject writes and deletes).
// Pass the sanitised key: a raw path can spell the separator as a backslash.
// A key ending in ".history" is reserved too, it names a history directory.
export function isHistoryKey(key: string): boolean {
	return key.includes(HISTORY_DIRECTORY) || key.endsWith(HISTORY_DIRECTORY.slice(0, -1));
}

export function recordHistoryOp(
	telemetry: TelemetryRecorder | undefined,
	value: number,
	op: 'archive' | 'prune' | 'migrate',
	outcome: 'ok' | 'error' | 'not_backed_up',
): void {
	telemetry?.count('tsm.history.ops', value, { op, outcome });
}

// List every page. A prefix narrows the listing; without one the whole bucket
// is walked.
export async function listObjects(bucket: R2Bucket, prefix?: string): Promise<R2Object[]> {
	const objects: R2Object[] = [];
	let cursor: string | undefined;
	do {
		const options: R2ListOptions = {};
		if (prefix !== undefined) options.prefix = prefix;
		if (cursor !== undefined) options.cursor = cursor;
		const listed = await bucket.list(options);
		for (const object of listed.objects) objects.push(object);
		cursor = listed.truncated ? listed.cursor : undefined;
	} while (cursor);
	return objects;
}

export async function listAllKeys(bucket: R2Bucket, prefix?: string): Promise<string[]> {
	return (await listObjects(bucket, prefix)).map((object) => object.key);
}

// Copy the current object once into an immutable history key, before the new
// version overwrites it. Returns the keys that now make up the history (the
// listed keys plus the new one), or null when there is nothing to archive.
export async function archiveCurrentVersion(
	bucket: R2Bucket,
	key: string,
	telemetry: TelemetryRecorder | undefined,
): Promise<string[] | null> {
	const current = await bucket.get(key);
	if (!current) return null;

	let listed: R2Object[];
	try {
		listed = await listObjects(bucket, historyPrefix(key));
	} catch (error) {
		await current.body.cancel().catch(() => undefined);
		recordHistoryOp(telemetry, 1, 'archive', 'error');
		throw error;
	}
	const existing = listed.map((object) => object.key);

	// The same bytes are already in the history (for example a write that is
	// retried after the state put failed): do not archive them twice.
	if (current.etag && listed.some((object) => object.etag === current.etag)) {
		await current.body.cancel().catch(() => undefined);
		return existing;
	}

	const taken = new Set(existing);
	const uploadedAt = current.uploaded instanceof Date ? current.uploaded.getTime() : Date.now();
	let stampMs = uploadedAt;
	let historyKey = historyPrefix(key) + historyStamp(new Date(stampMs));
	let attempts = 0;
	while (taken.has(historyKey)) {
		stampMs += 1;
		historyKey = historyPrefix(key) + historyStamp(new Date(stampMs));
		attempts += 1;
		if (attempts > MAX_STAMP_BUMP) {
			recordHistoryOp(telemetry, 1, 'archive', 'error');
			throw new Error('Unable to find a free history key');
		}
	}

	try {
		// Byte-identical copy: an encrypted object stays encrypted and keeps its
		// etag, and metadata (content type, custom keys) is preserved.
		await bucket.put(historyKey, current.body, {
			httpMetadata: current.httpMetadata,
			customMetadata: current.customMetadata,
		});
	} catch (error) {
		recordHistoryOp(telemetry, 1, 'archive', 'error');
		throw error;
	}
	recordHistoryOp(telemetry, 1, 'archive', 'ok');
	return [...existing, historyKey];
}

// Delete every history key the retention policy does not select. Pruning
// happens after a successful write, so a failure here must not turn the write
// into an error: the next write prunes again.
export async function pruneHistory(
	bucket: R2Bucket,
	historyKeys: string[] | null,
	policy: RetentionPolicy,
	now: Date,
	telemetry: TelemetryRecorder | undefined,
): Promise<void> {
	if (!historyKeys) return;
	const retained = selectRetained(historyKeys, policy, now);
	const doomed = historyKeys.filter((key) => !retained.has(key));
	if (doomed.length === 0) return;
	try {
		for (let index = 0; index < doomed.length; index += DELETE_BATCH_SIZE) {
			await bucket.delete(doomed.slice(index, index + DELETE_BATCH_SIZE));
		}
		recordHistoryOp(telemetry, doomed.length, 'prune', 'ok');
	} catch (error) {
		recordHistoryOp(telemetry, doomed.length, 'prune', 'error');
		logger.error(`Error pruning history for ${historyKeys.length} state version(s)`);
	}
}

// Delete the current object, every history object and every legacy version key
// of one state. Neighbours that merely share the prefix (for example
// "<key>.bak.tfstate" or "<key>2") are left alone.
export async function deleteStateObjects(bucket: R2Bucket, key: string): Promise<void> {
	const doomed = new Set<string>([key]);
	const prefix = `${key}.`;
	const listed = await listAllKeys(bucket, prefix);
	for (const candidate of listed) {
		if (candidate.startsWith(historyPrefix(key))) {
			doomed.add(candidate);
		} else if (parseLegacyVersionKey(candidate)?.base === key) {
			doomed.add(candidate);
		}
	}
	const keys = [...doomed];
	for (let index = 0; index < keys.length; index += DELETE_BATCH_SIZE) {
		await bucket.delete(keys.slice(index, index + DELETE_BATCH_SIZE));
	}
}

// One-time migration of the legacy ".N" objects into immutable history keys.
// Only keys covered by the backup receipt are touched: the key must be in the
// receipt and its upload time must not be newer than the receipt. Every key is
// handled independently, so one failure does not stop the batch; a later call
// simply retries the keys that are still present.
export async function migrateHistory(
	bucket: R2Bucket,
	limit: number,
	receipt: BackupReceipt,
	telemetry?: TelemetryRecorder,
): Promise<HistoryMigrationResult> {
	const receiptKeys = new Set(receipt.keys);
	const receivedAtMs = Date.parse(receipt.receivedAt);
	const coveredEntries: Array<{ key: string; base: string; version: number; uploaded: Date; etag: string }> = [];
	const notBackedUp: string[] = [];

	// One listing provides both the keys and the upload times, so coverage is
	// decided without an extra request per key.
	for (const object of await listObjects(bucket)) {
		const parsed = parseLegacyVersionKey(object.key);
		if (!parsed) continue;
		const uploaded = object.uploaded instanceof Date ? object.uploaded : new Date(0);
		if (receiptKeys.has(object.key) && uploaded.getTime() <= receivedAtMs) {
			coveredEntries.push({ key: object.key, base: parsed.base, version: parsed.version, uploaded, etag: object.etag });
		} else {
			notBackedUp.push(object.key);
		}
	}
	if (notBackedUp.length > 0) {
		recordHistoryOp(telemetry, notBackedUp.length, 'migrate', 'not_backed_up');
	}

	// Cache each base's history listing within the request. The listed etag
	// lets a retried run recognize a copy it already made.
	const historyCache = new Map<string, Map<string, string>>();
	const errors: string[] = [];
	let migrated = 0;
	let gone = 0;

	for (const entry of coveredEntries.slice(0, limit)) {
		try {
			// Read exactly the version that was listed (and covered by the
			// receipt); if it changed in the meantime, leave it alone.
			const fetched = await bucket.get(entry.key, { onlyIf: { etagMatches: entry.etag } });
			if (!fetched) {
				gone += 1;
				continue;
			}
			if (!('body' in fetched)) throw new Error('Legacy object changed after it was listed');
			const object = fetched as R2ObjectBody;

			let known = historyCache.get(entry.base);
			if (!known) {
				known = new Map();
				const listed = await listObjects(bucket, historyPrefix(entry.base));
				for (const existing of listed) known.set(existing.key, existing.etag);
				historyCache.set(entry.base, known);
			}

			// ".1" was the newest legacy copy, so it gets the newest stamp.
			const targetMs = entry.uploaded.getTime() - entry.version * 1000;
			let target = '';
			for (let attempt = 0; attempt <= MAX_STAMP_BUMP; attempt++) {
				target = historyPrefix(entry.base) + historyStamp(new Date(targetMs + attempt));
				const existingEtag = known.get(target);
				if (existingEtag === undefined) {
					const written = await bucket.put(target, object.body, {
						httpMetadata: object.httpMetadata,
						customMetadata: object.customMetadata,
					});
					known.set(target, written?.etag ?? '');
					break;
				}
				// Same bytes: an earlier run copied it and died before the delete.
				if (existingEtag === object.etag) {
					await object.body.cancel().catch(() => undefined);
					break;
				}
				if (attempt === MAX_STAMP_BUMP) throw new Error('Unable to find a free history key');
			}

			await bucket.delete(entry.key);
			migrated += 1;
			recordHistoryOp(telemetry, 1, 'migrate', 'ok');
		} catch (error) {
			errors.push(entry.key);
			recordHistoryOp(telemetry, 1, 'migrate', 'error');
			logger.error('Error migrating one legacy state version object');
		}
	}

	return {
		migrated,
		remaining: Math.max(0, coveredEntries.length - migrated - gone),
		errors,
		notBackedUp,
	};
}
