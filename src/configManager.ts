import { Env } from './types';
import { logger } from './logger';
import { DEFAULT_RETENTION, RETENTION_RULES } from './retention';
import type { RetentionPolicy } from './retention';

function parseRule(value: string | undefined, fallback: number): number {
	if (value === undefined || !/^[0-9]+$/.test(value)) return fallback;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) ? parsed : fallback;
}

// Read the effective retention policy in one query. A missing or unparsable
// row falls back to the default for that rule; a database error falls back to
// the whole default policy.
export async function getRetention(env: Env): Promise<RetentionPolicy> {
	try {
		const placeholders = RETENTION_RULES.map(() => '?').join(', ');
		const result = await env.DB.prepare(`SELECT key, value FROM config WHERE key IN (${placeholders})`)
			.bind(...RETENTION_RULES)
			.all<{ key: string; value: string }>();

		const policy: RetentionPolicy = { ...DEFAULT_RETENTION };
		const rows = result?.results ?? [];
		for (const row of rows) {
			if ((RETENTION_RULES as readonly string[]).includes(row.key)) {
				const name = row.key as keyof RetentionPolicy;
				policy[name] = parseRule(row.value, DEFAULT_RETENTION[name]);
			}
		}
		return policy;
	} catch (error) {
		logger.error('Error fetching retention policy, using defaults:', error);
		return { ...DEFAULT_RETENTION };
	}
}

// Validate an update and return only the rules that were supplied. Unknown
// keys, arrays, empty objects and non-integer or negative values are rejected.
export function parseRetentionUpdate(body: unknown): Partial<RetentionPolicy> | null {
	if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
	const entries = Object.entries(body as Record<string, unknown>);
	if (entries.length === 0) return null;

	const update: Partial<RetentionPolicy> = {};
	for (const [key, value] of entries) {
		if (!(RETENTION_RULES as readonly string[]).includes(key)) return null;
		if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return null;
		update[key as keyof RetentionPolicy] = value;
	}
	return update;
}

// Upsert the given rules, leaving every other rule untouched.
export async function setRetention(update: Partial<RetentionPolicy>, env: Env): Promise<void> {
	const statements = Object.entries(update).map(([key, value]) =>
		env.DB.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)').bind(key, String(value)),
	);
	if (statements.length > 0) await env.DB.batch(statements);
}

// Default lock TTL in minutes when not configured. A lock older than this is
// considered abandoned and may be taken over. Chosen to exceed typical
// `terraform apply` durations while still auto-healing crashed runs.
const DEFAULT_LOCK_TTL_MINUTES = 30;

// Function to get the lock TTL in milliseconds (0 disables expiry).
export async function getLockTtlMs(env: Env): Promise<number> {
	try {
		const result = await env.DB.prepare('SELECT value FROM config WHERE key = ?')
			.bind('lockTtlMinutes')
			.first<{ value: string }>();
		const minutes = result ? parseInt(result.value, 10) : DEFAULT_LOCK_TTL_MINUTES;
		if (Number.isNaN(minutes) || minutes < 0) {
			return DEFAULT_LOCK_TTL_MINUTES * 60 * 1000;
		}
		return minutes * 60 * 1000;
	} catch (error) {
		logger.error('Error fetching lock TTL, using default:', error);
		return DEFAULT_LOCK_TTL_MINUTES * 60 * 1000;
	}
}
