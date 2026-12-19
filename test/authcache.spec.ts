import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { combinedAuth, clearPasswordCacheForTesting } from '../src/authMiddleware';
import { hashPassword } from '../src/utils';

// Basic-auth password checks are cached per isolate so a burst of terraform
// requests does not run PBKDF2 on every call (Workers CPU limit).
describe('Basic auth password cache', () => {
	let row: { username: string; password: string; project: string; role: string } | null;
	let counts: Array<Record<string, unknown>>;

	function context(user: string, pass: string) {
		const telemetry = {
			count: vi.fn((name: string, _v: number, attrs: Record<string, unknown>) => {
				if (name === 'tsm.auth.password_checks') counts.push(attrs);
			}),
			duration: vi.fn(),
		};
		const db = {
			prepare: vi.fn().mockReturnThis(),
			bind: vi.fn().mockReturnThis(),
			first: vi.fn(async () => row),
			run: vi.fn(),
		};
		return {
			env: { DB: db, AUTH_TOKEN: 'tok' },
			req: { header: vi.fn(() => `Basic ${btoa(`${user}:${pass}`)}`), url: 'http://localhost/api/v1/states/demo-app/x' },
			set: vi.fn(),
			get: vi.fn((k: string) => (k === 'telemetry' ? telemetry : undefined)),
			json: vi.fn((data: unknown, status: number) => ({ status, data })),
		} as any;
	}

	async function auth(user: string, pass: string): Promise<boolean> {
		const next = vi.fn();
		await combinedAuth(context(user, pass), next);
		return next.mock.calls.length === 1;
	}

	beforeEach(async () => {
		clearPasswordCacheForTesting();
		counts = [];
		row = { username: 'alice', password: await hashPassword('secret'), project: 'demo-app', role: 'user' };
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('C1: a repeated valid login is served from the cache', async () => {
		expect(await auth('alice', 'secret')).toBe(true);
		expect(await auth('alice', 'secret')).toBe(true);
		expect(counts).toEqual([
			{ cache: 'miss', outcome: 'ok' },
			{ cache: 'hit', outcome: 'ok' },
		]);
	});

	it('C2: a wrong password is rejected even after a cached success', async () => {
		expect(await auth('alice', 'secret')).toBe(true);
		expect(await auth('alice', 'wrong')).toBe(false);
		expect(counts[1]).toEqual({ cache: 'miss', outcome: 'fail' });
	});

	it('C3: a password change invalidates the cached entry', async () => {
		expect(await auth('alice', 'secret')).toBe(true);
		row = { ...row!, password: await hashPassword('new-secret') };
		expect(await auth('alice', 'secret')).toBe(false);
		expect(await auth('alice', 'new-secret')).toBe(true);
		expect(counts.map((c) => c.cache)).toEqual(['miss', 'miss', 'miss']);
	});

	it('C4: failures are never cached', async () => {
		expect(await auth('alice', 'wrong')).toBe(false);
		expect(await auth('alice', 'wrong')).toBe(false);
		expect(counts).toEqual([
			{ cache: 'miss', outcome: 'fail' },
			{ cache: 'miss', outcome: 'fail' },
		]);
	});

	it('C5: an entry expires after five minutes', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
		expect(await auth('alice', 'secret')).toBe(true);
		vi.setSystemTime(new Date('2026-01-01T00:04:59Z'));
		expect(await auth('alice', 'secret')).toBe(true);
		vi.setSystemTime(new Date('2026-01-01T00:05:01Z'));
		expect(await auth('alice', 'secret')).toBe(true);
		expect(counts.map((c) => c.cache)).toEqual(['miss', 'hit', 'miss']);
	});

	it('C6: a deleted user is rejected despite a cached success', async () => {
		expect(await auth('alice', 'secret')).toBe(true);
		row = null;
		expect(await auth('alice', 'secret')).toBe(false);
	});

	it('C7: the cache is keyed per user', async () => {
		expect(await auth('alice', 'secret')).toBe(true);
		row = { username: 'bob', password: row!.password, project: 'demo-app', role: 'user' };
		expect(await auth('bob', 'secret')).toBe(true);
		expect(counts.map((c) => c.cache)).toEqual(['miss', 'miss']);
	});
});
