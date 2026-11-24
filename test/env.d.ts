import type { D1Migration } from '@cloudflare/vitest-pool-workers';

declare namespace Cloudflare {
	interface Env {
		DB: D1Database;
		BUCKET: R2Bucket;
		AUTH_TOKEN: string;
		TEST_MIGRATIONS: D1Migration[];
	}
}
