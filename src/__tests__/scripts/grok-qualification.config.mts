import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
	test: {
		globals: true,
		environment: 'node',
		pool: 'forks',
		maxWorkers: 2,
		setupFiles: ['./src/__tests__/setup-node.ts', './src/__tests__/setup-folder-trust.ts'],
		include: [
			'src/__tests__/scripts/grok-qualification-harness.test.ts',
			'src/__tests__/scripts/grok-qualification-spend.test.ts',
		],
		testTimeout: 180000,
		hookTimeout: 60000,
	},
	resolve: {
		alias: {
			'@': path.resolve(import.meta.dirname, '../../..', './src'),
		},
	},
});
