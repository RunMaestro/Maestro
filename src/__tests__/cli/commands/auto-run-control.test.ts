/**
 * @file auto-run-control.test.ts
 * @description Tests for the Auto Run control CLI commands
 */

import { describe, it, expect, vi } from 'vitest';
import * as path from 'path';
import { useCliProcessSpies, mockMaestroClientReply } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', () => ({ withMaestroClient: vi.fn() }));
vi.mock('../../../cli/services/storage', async () =>
	(await import('../helpers/cliCommandHarness')).createMockCliStorage()
);
vi.mock('../../../cli/output/formatter', async () =>
	(await import('../helpers/cliCommandHarness')).createMockCliFormatter()
);

import {
	stopAutoRun,
	resumeAutoRun,
	skipAutoRun,
	abortAutoRun,
	resetAutoRunTasks,
	autoRunStatus,
	autoRunFolder,
} from '../../../cli/commands/auto-run-control';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { resolveAgentId } from '../../../cli/services/storage';
import { formatError } from '../../../cli/output/formatter';

const mockSend = (result: Record<string, unknown>) =>
	mockMaestroClientReply(withMaestroClient, result).getLastPayload;

describe('auto-run control commands', () => {
	const spies = useCliProcessSpies({ exitBehavior: '__exit__' }, () => {
		vi.mocked(resolveAgentId).mockImplementation((id: string) => id);
	});

	it.each([
		[stopAutoRun, 'stop_auto_run'],
		[resumeAutoRun, 'resume_auto_run_error'],
		[skipAutoRun, 'skip_auto_run_document'],
		[abortAutoRun, 'abort_auto_run_error'],
	] as const)('%o sends the right message type', async (fn, expectedType) => {
		const getPayload = mockSend({ success: true });
		await fn('agent-1', {});
		const p = getPayload();
		expect(p.type).toBe(expectedType);
		expect(p.sessionId).toBe('agent-1');
		expect(spies.processExitSpy).not.toHaveBeenCalled();
	});

	it('reset-auto-run-tasks sends filename', async () => {
		const getPayload = mockSend({ success: true });
		await resetAutoRunTasks('agent-1', 'loop/step-1.md', {});
		const p = getPayload();
		expect(p.type).toBe('reset_auto_run_doc_tasks');
		expect(p.filename).toBe('loop/step-1.md');
	});

	it('reset-auto-run-tasks rejects path traversal before connecting', async () => {
		await expect(resetAutoRunTasks('agent-1', '../escape.md', {})).rejects.toThrow('__exit__');
		expect(formatError).toHaveBeenCalledWith(expect.stringContaining('Invalid filename'));
		expect(withMaestroClient).not.toHaveBeenCalled();
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});

	it('reset-auto-run-tasks rejects absolute paths', async () => {
		await expect(resetAutoRunTasks('agent-1', '/etc/passwd', {})).rejects.toThrow('__exit__');
		expect(formatError).toHaveBeenCalledWith(expect.stringContaining('Invalid filename'));
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});

	it('reports a server failure', async () => {
		mockSend({ success: false, error: 'Auto-run stopping not configured' });
		await expect(stopAutoRun('agent-1', {})).rejects.toThrow('__exit__');
		expect(formatError).toHaveBeenCalledWith('Auto-run stopping not configured');
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});

	describe('auto-run-status', () => {
		it('asks for the agent state and reports progress as JSON', async () => {
			const captured = mockSend({
				type: 'auto_run_state',
				state: { isRunning: true, totalTasks: 4, completedTasks: 1 },
			});
			await autoRunStatus('agent-1', { json: true });
			expect(captured()).toMatchObject({ type: 'get_auto_run_state', sessionId: 'agent-1' });
			expect(spies.getJsonOutput()).toMatchObject({ success: true, running: true });
		});

		it('fails on a generic error frame instead of reporting an idle agent', async () => {
			mockSend({ type: 'error', message: 'Session detail not configured' });
			await expect(autoRunStatus('agent-1', {})).rejects.toThrow('__exit__');
			expect(spies.processExitSpy).toHaveBeenCalledWith(1);
		});
	});

	describe('auto-run-folder', () => {
		it('resolves a relative path against the cwd', async () => {
			const captured = mockSend({ success: true });
			await autoRunFolder('agent-1', 'docs/runs', {});
			expect(captured()).toMatchObject({
				type: 'set_auto_run_folder',
				sessionId: 'agent-1',
				folderPath: path.resolve(process.cwd(), 'docs/runs'),
			});
		});

		it('sends absolute and ~ paths as typed (they may name a remote host path)', async () => {
			const captured = mockSend({ success: true });
			await autoRunFolder('agent-1', '~/runs', {});
			expect(captured().folderPath).toBe('~/runs');
		});
	});
});
