import { beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import type { D1Migration } from '@cloudflare/vitest-pool-workers';

const { DB, TEST_MIGRATIONS } = env as unknown as {
	DB: D1Database;
	TEST_MIGRATIONS: D1Migration[];
};

// Import `cloudflare:test` lazily: a static import pulls in the main worker
// before a test file's vi.mock() calls are registered.
beforeAll(async () => {
	const { applyD1Migrations } = await import('cloudflare:test');
	// The migrations table makes this idempotent, so it is safe to run once per
	// test file even when several files share the same local D1 database.
	await applyD1Migrations(DB, TEST_MIGRATIONS);
});
