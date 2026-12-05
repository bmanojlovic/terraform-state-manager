import { describe, expect, it } from 'vitest';
import { DEFAULT_RETENTION, selectRetained } from '../src/retention';
import type { RetentionPolicy } from '../src/retention';

// Borg-style pruning of one state's history (see `borg prune`). Rules, applied
// in this order, each on the history sorted newest first:
//   keepWithinDays: every version newer than now - N days
//   keepLast:       the N newest versions
//   keepDaily / keepWeekly / keepMonthly / keepYearly: walk newest -> oldest,
//     the first (= newest) version of each new period is a candidate; a
//     candidate already kept by an earlier rule does NOT use up a slot (the
//     rule then reaches further back); stop after N new keeps. If the rule ran
//     out of versions before N keeps, the oldest version is kept as well.
// Periods are UTC days, ISO weeks (ISO week-year), months and years. Only
// periods that actually contain a version count, so a state that changes
// rarely keeps a long history.

const BASE = 'alpha/terraform.tfstate.history/';
const NOW = new Date('2026-12-05T12:00:00.000Z');

function key(iso: string): string {
	return BASE + new Date(iso).toISOString().replace(/[-:]/g, '').replace('.', '');
}

function policy(overrides: Partial<RetentionPolicy>): RetentionPolicy {
	return {
		keepWithinDays: 0,
		keepLast: 0,
		keepDaily: 0,
		keepWeekly: 0,
		keepMonthly: 0,
		keepYearly: 0,
		...overrides,
	};
}

function kept(keys: string[], rules: Partial<RetentionPolicy>): string[] {
	return [...selectRetained(keys, policy(rules), NOW)].sort();
}

describe('borg-style retention (selectRetained)', () => {
	it('R1: keepLast keeps the N newest by timestamp, whatever the input order', () => {
		const keys = [
			key('2026-12-01T10:00:00Z'),
			key('2026-12-05T09:00:00Z'),
			key('2026-11-01T10:00:00Z'),
			key('2026-12-04T10:00:00Z'),
		];
		expect(kept(keys, { keepLast: 2 })).toEqual([key('2026-12-04T10:00:00Z'), key('2026-12-05T09:00:00Z')].sort());
	});

	it('R2: keepWithinDays keeps everything newer than now minus N days', () => {
		const keys = [
			key('2026-12-05T11:00:00Z'),
			key('2026-11-29T12:00:01Z'),
			key('2026-11-28T11:59:59Z'),
		];
		expect(kept(keys, { keepWithinDays: 7 })).toEqual([key('2026-11-29T12:00:01Z'), key('2026-12-05T11:00:00Z')].sort());
	});

	it('R3: many writes today do not evict yesterday (the reason for periods)', () => {
		const today = Array.from({ length: 15 }, (_, i) => key(`2026-12-05T0${Math.floor(i / 6)}:${String(i * 3).padStart(2, '0')}:00Z`));
		const yesterday = [key('2026-12-04T08:00:00Z'), key('2026-12-04T17:00:00Z')];
		const result = kept([...today, ...yesterday], { keepLast: 10, keepDaily: 7 });
		// Yesterday's newest version is its daily representative; the daily rule
		// then runs out of days, so (as in borg) the oldest version is kept too.
		expect(result).toContain(key('2026-12-04T17:00:00Z'));
		expect(result).toContain(key('2026-12-04T08:00:00Z'));
		expect(result.filter((k) => today.includes(k))).toHaveLength(10);
		expect(result).toHaveLength(12);
	});

	it('R4: daily counts only days that have versions, newest of each day', () => {
		const keys = [
			key('2026-12-05T10:00:00Z'),
			key('2026-12-05T08:00:00Z'),
			key('2026-11-20T23:59:00Z'),
			key('2026-11-20T01:00:00Z'),
			key('2026-06-01T12:00:00Z'),
			key('2025-01-01T12:00:00Z'),
		];
		expect(kept(keys, { keepDaily: 3 })).toEqual(
			[key('2026-12-05T10:00:00Z'), key('2026-11-20T23:59:00Z'), key('2026-06-01T12:00:00Z')].sort(),
		);
	});

	it('R5: a version kept by an earlier rule does not use up a period slot', () => {
		const a = key('2026-12-03T12:00:00Z');
		const b = key('2026-12-03T08:00:00Z');
		const c = key('2026-12-02T12:00:00Z');
		const d = key('2026-12-01T12:00:00Z');
		const e = key('2026-11-30T12:00:00Z');
		// keepLast keeps a; day 12-03 is then already represented, so the two
		// daily slots go to 12-02 and 12-01.
		expect(kept([a, b, c, d, e], { keepLast: 1, keepDaily: 2 })).toEqual([a, c, d].sort());
	});

	it('R6: when a rule runs out of versions, the oldest version is kept too', () => {
		const a = key('2026-12-03T12:00:00Z');
		const b = key('2026-12-02T12:00:00Z');
		const c = key('2026-12-02T08:00:00Z');
		expect(kept([a, b, c], { keepDaily: 5 })).toEqual([a, b, c].sort());
	});

	it('R7: weeks are ISO weeks in UTC (31 Dec 2026 and 1 Jan 2027 share week 2026-W53)', () => {
		const thu = key('2026-12-31T10:00:00Z');
		const fri = key('2027-01-01T10:00:00Z');
		const mon = key('2027-01-04T10:00:00Z');
		const now = new Date('2027-01-05T00:00:00Z');
		const result = [...selectRetained([thu, fri, mon], policy({ keepWeekly: 2 }), now)].sort();
		expect(result).toEqual([fri, mon].sort());
	});

	it('R8: monthly and yearly pick the newest version of each month and year', () => {
		const keys = [
			key('2026-12-01T00:00:00Z'),
			key('2026-11-30T23:00:00Z'),
			key('2026-11-02T00:00:00Z'),
			key('2026-10-15T00:00:00Z'),
			key('2025-12-31T00:00:00Z'),
			key('2025-03-01T00:00:00Z'),
			key('2024-07-01T00:00:00Z'),
		];
		expect(kept(keys, { keepMonthly: 3 })).toEqual(
			[key('2026-12-01T00:00:00Z'), key('2026-11-30T23:00:00Z'), key('2026-10-15T00:00:00Z')].sort(),
		);
		expect(kept(keys, { keepYearly: 2 })).toEqual([key('2026-12-01T00:00:00Z'), key('2025-12-31T00:00:00Z')].sort());
	});

	it('R9: rules combine as a union', () => {
		const keys = [
			key('2026-12-05T10:00:00Z'),
			key('2026-12-05T09:00:00Z'),
			key('2026-12-01T09:00:00Z'),
			key('2026-10-01T09:00:00Z'),
			key('2026-09-01T09:00:00Z'),
		];
		expect(kept(keys, { keepLast: 1, keepMonthly: 2 })).toEqual(
			[key('2026-12-05T10:00:00Z'), key('2026-10-01T09:00:00Z'), key('2026-09-01T09:00:00Z')].sort(),
		);
	});

	it('R10: keys without a parseable stamp are always kept, and an all-zero policy keeps everything', () => {
		const odd = `${BASE}not-a-stamp`;
		const keys = [odd, key('2026-01-01T00:00:00Z'), key('2026-12-05T00:00:00Z')];
		expect(kept(keys, { keepLast: 1 })).toEqual([odd, key('2026-12-05T00:00:00Z')].sort());
		expect(kept(keys, {})).toEqual([...keys].sort());
	});

	it('R12: as in borg, keepLast counts versions beyond those keepWithinDays already kept', () => {
		const recent = [key('2026-12-05T10:00:00Z'), key('2026-12-04T10:00:00Z')];
		const older = [key('2026-11-20T10:00:00Z'), key('2026-11-10T10:00:00Z'), key('2026-11-01T10:00:00Z')];
		expect(kept([...recent, ...older], { keepWithinDays: 7, keepLast: 2 })).toEqual(
			[...recent, key('2026-11-20T10:00:00Z'), key('2026-11-10T10:00:00Z')].sort(),
		);
	});

	it('R11: the defaults are generous borg-like values', () => {
		expect(DEFAULT_RETENTION).toEqual({
			keepWithinDays: 7,
			keepLast: 10,
			keepDaily: 30,
			keepWeekly: 12,
			keepMonthly: 24,
			keepYearly: 5,
		});
	});
});
