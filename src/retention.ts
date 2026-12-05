// Borg-style retention for state history.
//
// The policy is a set of independent rules, like `borg prune`: a version is
// kept when at least one rule selects it. Everything here is pure, so the
// selection can be tested without R2 or D1.

export interface RetentionPolicy {
	keepWithinDays: number;
	keepLast: number;
	keepDaily: number;
	keepWeekly: number;
	keepMonthly: number;
	keepYearly: number;
}

export const DEFAULT_RETENTION: RetentionPolicy = {
	keepWithinDays: 7,
	keepLast: 10,
	keepDaily: 30,
	keepWeekly: 12,
	keepMonthly: 24,
	keepYearly: 5,
};

export const RETENTION_RULES = [
	'keepWithinDays',
	'keepLast',
	'keepDaily',
	'keepWeekly',
	'keepMonthly',
	'keepYearly',
] as const;

type PeriodRule = (time: Date) => string;

const STAMP = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const HISTORY_DIRECTORY = '.history/';

interface Version {
	key: string;
	time: Date;
}

// The stamp is the part after the last ".history/" segment. A history key that
// does not end in a valid compact UTC stamp is not a version: it is kept.
export function parseHistoryStamp(key: string): Date | null {
	const index = key.lastIndexOf(HISTORY_DIRECTORY);
	if (index === -1) return null;
	const stamp = key.slice(index + HISTORY_DIRECTORY.length);
	const match = STAMP.exec(stamp);
	if (!match) return null;

	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const hour = Number(match[4]);
	const minute = Number(match[5]);
	const second = Number(match[6]);
	const millisecond = Number(match[7]);

	if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
		return null;
	}

	const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millisecond));
	// Reject values that roll over (for example 31 February).
	if (
		date.getUTCFullYear() !== year ||
		date.getUTCMonth() !== month - 1 ||
		date.getUTCDate() !== day ||
		date.getUTCHours() !== hour ||
		date.getUTCMinutes() !== minute ||
		date.getUTCSeconds() !== second ||
		date.getUTCMilliseconds() !== millisecond
	) {
		return null;
	}
	return date;
}

function pad(value: number): string {
	return String(value).padStart(2, '0');
}

function dailyPeriod(time: Date): string {
	return `${time.getUTCFullYear()}-${pad(time.getUTCMonth() + 1)}-${pad(time.getUTCDate())}`;
}

// ISO week (Monday based) in the ISO week-year, so 2026-12-31 and 2027-01-01
// both fall into 2026-W53.
function weeklyPeriod(time: Date): string {
	const thursday = new Date(Date.UTC(time.getUTCFullYear(), time.getUTCMonth(), time.getUTCDate()));
	const weekday = (thursday.getUTCDay() + 6) % 7;
	thursday.setUTCDate(thursday.getUTCDate() - weekday + 3);

	const firstThursday = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4));
	const firstWeekday = (firstThursday.getUTCDay() + 6) % 7;
	firstThursday.setUTCDate(firstThursday.getUTCDate() - firstWeekday + 3);

	const week = 1 + Math.round((thursday.getTime() - firstThursday.getTime()) / (7 * DAY_MS));
	return `${thursday.getUTCFullYear()}-W${pad(week)}`;
}

function monthlyPeriod(time: Date): string {
	return `${time.getUTCFullYear()}-${pad(time.getUTCMonth() + 1)}`;
}

function yearlyPeriod(time: Date): string {
	return String(time.getUTCFullYear());
}

// borg's prune_split: walk newest to oldest, keep the first version of every
// new period until N versions have been added by this rule. A version that an
// earlier rule already kept represents its period but does not use a slot. If
// the walk ends before N keeps, the oldest version is kept as well.
function pruneSplit(
	versions: Version[],
	periodOf: PeriodRule,
	count: number,
	retained: Set<string>,
): void {
	if (count <= 0 || versions.length === 0) return;

	let last: string | null = null;
	let kept = 0;
	for (const version of versions) {
		const period = periodOf(version.time);
		if (period === last) continue;
		last = period;
		if (retained.has(version.key)) continue;
		retained.add(version.key);
		kept += 1;
		if (kept >= count) return;
	}

	if (kept < count) {
		const oldest = versions[versions.length - 1];
		if (!retained.has(oldest.key)) retained.add(oldest.key);
	}
}

function ruleCount(value: number): number {
	return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

// Select the history keys to keep. Keys without a parseable stamp are always
// kept, and an all-zero policy keeps every key.
export function selectRetained(keys: string[], policy: RetentionPolicy, now: Date): Set<string> {
	const retained = new Set<string>();

	const counts: RetentionPolicy = {
		keepWithinDays: ruleCount(policy.keepWithinDays),
		keepLast: ruleCount(policy.keepLast),
		keepDaily: ruleCount(policy.keepDaily),
		keepWeekly: ruleCount(policy.keepWeekly),
		keepMonthly: ruleCount(policy.keepMonthly),
		keepYearly: ruleCount(policy.keepYearly),
	};

	const versions: Version[] = [];
	for (const key of keys) {
		const time = parseHistoryStamp(key);
		if (time) versions.push({ key, time });
		else retained.add(key);
	}

	const disabled = Object.values(counts).every((count) => count === 0);
	if (disabled) {
		for (const key of keys) retained.add(key);
		return retained;
	}

	// Newest first. A key comparison makes the order deterministic when two
	// versions share a timestamp.
	versions.sort((a, b) => b.time.getTime() - a.time.getTime() || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));

	const cutoff = now.getTime() - counts.keepWithinDays * DAY_MS;
	if (counts.keepWithinDays > 0) {
		for (const version of versions) {
			if (version.time.getTime() > cutoff) retained.add(version.key);
		}
	}

	// borg's keep-last is its "secondly" rule: every version is its own period,
	// and versions already kept by keepWithinDays do not use up a slot.
	pruneSplit(versions, (time) => String(time.getTime()), counts.keepLast, retained);

	pruneSplit(versions, dailyPeriod, counts.keepDaily, retained);
	pruneSplit(versions, weeklyPeriod, counts.keepWeekly, retained);
	pruneSplit(versions, monthlyPeriod, counts.keepMonthly, retained);
	pruneSplit(versions, yearlyPeriod, counts.keepYearly, retained);

	return retained;
}
