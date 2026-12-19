/**
 * Tests for cue-autorun-executor.
 *
 * The status this executor returns is load-bearing rather than cosmetic: a
 * `time.once` subscription is consumed on any terminal status, so `completed`
 * vs `failed` decides whether a scheduled run that did NOT start survives on
 * disk for the user to find. These tests pin that behavior, plus the fact that
 * the documents launched are the ones captured at schedule time.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CueEvent, CueSubscription } from '../../../main/cue/cue-types';
import type { SessionInfo } from '../../../shared/types';

// The launcher is injected, so the executor is exercised with no Electron in
// reach - which is the property the Cue engine's Electron ratchet protects.
const launchCueAutoRunMock = vi.fn();

import { executeCueAutoRun } from '../../../main/cue/cue-autorun-executor';

function createSession(): SessionInfo {
	return {
		id: 'session-1',
		name: 'Nightly',
		toolType: 'claude-code',
		cwd: '/tmp/project',
		projectRoot: '/tmp/project',
	};
}

function createSubscription(overrides: Partial<CueSubscription> = {}): CueSubscription {
	return {
		name: 'run-at-6am',
		event: 'time.once',
		enabled: true,
		prompt: '',
		action: 'autorun',
		agent_id: 'session-1',
		auto_run: { documents: ['/proj/Auto Run Docs/ship.md'] },
		...overrides,
	} as CueSubscription;
}

const event = { type: 'time.once', payload: {} } as unknown as CueEvent;

describe('executeCueAutoRun', () => {
	beforeEach(() => {
		launchCueAutoRunMock.mockReset();
	});

	it('launches the documents captured on the subscription', async () => {
		launchCueAutoRunMock.mockResolvedValue({ success: true });

		const result = await executeCueAutoRun({
			runId: 'run-1',
			session: createSession(),
			subscription: createSubscription(),
			event,
			autoRun: {
				documents: ['/proj/Auto Run Docs/a.md', '/proj/Auto Run Docs/b.md'],
				reset_on_completion: [false, true],
				prompt: 'Work the tasks',
				loop_enabled: true,
				max_loops: 2,
			},
			launch: launchCueAutoRunMock,
			onLog: vi.fn(),
		});

		expect(launchCueAutoRunMock).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionId: 'session-1',
				documents: [
					{ filename: '/proj/Auto Run Docs/a.md', resetOnCompletion: false },
					{ filename: '/proj/Auto Run Docs/b.md', resetOnCompletion: true },
				],
				prompt: 'Work the tasks',
				loopEnabled: true,
				maxLoops: 2,
			})
		);
		expect(result.status).toBe('completed');
		expect(result.exitCode).toBe(0);
	});

	it('hands the task selection mode and the model-hint opt-out to the launch', async () => {
		launchCueAutoRunMock.mockResolvedValue({ success: true });

		await executeCueAutoRun({
			runId: 'run-1',
			session: createSession(),
			subscription: createSubscription(),
			event,
			autoRun: {
				documents: ['/proj/a.md'],
				task_selection_mode: 'document',
				ignore_model_hints: true,
			},
			launch: launchCueAutoRunMock,
			onLog: vi.fn(),
		});

		expect(launchCueAutoRunMock.mock.calls[0][0]).toMatchObject({
			taskSelectionMode: 'document',
			ignoreModelHints: true,
		});
	});

	it('hands the run_on target to the launch, and omits it when unset', async () => {
		launchCueAutoRunMock.mockResolvedValue({ success: true });

		await executeCueAutoRun({
			runId: 'run-1',
			session: createSession(),
			subscription: createSubscription(),
			event,
			autoRun: {
				documents: ['/proj/a.md'],
				run_on: {
					type: 'source',
					endpointId: 'ep-ollama',
					model: 'qwen3:latest',
					contextTokens: 131072,
				},
			},
			launch: launchCueAutoRunMock,
			onLog: vi.fn(),
		});
		await executeCueAutoRun({
			runId: 'run-2',
			session: createSession(),
			subscription: createSubscription(),
			event,
			autoRun: { documents: ['/proj/a.md'] },
			launch: launchCueAutoRunMock,
			onLog: vi.fn(),
		});

		expect(launchCueAutoRunMock.mock.calls[0][0].runOn).toEqual({
			type: 'source',
			endpointId: 'ep-ollama',
			model: 'qwen3:latest',
			contextTokens: 131072,
		});
		expect(launchCueAutoRunMock.mock.calls[1][0]).not.toHaveProperty('runOn');
	});

	it('hands the auto-resume settings and the worktree target to the launch', async () => {
		launchCueAutoRunMock.mockResolvedValue({ success: true });

		await executeCueAutoRun({
			runId: 'run-1',
			session: createSession(),
			subscription: createSubscription(),
			event,
			autoRun: {
				documents: ['/proj/a.md'],
				auto_resume_on_error: false,
				auto_resume_after_min: 10,
				max_auto_resumes: 3,
				worktree: { mode: 'create-new', branch: 'nightly', base_branch: 'rc', create_pr: true },
			},
			launch: launchCueAutoRunMock,
			onLog: vi.fn(),
		});

		expect(launchCueAutoRunMock.mock.calls[0][0]).toMatchObject({
			autoResumeOnError: false,
			autoResumeAfterMin: 10,
			maxAutoResumes: 3,
			worktreeTarget: {
				mode: 'create-new',
				newBranchName: 'nightly',
				baseBranch: 'rc',
				createPROnCompletion: true,
			},
		});
	});

	it("names no worktree target for a run in the agent's own checkout", async () => {
		launchCueAutoRunMock.mockResolvedValue({ success: true });

		await executeCueAutoRun({
			runId: 'run-1',
			session: createSession(),
			subscription: createSubscription(),
			event,
			autoRun: { documents: ['/proj/a.md'] },
			launch: launchCueAutoRunMock,
			onLog: vi.fn(),
		});

		expect(launchCueAutoRunMock.mock.calls[0][0].worktreeTarget).toBeUndefined();
	});

	it('defaults resetOnCompletion to false when no flags were captured', async () => {
		launchCueAutoRunMock.mockResolvedValue({ success: true });

		await executeCueAutoRun({
			runId: 'run-1',
			session: createSession(),
			subscription: createSubscription(),
			event,
			autoRun: { documents: ['/proj/a.md'] },
			launch: launchCueAutoRunMock,
			onLog: vi.fn(),
		});

		expect(launchCueAutoRunMock.mock.calls[0][0].documents).toEqual([
			{ filename: '/proj/a.md', resetOnCompletion: false },
		]);
	});

	it('reports `failed` when the renderer does not accept the launch', async () => {
		// This is the case the status semantics exist for: paired with
		// `self_destruct_on_failure: false`, a `failed` status keeps the
		// subscription on disk instead of silently consuming the user's
		// scheduled run.
		launchCueAutoRunMock.mockResolvedValue({
			success: false,
			error: 'renderer webContents not available',
		});

		const result = await executeCueAutoRun({
			runId: 'run-1',
			session: createSession(),
			subscription: createSubscription(),
			event,
			autoRun: { documents: ['/proj/a.md'] },
			launch: launchCueAutoRunMock,
			onLog: vi.fn(),
		});

		expect(result.status).toBe('failed');
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain('renderer webContents not available');
	});

	it('hands the launch its own run id, for the Auto Run to report back when it ends', async () => {
		launchCueAutoRunMock.mockResolvedValue({ success: true });

		await executeCueAutoRun({
			runId: 'run-1',
			session: createSession(),
			subscription: createSubscription(),
			event,
			autoRun: {
				documents: ['/proj/a.md'],
				worktree: { mode: 'create-new', branch: 'nightly' },
			},
			launch: launchCueAutoRunMock,
			onLog: vi.fn(),
		});

		expect(launchCueAutoRunMock.mock.calls[0][0].cueRunId).toBe('run-1');
	});

	it('logs an explanation when the launch fails so the failure is triageable', async () => {
		launchCueAutoRunMock.mockResolvedValue({ success: false, error: 'boom' });
		const onLog = vi.fn();

		await executeCueAutoRun({
			runId: 'run-1',
			session: createSession(),
			subscription: createSubscription(),
			event,
			autoRun: { documents: ['/proj/a.md'] },
			launch: launchCueAutoRunMock,
			onLog,
		});

		const errorLogs = onLog.mock.calls.filter(([level]) => level === 'error');
		expect(errorLogs).toHaveLength(1);
		expect(errorLogs[0][1]).toContain('boom');
	});
});
