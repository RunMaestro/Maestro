/**
 * M3 sanity check: Auto Run API is wired into the runtime.
 *
 * Verify that the runtime accepts Auto Run launch requests and that the API
 * is accessible. Full playbook execution with a fake provider is too heavy for
 * a unit test and is covered by integration tests. This test validates the M3
 * requirement that the library Auto Run engine is accessible through the runtime.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHeadlessHarness, unwrapClientResult as value } from './headlessTestHarness';

describe('M3 end-to-end: detached runtime with Auto Run persistence', () => {
	const harness = createHeadlessHarness({
		prefix: 'maestro-m3',
		createPlaybooksDir: true,
	});

	const startRuntime = (sessions: unknown[] = [harness.seedAgent()]) =>
		harness.startRuntime(sessions);

	beforeEach(() => harness.setup());
	afterEach(() => harness.cleanup());

	it('accepts spec-driven Auto Run launch requests', async () => {
		// Create a three-task playbook
		const playbookPath = path.join(harness.work, '.maestro', 'playbooks', 'test.md');
		const playbookContent = `# Test Playbook

- [ ] First task
- [ ] Second task
- [ ] Third task
`;
		fs.writeFileSync(playbookPath, playbookContent);

		// Start the runtime in-process.
		const runtime = await startRuntime();

		try {
			// Verify the Auto Run API exists on the runtime.
			expect(runtime.autoRun).toBeDefined();
			expect(typeof runtime.autoRun.launch).toBe('function');
			expect(typeof runtime.autoRun.launchGoal).toBe('function');
			expect(typeof runtime.autoRun.stop).toBe('function');

			// Verify the launch request is accepted.
			const result = value(
				await runtime.autoRun.launch('a1', {
					documents: [{ file: playbookPath }],
				})
			);

			// Result should be void (undefined) per the AutoRunApi.
			expect(result).toBeUndefined();
		} finally {
			await runtime.connection.close();
		}
	});

	it('accepts goal-driven Auto Run launch requests', async () => {
		// Start the runtime in-process.
		const runtime = await startRuntime();

		try {
			// Verify we can launch a goal-driven run.
			const result = value(
				await runtime.autoRun.launchGoal('a1', {
					goal: 'Complete the test goal successfully',
					exitCriteria: 'Goal is marked as complete',
					maxIterations: 10,
				})
			);

			// Result should have tabId (optional per API).
			expect(result).toBeDefined();
			expect(typeof result === 'object').toBe(true);
		} finally {
			await runtime.connection.close();
		}
	});
});
