/**
 * @file vitest.integration.config.ts
 * @description Vitest configuration for integration tests.
 *
 * Most of these need no provider. The tests that call one stay skipped unless
 * their flag is set: RUN_INTEGRATION_TESTS, or a provider's own *_LIVE variable.
 * These tests are meant to be run manually or in dedicated CI jobs.
 *
 * Run with: npm run test:integration
 */

import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
	plugins: [react()],
	test: {
		include: [
			'src/__tests__/integration/**/*.test.ts',
			'src/__tests__/integration/**/*.test.tsx', // Include React component integration tests
		],
		// Runs in a plain Node environment under its own config: npm run test:integration:pianola
		exclude: ['src/__tests__/integration/pianola-native-acceptance.integration.test.ts'],
		environment: 'jsdom', // Required for React component tests
		setupFiles: ['./src/__tests__/setup.ts'],
		testTimeout: 180000, // 3 minutes per test
		hookTimeout: 60000, // 1 minute for setup/teardown
		pool: 'forks', // Use forks instead of threads for process isolation
		poolOptions: {
			forks: {
				singleFork: true, // Run tests sequentially to avoid agent conflicts
			},
		},
		bail: 1, // Stop on first failure
		globals: true,
		reporters: ['verbose'],
	},
	resolve: {
		alias: {
			'@': path.resolve(__dirname, './src'),
		},
	},
});
