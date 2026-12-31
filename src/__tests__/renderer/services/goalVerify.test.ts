/**
 * @file src/renderer/services/goalVerify.ts
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockCapture = vi.hoisted(() => vi.fn());
vi.mock('../../../renderer/utils/sentry', () => ({ captureException: mockCapture }));

import { cancelVerifyCommand, runVerifyCommand } from '../../../renderer/services/goalVerify';

describe('goalVerify service', () => {
	const run = vi.fn();
	const cancel = vi.fn();
	const agent = { toolType: 'claude-code' as const, cwd: '/repo' };

	beforeEach(() => {
		run.mockReset();
		cancel.mockReset().mockResolvedValue(true);
		mockCapture.mockReset();
		Object.assign(window.maestro.autorun, { runVerifyCommand: run, cancelVerifyCommand: cancel });
	});

	it('settles on cancel even when the main process never answers', async () => {
		run.mockReturnValue(new Promise(() => {}));
		const running = runVerifyCommand('run:a', agent, 'npm test');
		cancelVerifyCommand('run:a');
		expect(await running).toBeNull();
		expect(cancel).toHaveBeenCalledWith(run.mock.calls[0][0].id);
	});

	it('cancels only its own key, and nothing once the check is done', async () => {
		run.mockResolvedValue({ status: 'passed' });
		cancelVerifyCommand('run:a');
		const running = runVerifyCommand('run:a', agent, 'npm test');
		cancelVerifyCommand('run:b');
		expect(await running).toEqual({ status: 'passed' });
		cancelVerifyCommand('run:a');
		expect(cancel).not.toHaveBeenCalled();
	});

	it('turns a broken call into a failed check, never a pass', async () => {
		run.mockRejectedValue(new Error('no handler registered'));
		expect(await runVerifyCommand('run:a', agent, 'npm test')).toMatchObject({
			status: 'spawn-error',
			error: 'no handler registered',
		});
		expect(mockCapture).toHaveBeenCalled();
	});
});
