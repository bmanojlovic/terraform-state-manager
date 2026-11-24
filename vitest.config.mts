import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';

export default defineConfig(async () => {
	// Read the real D1 schema once and expose it to the worker test runtime as
	// a plain binding. test/apply-migrations.ts applies it before each suite.
	const migrations = await readD1Migrations('./migrations');

	const workerOptions = {
		main: './src/index.ts',
		wrangler: { configPath: './wrangler.toml' },
		miniflare: {
			bindings: { TEST_MIGRATIONS: migrations },
		},
	};

	return {
		plugins: [cloudflareTest(workerOptions)],
		test: {
			include: ['test/**/*.spec.ts'],
			exclude: ['test/integration/**', 'node_modules/**'],
			setupFiles: ['./test/apply-migrations.ts'],
		},
	};
});
