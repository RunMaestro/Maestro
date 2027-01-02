/**
 * @file pianola-orchestrate.test.ts
 * @description Tests for the Pianola orchestrate CLI loop. The key invariant: a
 * transient iteration error (e.g. a WS sendCommand timeout that rejects out of
 * runOrchestratorIteration) is logged and the run KEEPS GOING - it must not tear
 * down the whole orchestration. Mirrors the watcher's per-iteration try/catch.
 * The orchestration engine and the WebSocket client are mocked.
 */

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';
import { installCliProcessSpies } from '../helpers/cliCommandHarness';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import type { AgentRun } from '../../../shared/agent-run';
import * as pianolaRisk from '../../../shared/pianola/pianola-risk';
import { tabProcessId } from '../../../shared/maestro-lib/runtime/server-frames';
import type {
	OrchestratorDeps,
	OrchestratorState,
} from '../../../shared/pianola/pianola-orchestrator';
import {
	revisePlanTask,
	type PianolaPlan,
	type PianolaPlanProgress,
	type PianolaTask,
} from '../../../shared/pianola/pianola-tasks';

const {
	connectMock,
	sendCommandMock,
	disconnectMock,
	runIterationMock,
	upsertAgentRunMock,
	appendAgentRunEventMock,
	getAgentRunMock,
	memoryRequestMock,
	findActiveRunBySessionMock,
	readAgentRunsMock,
} = vi.hoisted(() => ({
	connectMock: vi.fn(),
	sendCommandMock: vi.fn(),
	disconnectMock: vi.fn(),
	runIterationMock: vi.fn(),
	upsertAgentRunMock: vi.fn(),
	appendAgentRunEventMock: vi.fn(),
	getAgentRunMock: vi.fn(),
	memoryRequestMock: vi.fn(),
	findActiveRunBySessionMock: vi.fn(),
	readAgentRunsMock: vi.fn(),
}));

vi.mock('../../../cli/services/storage', () => ({
	readAgentConfig: vi.fn(() => ({})),
	readSettingValue: vi.fn(),
	readLiveSessions: vi.fn(() => []),
}));
vi.mock('../../../cli/services/pianola-store', () => ({
	readPianolaSupervisorTargets: () => [],
	readPianolaDecisions: () => [],
	readPianolaPlans: vi.fn(() => []),
	getPianolaPlan: vi.fn(),
	upsertPianolaPlan: vi.fn(),
	updatePianolaPlans: vi.fn((update: (plans: PianolaPlan[]) => PianolaPlan[]) =>
		update(readPianolaPlans())
	),
	readPianolaPrograms: vi.fn(() => []),
	withPianolaPlanLock: vi.fn((_id: string, operation: () => Promise<unknown>) => operation()),
}));
vi.mock('../../../cli/services/maestro-client', () => ({
	MaestroClient: class {
		connect = connectMock;
		sendCommand = sendCommandMock;
		disconnect = disconnectMock;
	},
}));
vi.mock('../../../cli/commands/dispatch', () => ({ runDispatch: vi.fn() }));
vi.mock('../../../cli/commands/pianola-memory', () => ({
	requestPianolaMemory: memoryRequestMock,
}));
vi.mock('../../../shared/pianola/pianola-orchestrator', () => ({
	runOrchestratorIteration: runIterationMock,
	initialOrchestratorState: (plan: PianolaPlan): OrchestratorState => ({ plan, prevStates: {} }),
}));
vi.mock('../../../cli/services/agent-run-store', () => ({
	upsertAgentRun: upsertAgentRunMock,
	updateAgentRun: vi.fn((runId: string, updater: (current: AgentRun) => AgentRun) => {
		const current = getAgentRunMock(runId) as AgentRun | undefined;
		if (!current) return undefined;
		const next = updater(current);
		upsertAgentRunMock(next);
		return next;
	}),
	appendAgentRunEvent: appendAgentRunEventMock,
	getAgentRun: getAgentRunMock,
	findActiveRunBySession: findActiveRunBySessionMock,
	readAgentRuns: readAgentRunsMock,
}));

import {
	checkoutKey,
	choosePianolaToolType,
	PIANOLA_COLD_START_TOOL_TYPE,
	pianolaOrchestrate,
	pianolaPlanSet,
	pianolaPlanRevise,
	pianolaPlanSkip,
	pianolaValidate,
	rebaseTaskValidationForWorktree,
	resolveValidationTrustedRoot,
	resolveWorktreeParentOwner,
	sandboxLaunchOptions,
	siblingUsesCheckout,
	resolveExistingPianolaAgentType,
	resolvePianolaSandboxRunner,
	type DesktopSessionEntry,
} from '../../../cli/commands/pianola-orchestrate';
import { readSettingValue } from '../../../cli/services/storage';
import {
	getPianolaPlan,
	readPianolaPlans,
	upsertPianolaPlan,
	updatePianolaPlans,
	readPianolaPrograms,
	withPianolaPlanLock,
} from '../../../cli/services/pianola-store';
import { runDispatch } from '../../../cli/commands/dispatch';

const PLAN: PianolaPlan = { id: 'plan-1', title: 'P', createdAt: 1, tasks: [] };

const DONE_PROGRESS: PianolaPlanProgress = {
	total: 0,
	pending: 0,
	running: 0,
	done: 0,
	failed: 0,
	blocked: 0,
	skipped: 0,
	complete: true,
};

function doneResult(state: OrchestratorState) {
	return {
		state,
		progress: DONE_PROGRESS,
		completedTaskIds: [],
		failedTaskIds: [],
		dispatchedTaskIds: [],
		done: true,
	};
}

describe('pianolaOrchestrate - iteration error resilience', () => {
	let errorSpy: MockInstance;

	beforeEach(() => {
		vi.clearAllMocks();
		({ consoleErrorSpy: errorSpy } = installCliProcessSpies({ exitBehavior: '__exit__' }));
		connectMock.mockResolvedValue(undefined);
		disconnectMock.mockReturnValue(undefined);
		vi.mocked(readSettingValue).mockReturnValue({ pianola: true });
		vi.mocked(getPianolaPlan).mockReturnValue(PLAN);
		getAgentRunMock.mockReturnValue(undefined);
		findActiveRunBySessionMock.mockReturnValue(undefined);
		readAgentRunsMock.mockReturnValue([]);
		upsertAgentRunMock.mockImplementation((run) => run);
		appendAgentRunEventMock.mockImplementation((event) => event);
		memoryRequestMock.mockResolvedValue({ context: '', memories: [] });
	});

	it('dispatches the persisted founder revision instead of its startup snapshot', async () => {
		const { runOrchestratorIteration: actualIteration } = await vi.importActual<
			typeof import('../../../shared/pianola/pianola-orchestrator')
		>('../../../shared/pianola/pianola-orchestrator');
		const completed = {
			id: 'done',
			title: 'Done',
			prompt: 'Done',
			status: 'done' as const,
			dependsOn: [],
		};
		const original: PianolaPlan = {
			...PLAN,
			tasks: [
				completed,
				{
					id: 'reviewed',
					title: 'Answer',
					prompt: 'Old prompt',
					status: 'needs_review',
					dependsOn: ['done'],
					agentId: 'engineer',
				},
			],
		};
		const revised: PianolaPlan = {
			...original,
			tasks: [completed, { ...original.tasks[1], status: 'pending', prompt: 'Founder correction' }],
		};
		vi.mocked(getPianolaPlan).mockReturnValueOnce(original).mockReturnValue(revised);
		sendCommandMock.mockImplementation(async (command) =>
			command.type === 'list_desktop_sessions'
				? {
						sessions: [
							{
								agentId: 'engineer',
								sessionId: 'tab',
								tabId: 'tab',
								toolType: 'codex',
								state: 'idle',
								active: true,
							},
						],
					}
				: { success: true, messages: [] }
		);
		vi.mocked(runDispatch).mockResolvedValue({ success: true, sessionId: 'tab' });
		runIterationMock.mockImplementation(actualIteration);
		let persisted: PianolaPlan | undefined;
		vi.mocked(upsertPianolaPlan).mockImplementationOnce((value) => {
			persisted = value;
			return [value];
		});
		await pianolaOrchestrate(PLAN.id, { once: true });
		expect(runDispatch).toHaveBeenCalledWith('engineer', 'Founder correction', {
			newTab: true,
			background: true,
			skipConsultBudget: true,
		});
		expect(persisted?.tasks[0]).toEqual(completed);
		expect(persisted?.tasks[1]).toMatchObject({ prompt: 'Founder correction', status: 'running' });
	});

	it('includes upstream completed task answerTail even when historyCache is empty', async () => {
		const { runOrchestratorIteration: actualIteration } = await vi.importActual<
			typeof import('../../../shared/pianola/pianola-orchestrator')
		>('../../../shared/pianola/pianola-orchestrator');
		const upstream = {
			id: 'dep-1',
			title: 'Build schema',
			prompt: 'Create schema',
			status: 'done' as const,
			dependsOn: [],
			agentId: 'architect',
			tabId: 'dep-tab',
			executionRunId: 'run-dep-1',
		};
		const dependent = {
			id: 'task-2',
			title: 'Wire API',
			prompt: 'Implement endpoints',
			status: 'pending' as const,
			dependsOn: ['dep-1'],
			agentId: 'engineer',
		};
		vi.mocked(getPianolaPlan).mockReturnValue({
			...PLAN,
			tasks: [upstream, dependent],
		});
		getAgentRunMock.mockImplementation((id: string) =>
			id === 'run-dep-1'
				? ({
						id: 'run-dep-1',
						sessionId: tabProcessId('architect', 'dep-tab'),
						tabId: 'dep-tab',
						status: 'completed',
						createdAt: 100,
						reviews: [],
						checks: [],
						metadata: {
							completedAt: 200,
							answerTail: 'Created users and orders tables in schema.sql.',
						},
					} as unknown as AgentRun)
				: undefined
		);
		sendCommandMock.mockImplementation(async (command) =>
			command.type === 'list_desktop_sessions'
				? {
						sessions: [
							{
								agentId: 'engineer',
								sessionId: 'tab-2',
								tabId: 'tab-2',
								toolType: 'codex',
								state: 'idle',
								active: true,
							},
						],
					}
				: { success: true, messages: [] }
		);
		vi.mocked(runDispatch).mockResolvedValue({ success: true, sessionId: 'tab-2' });
		runIterationMock.mockImplementation(actualIteration);
		await pianolaOrchestrate(PLAN.id, { once: true });
		expect(runDispatch).toHaveBeenCalledWith(
			'engineer',
			'Implement endpoints\n\nUpstream completed tasks:\n- Build schema (dep-1): Created users and orders tables in schema.sql.',
			{ newTab: true, background: true, skipConsultBudget: true }
		);
	});

	it('does not start direct orchestration for a paused program', async () => {
		vi.mocked(getPianolaPlan).mockReturnValue({ ...PLAN, programId: 'p' });
		runIterationMock.mockImplementation(async (state: OrchestratorState) => doneResult(state));
		vi.mocked(readPianolaPrograms).mockReturnValue([
			{ id: 'p', status: 'paused', charter: { validationRequired: false, maxAttempts: 3 } },
		] as never);
		await pianolaOrchestrate('plan-1', { once: true });
		expect(connectMock).not.toHaveBeenCalled();
		expect(runIterationMock).not.toHaveBeenCalled();
	});
	it('honors a program pause before side effects inside an already-started tick', async () => {
		let paused = false;
		vi.mocked(readSettingValue).mockImplementation((key) =>
			key === 'pianolaAutoFixEnabled' ? true : { pianola: true, autopilot: true }
		);
		vi.mocked(getPianolaPlan).mockReturnValue({ ...PLAN, programId: 'p' });
		vi.mocked(readPianolaPrograms).mockImplementation(
			() =>
				[
					{
						id: 'p',
						status: paused ? 'paused' : 'active',
						charter: { validationRequired: false, maxAttempts: 3 },
					},
				] as never
		);
		runIterationMock.mockImplementation(
			async (state: OrchestratorState, deps: OrchestratorDeps) => {
				paused = true;
				const task = {
					id: 't',
					title: 'T',
					prompt: 'p',
					dependsOn: [],
					status: 'pending' as const,
					agentId: 'agent-1',
					tabId: 'tab-1',
				};
				expect(await deps.ensureAgent(task)).toHaveProperty('error');
				expect((await deps.dispatch(task, 'agent-1')).success).toBe(false);
				expect((await deps.dispatchFix!(task, { checksPassed: false })).success).toBe(false);
				return doneResult(state);
			}
		);
		await pianolaOrchestrate('plan-1', { once: true });
		expect(errorSpy).not.toHaveBeenCalled();
		expect(runDispatch).not.toHaveBeenCalled();
	});
	it('rechecks program pause after memory recall before dispatching', async () => {
		let paused = false;
		vi.mocked(getPianolaPlan).mockReturnValue({ ...PLAN, programId: 'p' });
		vi.mocked(readPianolaPrograms).mockImplementation(
			() =>
				[
					{
						id: 'p',
						status: paused ? 'paused' : 'active',
						charter: { validationRequired: false, maxAttempts: 3 },
					},
				] as never
		);
		memoryRequestMock.mockImplementation(async () => {
			paused = true;
			return { context: '', memories: [] };
		});
		vi.mocked(runDispatch).mockResolvedValue({ success: true });
		runIterationMock.mockImplementation(
			async (state: OrchestratorState, deps: OrchestratorDeps) => {
				const result = await deps.dispatch(
					{ id: 't', title: 'T', prompt: 'p', dependsOn: [], status: 'pending', tabId: 'tab' },
					'agent-1'
				);
				expect(result).toMatchObject({ success: false, error: 'program paused' });
				return doneResult(state);
			}
		);
		await pianolaOrchestrate('plan-1', { once: true });
		expect(runDispatch).not.toHaveBeenCalled();
	});
	it('rechecks the live concurrency charter after memory recall', async () => {
		let maxConcurrent = 2;
		const currentPlan: PianolaPlan = {
			...PLAN,
			programId: 'p',
			tasks: [
				{ id: 'running', title: 'Running', prompt: 'r', dependsOn: [], status: 'running' },
				{
					id: 'target',
					title: 'Target',
					prompt: 't',
					dependsOn: [],
					status: 'pending',
					tabId: 'tab',
				},
			],
		};
		vi.mocked(getPianolaPlan).mockReturnValue(currentPlan);
		vi.mocked(readPianolaPrograms).mockImplementation(
			() =>
				[
					{
						id: 'p',
						status: 'active',
						charter: { validationRequired: false, maxAttempts: 3, maxConcurrent },
					},
				] as never
		);
		memoryRequestMock.mockImplementation(async () => {
			maxConcurrent = 1;
			return { context: '', memories: [] };
		});
		vi.mocked(runDispatch).mockResolvedValue({ success: true });
		runIterationMock.mockImplementation(
			async (state: OrchestratorState, deps: OrchestratorDeps) => {
				const result = await deps.dispatch(currentPlan.tasks[1], 'agent-1');
				expect(result.success).toBe(false);
				return doneResult(state);
			}
		);
		await pianolaOrchestrate('plan-1', { once: true });
		expect(runDispatch).not.toHaveBeenCalled();
	});
	it('pins boundary reads and uses guarded background dispatch for initial and fix work', async () => {
		vi.mocked(readSettingValue).mockImplementation((key) =>
			key === 'pianolaAutoFixEnabled' ? true : { pianola: true, autopilot: true }
		);
		sendCommandMock.mockImplementation(async (command) =>
			command.type === 'list_desktop_sessions'
				? {
						sessions: [
							{
								agentId: 'agent-1',
								sessionId: 'other-tab',
								tabId: 'other-tab',
								toolType: 'codex',
								state: 'idle',
								active: false,
							},
							{
								agentId: 'agent-1',
								sessionId: 'target-tab',
								tabId: 'target-tab',
								toolType: 'claude-code',
								state: 'idle',
								active: true,
							},
						],
					}
				: { success: true, messages: [] }
		);
		vi.mocked(runDispatch).mockResolvedValue({ success: true, sessionId: 'target-tab' });
		runIterationMock.mockImplementation(
			async (state: OrchestratorState, deps: OrchestratorDeps) => {
				const task = {
					id: 't',
					title: 'T',
					prompt: 'p',
					dependsOn: [],
					status: 'pending' as const,
					agentId: 'agent-1',
				};
				const agent = await deps.ensureAgent(task);
				expect(agent).toMatchObject({
					agentId: 'agent-1',
					tabId: 'target-tab',
					agentType: 'claude-code',
				});
				if ('error' in agent) throw new Error(agent.error);
				const bound = { ...task, tabId: agent.tabId };
				await deps.getRecentMessages(bound, { fresh: true });
				await deps.dispatch(bound, 'agent-1');
				const fixResult = await deps.dispatchFix!(bound, { runId: 'run-1', checksPassed: false });
				expect(fixResult.error).toBeUndefined();
				expect(runDispatch).toHaveBeenNthCalledWith(1, 'agent-1', 'p', {
					newTab: true,
					background: true,
					skipConsultBudget: true,
				});
				expect(runDispatch).toHaveBeenNthCalledWith(2, 'agent-1', expect.any(String), {
					newTab: true,
					background: true,
					skipConsultBudget: true,
				});
				return doneResult(state);
			}
		);
		await pianolaOrchestrate('plan-1', { once: true });
		expect(errorSpy).not.toHaveBeenCalled();
	});

	it('bounds recall and dispatches the original task when memory is unavailable', async () => {
		const prompt = 'x'.repeat(16_001);
		memoryRequestMock.mockRejectedValue(new Error('memory offline'));
		vi.mocked(runDispatch).mockResolvedValue({ success: true, sessionId: 'target-tab' });
		runIterationMock.mockImplementation(
			async (state: OrchestratorState, deps: OrchestratorDeps) => {
				await deps.dispatch(
					{ id: 't', title: 'T', prompt, dependsOn: [], status: 'pending', tabId: 'target-tab' },
					'agent-1'
				);
				return doneResult(state);
			}
		);
		await pianolaOrchestrate('plan-1', { once: true });
		expect(runDispatch).toHaveBeenCalledWith('agent-1', prompt, {
			newTab: true,
			background: true,
			skipConsultBudget: true,
		});
		expect(memoryRequestMock.mock.calls[0][0].query.query).toHaveLength(16_000);
	});
	it('surfaces runner configuration changes during an iteration instead of swallowing them', async () => {
		const oldExitCode = process.exitCode;
		try {
			vi.mocked(readSettingValue).mockImplementation((key) =>
				key === 'encoreFeatures' ? { pianola: true } : []
			);
			runIterationMock.mockImplementation(
				async (_state: OrchestratorState, deps: OrchestratorDeps) => {
					await deps.validate!({
						id: 't',
						title: 'T',
						prompt: 'p',
						dependsOn: [],
						status: 'running',
						cwd: '/work',
						validation: { command: ['true'], target: '/work' },
					});
					throw new Error('unreachable');
				}
			);
			const log = vi.spyOn(console, 'log');
			await pianolaOrchestrate('plan-1', { once: true, json: true });
			expect(
				log.mock.calls.some(([line]) => String(line).includes('PIANOLA_SANDBOX_CONFIGURATION'))
			).toBe(true);
			expect(process.exitCode).toBe(1);
		} finally {
			process.exitCode = oldExitCode;
		}
	});
	it('does not treat a failed history response as an empty pre-dispatch transcript', async () => {
		sendCommandMock.mockResolvedValue({ success: false, error: 'history unavailable' });
		runIterationMock.mockImplementation(
			async (state: OrchestratorState, deps: OrchestratorDeps) => {
				await expect(
					deps.getRecentMessages(
						{ id: 't', title: 'T', prompt: 'p', dependsOn: [], status: 'running', tabId: 'tab-1' },
						{ fresh: true }
					)
				).rejects.toThrow('history unavailable');
				return doneResult(state);
			}
		);
		await pianolaOrchestrate('plan-1', { once: true });
		expect(errorSpy).not.toHaveBeenCalled();
	});
	it('logs a thrown iteration and keeps running until the plan completes', async () => {
		let calls = 0;
		runIterationMock.mockImplementation(async (state: OrchestratorState) => {
			calls += 1;
			if (calls === 1) throw new Error('ws timeout');
			return doneResult(state);
		});

		// interval '1' is the 1s minimum; the first tick throws, the loop logs and
		// sleeps, then the second tick completes the plan - proving the error did
		// not end the run.
		await pianolaOrchestrate('plan-1', { interval: '1' });

		expect(runIterationMock).toHaveBeenCalledTimes(2);
		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('iteration error: ws timeout'));
		expect(disconnectMock).toHaveBeenCalledTimes(1);
	});

	it('still completes cleanly when the first iteration succeeds (happy path intact)', async () => {
		runIterationMock.mockImplementation(async (state: OrchestratorState) => doneResult(state));
		await pianolaOrchestrate('plan-1', {});
		expect(runIterationMock).toHaveBeenCalledTimes(1);
		expect(errorSpy).not.toHaveBeenCalled();
		expect(disconnectMock).toHaveBeenCalledTimes(1);
	});

	it('records dispatched Pianola tasks into the AgentRun ledger', async () => {
		const plan: PianolaPlan = {
			id: 'plan-2',
			title: 'Ship',
			createdAt: 100,
			tasks: [
				{ id: 'task-1', title: 'Build', prompt: 'build it', dependsOn: [], status: 'pending' },
			],
		};
		const runningPlan: PianolaPlan = {
			...plan,
			tasks: [
				{
					...plan.tasks[0],
					status: 'running',
					agentId: 'agent-1',
					agentType: 'claude-code',
					tabId: 'tab-1',
				},
			],
		};
		const captured = {
			id: 'captured:task-1',
			sessionId: 'agent-1-ai-tab-1',
			tabId: 'tab-1',
			provider: 'claude-code',
			createdAt: 1,
			updatedAt: 1,
			status: 'running',
			artifacts: [],
			touchedFiles: [],
			checks: [],
			reviews: [],
		};
		readAgentRunsMock.mockReturnValue([captured]);
		getAgentRunMock.mockReturnValue(captured);
		vi.mocked(getPianolaPlan).mockReturnValue(plan);
		runIterationMock.mockResolvedValue({
			state: { plan: runningPlan, prevStates: { 'task-1': 'connecting' } },
			progress: { ...DONE_PROGRESS, total: 1, pending: 0, running: 1, complete: false },
			completedTaskIds: [],
			failedTaskIds: [],
			dispatchedTaskIds: ['task-1'],
			done: false,
		});

		await pianolaOrchestrate('plan-2', { once: true });

		expect(upsertAgentRunMock).toHaveBeenCalledWith(
			expect.objectContaining({
				id: 'captured:task-1',
				provider: 'claude-code',
				status: 'running',
				agentId: 'agent-1',
				tabId: 'tab-1',
				prompt: 'build it',
				source: 'pianola:plan-2',
			})
		);
		expect(appendAgentRunEventMock).toHaveBeenCalledWith(
			expect.objectContaining({
				runId: 'captured:task-1',
				type: 'pianola.dispatched',
			})
		);
		const dispatchedEvent = appendAgentRunEventMock.mock.calls.find(
			(call) => call[0]?.type === 'pianola.dispatched'
		)?.[0];
		expect(dispatchedEvent).not.toHaveProperty('status');
	});

	it('starts a fresh dispatch with no checks or reviews from the previous attempt', async () => {
		const previousRun: AgentRun = {
			id: 'pianola:plan-2:task-1',
			createdAt: 100,
			updatedAt: 100,
			provider: 'claude-code',
			status: 'needs_review',
			sessionId: 'agent-1-ai-tab-1',
			tabId: 'tab-1',
			artifacts: [],
			touchedFiles: [],
			checks: [{ name: 'independent-validation', status: 'failed' }],
			reviews: [{ severity: 'high', category: 'security', message: 'old issue', status: 'open' }],
		};
		getAgentRunMock.mockReturnValue(previousRun);
		findActiveRunBySessionMock.mockReturnValue(previousRun);
		readAgentRunsMock.mockReturnValue([previousRun]);
		const plan: PianolaPlan = {
			id: 'plan-2',
			title: 'Ship',
			createdAt: 100,
			tasks: [
				{ id: 'task-1', title: 'Build', prompt: 'corrected', dependsOn: [], status: 'pending' },
			],
		};
		const runningPlan: PianolaPlan = {
			...plan,
			tasks: [
				{
					...plan.tasks[0],
					status: 'running',
					agentId: 'agent-1',
					agentType: 'claude-code',
					tabId: 'tab-1',
				},
			],
		};
		vi.mocked(getPianolaPlan).mockReturnValue(plan);
		runIterationMock.mockResolvedValue({
			state: { plan: runningPlan, prevStates: { 'task-1': 'connecting' } },
			progress: { ...DONE_PROGRESS, total: 1, pending: 0, running: 1, complete: false },
			completedTaskIds: [],
			failedTaskIds: [],
			dispatchedTaskIds: ['task-1'],
			done: false,
		});

		await pianolaOrchestrate('plan-2', { once: true });

		expect(upsertAgentRunMock).toHaveBeenCalledWith(
			expect.objectContaining({ id: previousRun.id, status: 'running', checks: [], reviews: [] })
		);
		expect(appendAgentRunEventMock).toHaveBeenCalledWith(
			expect.objectContaining({ runId: previousRun.id, type: 'pianola.dispatched' })
		);
	});

	it('mirrors an engine-side needs_review task onto the run via the guarded producer (ISC-5.8)', async () => {
		// The engine routed task-1 to needs_review with a bound runId; the store's
		// run carries an open finding, so markNeedsReview must transition it.
		const reviewPlan: PianolaPlan = {
			id: 'plan-3',
			title: 'Review',
			createdAt: 100,
			tasks: [
				{
					id: 'task-1',
					title: 'Build',
					prompt: 'build it',
					dependsOn: [],
					status: 'needs_review',
					runId: 'run-nr',
				},
			],
		};
		vi.mocked(getPianolaPlan).mockReturnValue(reviewPlan);
		getAgentRunMock.mockImplementation((id: string) =>
			id === 'run-nr'
				? {
						id: 'run-nr',
						createdAt: 100,
						updatedAt: 100,
						provider: 'claude-code',
						status: 'running',
						artifacts: [],
						touchedFiles: [],
						checks: [],
						reviews: [{ severity: 'high', category: 'security', message: 'issue', status: 'open' }],
					}
				: undefined
		);
		runIterationMock.mockImplementation(async () => ({
			state: { plan: reviewPlan, prevStates: {} },
			progress: { ...DONE_PROGRESS, total: 1, complete: false },
			completedTaskIds: [],
			failedTaskIds: [],
			dispatchedTaskIds: [],
			done: true,
		}));

		await pianolaOrchestrate('plan-3', { once: true });

		expect(upsertAgentRunMock).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'run-nr', status: 'needs_review' })
		);
		expect(appendAgentRunEventMock).toHaveBeenCalledWith(
			expect.objectContaining({ runId: 'run-nr', type: 'status_change', status: 'needs_review' })
		);
	});

	it('leaves the run alone when a needs_review task has no open findings (ISC-5.8 anti)', async () => {
		const reviewPlan: PianolaPlan = {
			id: 'plan-4',
			title: 'CleanReview',
			createdAt: 100,
			tasks: [
				{
					id: 'task-1',
					title: 'Build',
					prompt: 'build it',
					dependsOn: [],
					status: 'needs_review',
					runId: 'run-clean',
				},
			],
		};
		vi.mocked(getPianolaPlan).mockReturnValue(reviewPlan);
		// Run exists but carries ZERO open findings (checks-only needs_review):
		// the guarded producer must refuse to park it in needs_review.
		getAgentRunMock.mockImplementation((id: string) =>
			id === 'run-clean'
				? {
						id: 'run-clean',
						createdAt: 100,
						updatedAt: 100,
						provider: 'claude-code',
						status: 'running',
						artifacts: [],
						touchedFiles: [],
						checks: [],
						reviews: [],
					}
				: undefined
		);
		runIterationMock.mockImplementation(async () => ({
			state: { plan: reviewPlan, prevStates: {} },
			progress: { ...DONE_PROGRESS, total: 1, complete: false },
			completedTaskIds: [],
			failedTaskIds: [],
			dispatchedTaskIds: [],
			done: true,
		}));

		await pianolaOrchestrate('plan-4', { once: true });

		expect(upsertAgentRunMock).not.toHaveBeenCalledWith(
			expect.objectContaining({ status: 'needs_review' })
		);
	});

	it('requires explicit repair permission and re-reads revocation at the CLI adapter', async () => {
		let repairs = true;
		vi.mocked(readSettingValue).mockImplementation((key) =>
			key === 'pianolaAutoFixEnabled' ? repairs : { pianola: true }
		);
		let deps: { reactiveEnabled: () => boolean } | undefined;
		runIterationMock.mockImplementation(async (state, captured) => {
			deps = captured;
			return doneResult(state);
		});
		await pianolaOrchestrate('plan-1', { once: true });
		expect(deps!.reactiveEnabled()).toBe(true);
		repairs = false;
		expect(deps!.reactiveEnabled()).toBe(false);
	});

	it('does not treat a legacy autopilot flag as explicit repair permission', async () => {
		vi.mocked(readSettingValue).mockImplementation((key) =>
			key === 'encoreFeatures' ? { pianola: true, autopilot: true } : undefined
		);
		let capturedDeps: { reactiveEnabled: () => boolean } | undefined;
		runIterationMock.mockImplementation(async (state, deps) => {
			capturedDeps = deps;
			return doneResult(state);
		});
		await pianolaOrchestrate('plan-1', { once: true });
		expect(capturedDeps!.reactiveEnabled()).toBe(false);
	});

	it('does not execute a merge when automatic repairs are explicitly enabled', async () => {
		vi.mocked(readSettingValue).mockImplementation((key) =>
			key === 'pianolaAutoFixEnabled' ? true : { pianola: true }
		);
		let capturedDeps:
			| { requestMerge: (task: unknown, ledger: unknown) => Promise<{ merged: boolean }> }
			| undefined;
		runIterationMock.mockImplementation(async (state, deps) => {
			capturedDeps = deps;
			return doneResult(state);
		});
		await pianolaOrchestrate('plan-1', { once: true });
		const result = await capturedDeps!.requestMerge(
			{ id: 'task-1', title: 'Build', prompt: 'Build a local fixture' },
			{ runId: 'run-1', checksPassed: true, openFindings: 0 }
		);
		expect(result.merged).toBe(false);
		expect(runDispatch).not.toHaveBeenCalled();
	});

	it('marks the run fixing through the producer when dispatchFix really dispatches (ISC-5.9)', async () => {
		// Autopilot on so the CLI's dispatchFix dep acts.
		vi.mocked(readSettingValue).mockImplementation((key) =>
			key === 'pianolaAutoFixEnabled' ? true : { pianola: true }
		);
		vi.mocked(runDispatch).mockResolvedValue({ success: true, tabId: 'fix-tab' } as never);
		getAgentRunMock.mockImplementation((id: string) =>
			id === 'run-fx'
				? {
						id: 'run-fx',
						createdAt: 100,
						updatedAt: 100,
						provider: 'claude-code',
						status: 'needs_review',
						artifacts: [],
						touchedFiles: [],
						checks: [],
						reviews: [{ severity: 'high', category: 'security', message: 'issue', status: 'open' }],
					}
				: undefined
		);
		// Capture the deps the CLI hands the engine, then drive dispatchFix directly.
		let capturedDeps: Record<string, unknown> | undefined;
		runIterationMock.mockImplementation(async (state: OrchestratorState, deps: unknown) => {
			capturedDeps = deps as Record<string, unknown>;
			return doneResult(state);
		});

		await pianolaOrchestrate('plan-1', { once: true });
		const dispatchFix = capturedDeps?.dispatchFix as (
			task: unknown,
			ledger: unknown
		) => Promise<{ success: boolean }>;
		expect(dispatchFix).toBeTypeOf('function');

		const res = await dispatchFix(
			{
				id: 'task-1',
				title: 'Build',
				prompt: 'p',
				dependsOn: [],
				status: 'needs_review',
				agentId: 'agent-1',
				tabId: 'tab-1',
				fixAttempts: 0,
			},
			{ runId: 'run-fx', openFindings: 1, checksPassed: false }
		);

		expect(res.success).toBe(true);
		expect(upsertAgentRunMock).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'run-fx', status: 'fixing' })
		);
		expect(appendAgentRunEventMock).toHaveBeenCalledWith(
			expect.objectContaining({
				runId: 'run-fx',
				type: 'status_change',
				status: 'fixing',
				data: expect.objectContaining({ fixAgentId: 'agent-1' }),
			})
		);
	});

	it('writes no fixing status when the fix dispatch fails (ISC-5.9 anti)', async () => {
		vi.mocked(readSettingValue).mockImplementation((key) =>
			key === 'pianolaAutoFixEnabled' ? true : { pianola: true }
		);
		vi.mocked(runDispatch).mockResolvedValue({
			success: false,
			code: 'DISPATCH_REFUSED',
			error: 'agent busy',
		} as never);
		let capturedDeps: Record<string, unknown> | undefined;
		runIterationMock.mockImplementation(async (state: OrchestratorState, deps: unknown) => {
			capturedDeps = deps as Record<string, unknown>;
			return doneResult(state);
		});

		await pianolaOrchestrate('plan-1', { once: true });
		const dispatchFix = capturedDeps?.dispatchFix as (
			task: unknown,
			ledger: unknown
		) => Promise<{ success: boolean }>;

		const res = await dispatchFix(
			{
				id: 'task-1',
				title: 'Build',
				tabId: 'tab-1',
				prompt: 'p',
				dependsOn: [],
				status: 'needs_review',
				agentId: 'agent-1',
			},
			{ runId: 'run-fx', openFindings: 1, checksPassed: false }
		);

		expect(res.success).toBe(false);
		expect(upsertAgentRunMock).not.toHaveBeenCalledWith(
			expect.objectContaining({ status: 'fixing' })
		);
	});

	it('invalidates cached history after a fix dispatch and honors explicit fresh boundary reads', async () => {
		vi.mocked(readSettingValue).mockImplementation((key) =>
			key === 'pianolaAutoFixEnabled' ? true : { pianola: true, autopilot: true }
		);
		let history = [
			{
				id: 'old',
				role: 'assistant',
				source: 'ai',
				content: 'old reply',
				timestamp: new Date(0).toISOString(),
			},
		];
		sendCommandMock.mockImplementation(async (command) =>
			command.type === 'get_session_history' ? { messages: history } : { sessions: [] }
		);
		vi.mocked(runDispatch).mockImplementation(async () => {
			history = [
				...history,
				{
					id: 'fix',
					role: 'user',
					source: 'user',
					content: 'fix request',
					timestamp: new Date(1).toISOString(),
				},
			];
			return { success: true } as never;
		});
		runIterationMock.mockImplementation(
			async (state: OrchestratorState, deps: OrchestratorDeps) => {
				const task = {
					id: 't',
					title: 'T',
					prompt: 'p',
					dependsOn: [],
					status: 'needs_review' as const,
					agentId: 'agent-1',
					tabId: 'tab-1',
				};
				expect((await deps.getRecentMessages(task)).at(-1)?.id).toBe('old');
				await deps.dispatchFix!(task, {});
				expect((await deps.getRecentMessages(task)).at(-1)?.id).toBe('fix');
				history = [
					...history,
					{
						id: 'reply',
						role: 'assistant',
						source: 'ai',
						content: 'fixed',
						timestamp: new Date(2).toISOString(),
					},
				];
				expect((await deps.getRecentMessages(task, { fresh: true })).at(-1)?.id).toBe('reply');
				return doneResult(state);
			}
		);
		await pianolaOrchestrate('plan-1', { once: true });
	});

	it('does not require runner configuration when the program disables automatic validation', async () => {
		vi.mocked(readSettingValue).mockImplementation((key) =>
			key === 'encoreFeatures' ? { pianola: true } : []
		);
		vi.mocked(getPianolaPlan).mockReturnValue({
			...PLAN,
			programId: 'program-1',
			tasks: [
				{
					id: 't',
					title: 'T',
					prompt: 'p',
					dependsOn: [],
					status: 'running',
					cwd: '/work',
					validation: { command: ['true'], target: '/work' },
				},
			],
		});
		vi.mocked(readPianolaPrograms).mockReturnValueOnce([
			{ id: 'program-1', charter: { validationRequired: false } },
		] as never);
		runIterationMock.mockImplementation(async (state: OrchestratorState) => doneResult(state));
		await pianolaOrchestrate('plan-1', { once: true });
		expect(runIterationMock).toHaveBeenCalledOnce();
	});
});

describe('resolveExistingPianolaAgentType', () => {
	it('uses the live desktop session to backfill agentType for legacy agent-bound tasks', () => {
		expect(
			resolveExistingPianolaAgentType({ agentId: 'session-1' }, [
				{
					tabId: 'tab-1',
					sessionId: 'session-1',
					agentId: 'left-bar-owner',
					toolType: 'claude-code',
					state: 'idle',
				},
			])
		).toBe('claude-code');
	});

	it('keeps the stored task agentType ahead of live-session inference', () => {
		expect(
			resolveExistingPianolaAgentType({ agentId: 'session-1', agentType: 'codex' }, [
				{
					tabId: 'tab-1',
					sessionId: 'session-1',
					agentId: 'left-bar-owner',
					toolType: 'claude-code',
					state: 'idle',
				},
			])
		).toBe('codex');
	});
});

describe('pianola validate CLI', () => {
	it.each([true, false])(
		'passes the declared trusted root to the runner (program=%s)',
		async (withProgram) => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pianola-root-'));
			const runner = path.join(dir, 'runner.cjs');
			const argvFile = path.join(dir, 'argv.txt');
			const oldExitCode = process.exitCode;
			let run: AgentRun | undefined;
			const log = vi.spyOn(console, 'log').mockImplementation(() => {});
			try {
				fs.writeFileSync(
					runner,
					'require("fs").writeFileSync(' +
						JSON.stringify(argvFile) +
						', JSON.stringify(process.argv.slice(2))); console.log(JSON.stringify({observed:true,returncode:0,stdout:"",stderr:"",timedOut:false,error:null}));'
				);
				vi.mocked(readSettingValue).mockImplementation((key) =>
					key === 'encoreFeatures' ? { pianola: true } : [process.execPath, runner]
				);
				vi.mocked(readPianolaPrograms).mockReturnValue([
					{ id: 'product', root: 'C:/approved' },
				] as never);
				vi.mocked(getPianolaPlan).mockReturnValue({
					...PLAN,
					...(withProgram ? { programId: 'product' } : {}),
					tasks: [
						{
							id: 't',
							title: 'T',
							prompt: 'p',
							dependsOn: [],
							status: 'running',
							cwd: '/standalone-root',
							validation: { command: ['true'], target: '/standalone-root/project' },
						},
					],
				});
				getAgentRunMock.mockImplementation(() => run);
				upsertAgentRunMock.mockImplementation((next: AgentRun) => {
					run = next;
					return next;
				});
				await pianolaValidate('plan-1', 't', { json: true });
				const argv = JSON.parse(fs.readFileSync(argvFile, 'utf8')) as string[];
				expect(argv[argv.indexOf('--trusted-root') + 1]).toBe(
					withProgram ? '/mnt/c/approved' : '/standalone-root'
				);
				expect(JSON.parse(log.mock.calls.at(-1)![0]).verdict).toBe('verified');
			} finally {
				process.exitCode = oldExitCode;
				log.mockRestore();
				fs.rmSync(dir, { recursive: true, force: true });
			}
		}
	);
	it('fails closed without a standalone cwd instead of using validation.target as its authority', async () => {
		const oldExitCode = process.exitCode;
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		let run: AgentRun | undefined;
		try {
			vi.mocked(readSettingValue).mockImplementation((key) =>
				key === 'encoreFeatures' ? { pianola: true } : []
			);
			vi.mocked(getPianolaPlan).mockReturnValue({
				...PLAN,
				tasks: [
					{
						id: 't',
						title: 'T',
						prompt: 'p',
						dependsOn: [],
						status: 'running',
						validation: { command: ['true'], target: '/home/dev' },
					},
				],
			});
			getAgentRunMock.mockImplementation(() => run);
			upsertAgentRunMock.mockImplementation((next: AgentRun) => {
				run = next;
				return next;
			});
			await pianolaValidate('plan-1', 't', { json: true });
			const result = JSON.parse(log.mock.calls.at(-1)![0]);
			expect(result.verdict).toBe('failed');
			expect(result.reason).toContain('trusted-root policy');
			expect(process.exitCode).toBe(2);
		} finally {
			process.exitCode = oldExitCode;
			log.mockRestore();
		}
	});
	it('executes a configured runner, replaces its check and sets verdict exit codes', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pianola-runner-'));
		const runner = path.join(dir, 'runner.cjs');
		let run: AgentRun | undefined;
		const oldExitCode = process.exitCode;
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		try {
			vi.mocked(readSettingValue).mockImplementation((key) =>
				key === 'encoreFeatures' ? { pianola: true } : [process.execPath, runner]
			);
			vi.mocked(getPianolaPlan).mockReturnValue({
				...PLAN,
				tasks: [
					{
						id: 'task-1',
						title: 'T',
						prompt: 'p',
						dependsOn: [],
						status: 'running',
						cwd: 'C:/work',
						validation: { command: ['sh', '-c', 'true'], target: 'C:\\work', artifacts: [] },
					},
				],
			});
			getAgentRunMock.mockImplementation(() => run);
			upsertAgentRunMock.mockImplementation((next: AgentRun) => {
				run = next;
				return next;
			});
			for (const [rc, verdict, exitCode] of [
				[0, 'verified', 0],
				[1, 'failed', 2],
				[127, 'unknown', 3],
			] as const) {
				fs.writeFileSync(
					runner,
					'console.log(JSON.stringify({observed:true,returncode:' +
						rc +
						',stdout:process.argv.slice(2).join(" "),stderr:' +
						(rc === 127 ? '"not found"' : '""') +
						',timedOut:false,error:null}))'
				);
				await pianolaValidate('plan-1', 'task-1', { json: true });
				expect(withPianolaPlanLock).toHaveBeenCalledWith('plan-1', expect.any(Function), {
					waitForTurn: true,
				});
				const result = JSON.parse(log.mock.lastCall![0] as string);
				expect(result.verdict).toBe(verdict);
				expect(result.runId).toBeDefined();
				expect(result.check.name).toBe('independent-validation');
				expect(result.check.status).toBe(
					verdict === 'unknown' ? 'error' : verdict === 'failed' ? 'failed' : 'passed'
				);
				expect(run?.checks).toHaveLength(1);
				expect(process.exitCode).toBe(exitCode);
			}
		} finally {
			process.exitCode = oldExitCode;
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('preserves accepted review on unchanged commit and rejects mid-validation commit changes', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pianola-validate-git-'));
		const runner = path.join(dir, 'runner.cjs');
		const repoDir = path.join(dir, 'repo');
		fs.mkdirSync(repoDir);
		execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
		execFileSync('git', ['config', 'user.email', 'test@example.com'], {
			cwd: repoDir,
			stdio: 'ignore',
		});
		execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
		fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v1\n');
		execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
		execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
		const sha1 = execFileSync('git', ['rev-parse', 'HEAD'], {
			cwd: repoDir,
			encoding: 'utf8',
		}).trim();

		let run: AgentRun | undefined = {
			id: 'pianola:plan-1:task-1',
			createdAt: 1000,
			updatedAt: 1000,
			provider: 'claude-code',
			status: 'completed',
			artifacts: [],
			touchedFiles: [],
			checks: [],
			reviews: [],
			metadata: {
				reviewRequired: true,
				reviewStatus: 'accepted',
				reviewedCommit: sha1,
			},
		};
		const oldExitCode = process.exitCode;
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		try {
			vi.mocked(readSettingValue).mockImplementation((key) =>
				key === 'encoreFeatures' ? { pianola: true } : [process.execPath, runner]
			);
			vi.mocked(getPianolaPlan).mockReturnValue({
				...PLAN,
				tasks: [
					{
						id: 'task-1',
						title: 'T',
						prompt: 'p',
						dependsOn: [],
						status: 'done',
						cwd: repoDir,
						validation: { command: ['true'], target: repoDir, artifacts: [] },
					},
				],
			});
			getAgentRunMock.mockImplementation(() => run);
			upsertAgentRunMock.mockImplementation((next: AgentRun) => {
				run = next;
				return next;
			});

			// 1. Rechecking unchanged accepted commit keeps reviewStatus=accepted, reviewedCommit=sha1, and stamps metadata.pianola
			fs.writeFileSync(
				runner,
				'console.log(JSON.stringify({observed:true,returncode:0,stdout:"ok",stderr:"",timedOut:false,error:null}))'
			);
			await pianolaValidate('plan-1', 'task-1', { json: true });
			expect(JSON.parse(log.mock.lastCall![0] as string).verdict).toBe('verified');
			expect(run?.metadata?.reviewStatus).toBe('accepted');
			expect(run?.metadata?.reviewedCommit).toBe(sha1);
			expect(run?.metadata?.pianola).toMatchObject({ planId: 'plan-1', taskId: 'task-1' });

			// 2. Concurrent merge saved while validation runs is preserved (not overwritten by stale snapshot)
			let readCount = 0;
			getAgentRunMock.mockImplementation(() => {
				readCount += 1;
				if (readCount >= 2 && run) {
					return {
						...run,
						status: 'merged',
						merge: { status: 'merged', commit: 'c'.repeat(40) },
					};
				}
				return run;
			});
			await pianolaValidate('plan-1', 'task-1', { json: true });
			expect(run?.status).toBe('merged');
			expect(run?.merge?.status).toBe('merged');
			getAgentRunMock.mockImplementation(() => run);

			// 3. If another commit lands while validation runs, refuse to stamp the later commit
			fs.writeFileSync(
				runner,
				`const fs = require('fs'); const cp = require('child_process'); ` +
					`fs.writeFileSync(${JSON.stringify(path.join(repoDir, 'b.txt'))}, 'v2\\n'); ` +
					`cp.execFileSync('git', ['add', '.'], { cwd: ${JSON.stringify(repoDir)} }); ` +
					`cp.execFileSync('git', ['commit', '-m', 'mid-run'], { cwd: ${JSON.stringify(repoDir)} }); ` +
					`console.log(JSON.stringify({observed:true,returncode:0,stdout:"ok",stderr:"",timedOut:false,error:null}));`
			);
			await pianolaValidate('plan-1', 'task-1', { json: true });
			const midRunResult = JSON.parse(log.mock.lastCall![0] as string);
			expect(midRunResult.verdict).toBe('unknown');
			expect(midRunResult.reason).toMatch(/changed during validation/i);
			expect(run?.metadata?.reviewedCommit).toBeUndefined();
			expect(run?.metadata?.reviewStatus).toBe('pending');
		} finally {
			process.exitCode = oldExitCode;
			log.mockRestore();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	it('gates saved baseline loading on --baseline and reloads baselines across captured UUID run switches', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pianola-baseline-resume-'));
		const runner = path.join(dir, 'runner.cjs');
		fs.writeFileSync(
			runner,
			'console.log(JSON.stringify({observed:true,returncode:1,stdout:"FAIL src/legacy.test.ts (10ms)",stderr:"",timedOut:false,error:null}))'
		);
		const runsById = new Map<string, AgentRun>();
		const targetKey = `task-1::${checkoutKey(dir)}::npm\0test`;
		// After dispatch, task points to a captured UUID run while the baseline lives on the plan task
		// (avoiding a synthetic running pianola:<plan>:<task> AgentRun that recovery would mark failed)
		runsById.set('captured-uuid-99', {
			id: 'captured-uuid-99',
			createdAt: 1005,
			updatedAt: 1005,
			provider: 'claude-code',
			status: 'completed',
			artifacts: [],
			touchedFiles: [],
			checks: [],
			reviews: [],
		});
		const taskWithUuid: PianolaTask = {
			id: 'task-1',
			title: 'Task 1',
			prompt: 'Do work',
			dependsOn: [],
			status: 'running',
			runId: 'captured-uuid-99',
			cwd: dir,
			validation: { command: ['npm', 'test'], target: dir },
			validationBaseline: {
				verdict: 'failed',
				failureLines: ['FAIL src/legacy.test.ts ()'],
				key: targetKey,
				capturedAt: 1000,
			},
		};
		const secondTaskSameCheckout: PianolaTask = {
			id: 'task-2',
			title: 'Task 2',
			prompt: 'Do more work',
			dependsOn: ['task-1'],
			status: 'running',
			cwd: dir,
			validation: { command: ['npm', 'test'], target: dir },
		};
		const testPlan: PianolaPlan = { ...PLAN, tasks: [taskWithUuid, secondTaskSameCheckout] };
		try {
			vi.mocked(readSettingValue).mockImplementation((key) =>
				key === 'encoreFeatures' ? { pianola: true } : [process.execPath, runner]
			);
			vi.mocked(getPianolaPlan).mockReturnValue(testPlan);
			getAgentRunMock.mockImplementation((id: string) => runsById.get(id));
			upsertAgentRunMock.mockImplementation((next: AgentRun) => {
				runsById.set(next.id, next);
				return next;
			});
			connectMock.mockResolvedValue(undefined);
			disconnectMock.mockReturnValue(undefined);

			let capturedVerdictWithoutFlag: string | undefined;
			runIterationMock.mockImplementationOnce(
				async (state: OrchestratorState, deps: OrchestratorDeps) => {
					const res = await deps.validate!(taskWithUuid);
					capturedVerdictWithoutFlag = res.verdict;
					return {
						state,
						done: true,
						dispatchedTaskIds: [],
						completedTaskIds: [],
						failedTaskIds: [],
						blockedTaskIds: [],
						progress: {
							total: 1,
							pending: 0,
							running: 1,
							done: 0,
							failed: 0,
							blocked: 0,
							skipped: 0,
						},
					};
				}
			);
			await pianolaOrchestrate('plan-1', { once: true });
			expect(capturedVerdictWithoutFlag).toBe('failed');

			let capturedVerdictWithFlag: string | undefined;
			let secondTaskVerdictWithFlag: string | undefined;
			let capturedThirdBaseline: PianolaTask['validationBaseline'];
			let revisedTaskVerdictBeforeRecapture: string | undefined;
			let revisedBaselineWithRejectedEdits: PianolaTask['validationBaseline'];
			let revisedVerdictWithRejectedEdits: string | undefined;
			let revisedBaselineAfterFixingLegacy: PianolaTask['validationBaseline'];
			let revisedVerdictReintroducingLegacy: string | undefined;
			runIterationMock.mockImplementationOnce(
				async (state: OrchestratorState, deps: OrchestratorDeps) => {
					const res = await deps.validate!(taskWithUuid);
					capturedVerdictWithFlag = res.verdict;
					const secondRes = await deps.validate!(secondTaskSameCheckout);
					secondTaskVerdictWithFlag = secondRes.verdict;
					// Capturing baseline for task-3 with --baseline returns validationBaseline without creating a synthetic running AgentRun
					const thirdTask: PianolaTask = {
						id: 'task-3',
						title: 'Task 3',
						prompt: 'Fresh task',
						dependsOn: [],
						status: 'pending',
						cwd: dir,
						validation: { command: ['npm', 'test'], target: dir },
					};
					upsertAgentRunMock.mockClear();
					capturedThirdBaseline = await deps.captureBaseline!(thirdTask);

					// Revising a needs_review task marks validationBaseline.needsRecapture=true and assigns a new runId.
					// Case A: Attempt 1 left rejected edits adding FAIL src/rejected.test.ts alongside pre-existing FAIL src/legacy.test.ts.
					// Recapture intersects against the prior baseline so rejected edits are NEVER blessed as pre-existing.
					const needsReviewPlan: PianolaPlan = {
						...testPlan,
						tasks: [{ ...taskWithUuid, status: 'needs_review' }],
					};
					const revisedPlan = revisePlanTask(
						needsReviewPlan,
						'task-1',
						'Fix the rejected regression',
						'revised-uuid-100'
					);
					const revisedTask = revisedPlan.tasks[0];
					revisedTaskVerdictBeforeRecapture = (await deps.validate!(revisedTask)).verdict;

					fs.writeFileSync(
						runner,
						'console.log(JSON.stringify({observed:true,returncode:1,stdout:"FAIL src/legacy.test.ts (10ms)\\nFAIL src/rejected.test.ts (5ms)",stderr:"",timedOut:false,error:null}))'
					);
					revisedBaselineWithRejectedEdits = await deps.captureBaseline!(revisedTask);
					revisedVerdictWithRejectedEdits = (
						await deps.validate!({
							...revisedTask,
							validationBaseline: revisedBaselineWithRejectedEdits,
						})
					).verdict;

					// Case B: Attempt 1 fixed FAIL src/legacy.test.ts (checkout is green at revision recapture).
					// Recapture narrows the baseline to verified/[] so reintroducing legacy.test.ts FAILS.
					fs.writeFileSync(
						runner,
						'console.log(JSON.stringify({observed:true,returncode:0,stdout:"all green",stderr:"",timedOut:false,error:null}))'
					);
					revisedBaselineAfterFixingLegacy = await deps.captureBaseline!(revisedTask);
					fs.writeFileSync(
						runner,
						'console.log(JSON.stringify({observed:true,returncode:1,stdout:"FAIL src/legacy.test.ts (10ms)",stderr:"",timedOut:false,error:null}))'
					);
					revisedVerdictReintroducingLegacy = (
						await deps.validate!({
							...revisedTask,
							validationBaseline: revisedBaselineAfterFixingLegacy,
						})
					).verdict;
					return {
						state,
						done: true,
						dispatchedTaskIds: [],
						completedTaskIds: [],
						failedTaskIds: [],
						blockedTaskIds: [],
						progress: {
							total: 2,
							pending: 0,
							running: 2,
							done: 0,
							failed: 0,
							blocked: 0,
							skipped: 0,
						},
					};
				}
			);
			await pianolaOrchestrate('plan-1', { once: true, baseline: true });
			expect(capturedVerdictWithFlag).toBe('verified');
			// A second task on the same checkout must NOT reuse task-1's baseline
			expect(secondTaskVerdictWithFlag).toBe('failed');
			expect(capturedThirdBaseline).toMatchObject({
				verdict: 'failed',
				failureLines: ['FAIL src/legacy.test.ts ()'],
			});
			expect(runsById.has('pianola:plan-1:task-3')).toBe(false);
			// validateTask no longer duplicates validationBaseline into AgentRun metadata
			expect(runsById.get('captured-uuid-99')?.metadata?.validationBaseline).toBeUndefined();
			// Un-recaptured revised baseline must not excuse failures
			expect(revisedTaskVerdictBeforeRecapture).toBe('failed');
			// Case A: rejected edits introduced in attempt 1 are NOT added to the baseline
			expect(revisedBaselineWithRejectedEdits).toMatchObject({
				verdict: 'failed',
				failureLines: ['FAIL src/legacy.test.ts ()'],
			});
			expect(revisedBaselineWithRejectedEdits?.needsRecapture).toBeUndefined();
			expect(revisedVerdictWithRejectedEdits).toBe('failed');
			// Case B: failures fixed in attempt 1 are dropped from the baseline so reintroducing them fails
			expect(revisedBaselineAfterFixingLegacy).toMatchObject({
				verdict: 'verified',
				failureLines: [],
			});
			expect(revisedVerdictReintroducingLegacy).toBe('failed');
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	it('binds independent review to validatedCommit and preserves merged runs in requestMerge and task-run upserts', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pianola-review-bind-'));
		const binDir = path.join(dir, 'bin');
		fs.mkdirSync(binDir);
		const fakeCodex = path.join(binDir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
		fs.writeFileSync(fakeCodex, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', {
			mode: 0o755,
		});
		const prevPath = process.env.PATH;
		process.env.PATH = `${binDir}${path.delimiter}${prevPath ?? ''}`;
		const runner = path.join(dir, 'runner.cjs');
		const repoDir = path.join(dir, 'repo');
		fs.mkdirSync(repoDir);
		execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
		execFileSync('git', ['config', 'user.email', 'test@example.com'], {
			cwd: repoDir,
			stdio: 'ignore',
		});
		execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
		fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v1\n');
		execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
		execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
		const sha1 = execFileSync('git', ['rev-parse', 'HEAD'], {
			cwd: repoDir,
			encoding: 'utf8',
		}).trim();
		fs.writeFileSync(
			runner,
			'console.log(JSON.stringify({observed:true,returncode:0,stdout:"ok",stderr:"",timedOut:false,error:null}))'
		);
		const runsById = new Map<string, AgentRun>();
		const taskWithValidation: PianolaTask = {
			id: 'task-1',
			title: 'Task 1',
			prompt: 'Safe small doc tweak',
			dependsOn: [],
			status: 'running',
			agentType: 'claude-code',
			cwd: repoDir,
			validation: { command: ['true'], target: repoDir },
		};
		const testPlan: PianolaPlan = { ...PLAN, tasks: [taskWithValidation] };
		try {
			vi.mocked(readSettingValue).mockImplementation((key) => {
				if (key === 'encoreFeatures') return { pianola: true };
				if (key === 'pianolaAutoFixEnabled') return true;
				return [process.execPath, runner];
			});
			vi.mocked(readPianolaPrograms).mockReturnValue([
				{
					id: 'prog-1',
					title: 'Program',
					root: repoDir,
					status: 'active',
					createdAt: 1000,
					charter: { validationRequired: true, maxAttempts: 3, maxConcurrent: 2 },
				} as never,
			]);
			vi.mocked(getPianolaPlan).mockReturnValue({ ...testPlan, programId: 'prog-1' });
			getAgentRunMock.mockImplementation((id: string) => runsById.get(id));
			upsertAgentRunMock.mockImplementation((next: AgentRun) => {
				runsById.set(next.id, next);
				return next;
			});
			connectMock.mockResolvedValue(undefined);
			disconnectMock.mockReturnValue(undefined);

			const riskSpy = vi.spyOn(pianolaRisk, 'rateRisk').mockReturnValueOnce('low');
			let valRes: { verdict: string; reason: string } | undefined;
			let afterValidate: AgentRun | undefined;
			let reviewVerdictAfterDrift: string | undefined;
			let reviewReasonAfterDrift: string | undefined;
			let reviewVerdictNoCheckout: string | undefined;
			let reviewReasonNoCheckout: string | undefined;
			let ensuredAgentForNoCwd: Awaited<ReturnType<OrchestratorDeps['ensureAgent']>> | undefined;
			let ensuredAgentForDefaultDir:
				| Awaited<ReturnType<OrchestratorDeps['ensureAgent']>>
				| undefined;
			let createSessionCmdForNoCwd: unknown;
			let mergeRes: { merged: boolean; error?: string } | undefined;
			let mergeUpdateCalls: AgentRun[] = [];
			sendCommandMock.mockImplementation(async (cmd: { type?: string }) => {
				if (cmd.type === 'create_session') {
					createSessionCmdForNoCwd ??= cmd;
					return { success: true, sessionId: 'worker-for-program-task' };
				}
				if (cmd.type === 'list_desktop_sessions') {
					return { sessions: [], agents: [] };
				}
				return { success: true };
			});
			runIterationMock.mockImplementationOnce(
				async (state: OrchestratorState, deps: OrchestratorDeps) => {
					// Step 0: ensureAgent for a program task omitting task.cwd creates the worker in validation.target and persists cwd
					const programTaskNoCwd: PianolaTask = { ...taskWithValidation, cwd: undefined };
					ensuredAgentForNoCwd = await deps.ensureAgent(programTaskNoCwd);

					// Step 0b: ensureAgent for a default-directory task (neither cwd nor validation) persists process.cwd() so --review can locate it
					ensuredAgentForDefaultDir = await deps.ensureAgent({
						id: 'task-default-dir',
						title: 'Default dir task',
						prompt: 'Do work in default dir',
						dependsOn: [],
						status: 'pending',
						agentType: 'claude-code',
					});

					// Step 1: validate runs on sha1 for a program task that omits task.cwd (falls back to validation.target)
					valRes = await deps.validate!(programTaskNoCwd);
					afterValidate = runsById.get('pianola:plan-1:task-1');

					// Step 2: commit sha2 between validation and review
					fs.writeFileSync(path.join(repoDir, 'b.txt'), 'unvalidated\n');
					execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
					execFileSync('git', ['commit', '-m', 'unvalidated'], {
						cwd: repoDir,
						stdio: 'ignore',
					});

					// Step 3: independent review uses the same effective checkout and refuses because HEAD != validatedCommit
					const revRes = await deps.review!(programTaskNoCwd);
					reviewVerdictAfterDrift = revRes.verdict;
					reviewReasonAfterDrift = revRes.reason;

					// Step 3b: independent review with neither cwd nor validation.target must NOT fall back to process.cwd()
					const revNoCheckout = await deps.review!({
						...taskWithValidation,
						cwd: undefined,
						validation: undefined,
					});
					reviewVerdictNoCheckout = revNoCheckout.verdict;
					reviewReasonNoCheckout = revNoCheckout.reason;

					// Step 4: simulate a concurrent merge on the run; requestMerge reaches the guarded update
					// (pianolaAutoFixEnabled=true) and must NOT overwrite status='merged' with 'skipped'
					const mergedRun: AgentRun = {
						...runsById.get('pianola:plan-1:task-1')!,
						status: 'merged',
						merge: { status: 'merged', commit: sha1 },
					};
					runsById.set('pianola:plan-1:task-1', mergedRun);
					upsertAgentRunMock.mockClear();
					mergeRes = await deps.requestMerge!(programTaskNoCwd, {
						runId: 'pianola:plan-1:task-1',
						checksPassed: true,
						openFindings: 0,
					});
					mergeUpdateCalls = upsertAgentRunMock.mock.calls.map((c) => c[0] as AgentRun);

					return {
						state,
						done: true,
						dispatchedTaskIds: [],
						completedTaskIds: ['task-1'],
						failedTaskIds: [],
						blockedTaskIds: [],
						progress: {
							total: 1,
							pending: 0,
							running: 0,
							done: 1,
							failed: 0,
							blocked: 0,
							skipped: 0,
						},
					};
				}
			);
			try {
				await pianolaOrchestrate('plan-1', { once: true, review: true, reviewers: 'codex' });
			} finally {
				riskSpy.mockRestore();
			}
			expect(createSessionCmdForNoCwd).toMatchObject({
				type: 'create_session',
				cwd: repoDir,
			});
			expect(ensuredAgentForNoCwd).toMatchObject({
				agentId: 'worker-for-program-task',
				cwd: repoDir,
			});
			expect(ensuredAgentForDefaultDir).toMatchObject({
				agentId: 'worker-for-program-task',
				cwd: process.cwd(),
			});
			expect(valRes?.verdict).toBe('verified');
			expect(afterValidate?.metadata?.validatedCommit).toBe(sha1);
			expect(afterValidate?.metadata?.reviewedCommit).toBeUndefined();
			expect(reviewVerdictAfterDrift).toBe('unavailable');
			expect(reviewReasonAfterDrift).toMatch(/does not match the commit verified by validation/i);
			expect(reviewVerdictNoCheckout).toBe('unavailable');
			expect(reviewReasonNoCheckout).toMatch(/clean git repository with a committed HEAD/i);
			expect(mergeRes?.error).toMatch(/merge path not available/i);
			expect(mergeUpdateCalls).toContainEqual(
				expect.objectContaining({
					id: 'pianola:plan-1:task-1',
					status: 'merged',
					merge: { status: 'merged', commit: sha1 },
				})
			);
			// Both requestMerge and post-iteration recordPianolaAgentRunProgress must preserve merged status & outcome
			expect(runsById.get('pianola:plan-1:task-1')?.status).toBe('merged');
			// upsertPianolaTaskRun must omit `status` from the follow-up event so it cannot overwrite a concurrent merge
			const completedEvent = appendAgentRunEventMock.mock.calls.find(
				(call) =>
					call[0]?.runId === 'pianola:plan-1:task-1' && call[0]?.type === 'pianola.completed'
			)?.[0];
			expect(completedEvent).toBeDefined();
			expect(completedEvent).not.toHaveProperty('status');
			expect(runsById.get('pianola:plan-1:task-1')?.merge?.status).toBe('merged');
		} finally {
			process.env.PATH = prevPath;
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	it('resolves root-relative artifacts to absolute sandbox paths before calling the runner', async () => {
		// Leads list artifacts the way they appear in a repo; the runner compares absolute paths.
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pianola-runner-'));
		const runner = path.join(dir, 'runner.cjs');
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const oldExitCode = process.exitCode;
		try {
			vi.mocked(readSettingValue).mockImplementation((key) =>
				key === 'encoreFeatures' ? { pianola: true } : [process.execPath, runner]
			);
			vi.mocked(getPianolaPlan).mockReturnValue({
				...PLAN,
				tasks: [
					{
						id: 'task-1',
						title: 'T',
						prompt: 'p',
						dependsOn: [],
						status: 'running',
						cwd: 'C:/Users/x/forex-go',
						validation: {
							command: ['go', 'test', './...'],
							target: 'C:\\Users\\x\\forex-go',
							artifacts: ['internal/live/service.go', '/mnt/c/Users/x/forex-go/go.mod'],
						},
					},
				],
			});
			let run: AgentRun | undefined;
			getAgentRunMock.mockImplementation(() => run);
			upsertAgentRunMock.mockImplementation((next: AgentRun) => {
				run = next;
				return next;
			});
			const argvFile = path.join(dir, 'argv.txt');
			fs.writeFileSync(
				runner,
				'require("fs").writeFileSync(' +
					JSON.stringify(argvFile) +
					', process.argv.slice(2).join(" "));' +
					'console.log(JSON.stringify({observed:true,returncode:0,stdout:"",stderr:"",timedOut:false,error:null}))'
			);
			await pianolaValidate('plan-1', 'task-1', { json: true });
			const result = JSON.parse(log.mock.lastCall![0] as string);
			expect(result.verdict).toBe('verified');
			const argv = fs.readFileSync(argvFile, 'utf8');
			expect(argv).toContain('--artifact /mnt/c/Users/x/forex-go/internal/live/service.go');
			expect(argv).toContain('--artifact /mnt/c/Users/x/forex-go/go.mod');
		} finally {
			process.exitCode = oldExitCode;
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('pianola plan set', () => {
	it('checks program exclusivity against the locked transaction snapshot', () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pianola-plan-transaction-'));
		const file = path.join(dir, 'plan.json');
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit');
		}) as never);
		const competitor: PianolaPlan = {
			...PLAN,
			id: 'competitor',
			programId: 'product',
			tasks: [{ id: 'a', title: 'A', prompt: 'p', dependsOn: [], status: 'pending' }],
		};
		let saved = [competitor];
		vi.mocked(readSettingValue).mockReturnValue({ pianola: true });
		vi.mocked(readPianolaPlans).mockReturnValue([]);
		vi.mocked(updatePianolaPlans).mockImplementationOnce((update) => (saved = update(saved)));
		fs.writeFileSync(file, JSON.stringify({ ...competitor, id: 'new' }));
		try {
			expect(() => pianolaPlanSet({ file, json: true })).toThrow('exit');
			expect(JSON.parse(log.mock.lastCall![0] as string)).toMatchObject({ success: false });
			expect(saved).toEqual([competitor]);
			expect(saved.some((plan) => plan.id === 'new')).toBe(false);
			expect(updatePianolaPlans).toHaveBeenCalled();
		} finally {
			exit.mockRestore();
			log.mockRestore();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
	it('refuses to overwrite a plan whose tasks have already started', () => {
		// A lead that reuses an earlier plan id would erase the run history and verified rows
		// hanging off it; the new outcome has to get a new id.
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pianola-plan-'));
		const file = path.join(dir, 'plan.json');
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit');
		}) as never);
		try {
			vi.mocked(readSettingValue).mockImplementation((key) =>
				key === 'encoreFeatures' ? { pianola: true } : undefined
			);
			vi.mocked(readPianolaPlans).mockReturnValue([
				{
					...PLAN,
					id: 'fx-next',
					tasks: [{ id: 'a', title: 'A', prompt: 'p', dependsOn: [], status: 'done' }],
				},
			]);
			fs.writeFileSync(
				file,
				JSON.stringify({
					id: 'fx-next',
					title: 'Second outcome',
					createdAt: 2,
					tasks: [{ id: 'b', title: 'B', prompt: 'p', dependsOn: [], status: 'pending' }],
				})
			);
			expect(() => pianolaPlanSet({ file, json: true })).toThrow('exit');
			expect(JSON.parse(log.mock.lastCall![0] as string).error).toContain('already started');
			expect(upsertPianolaPlan).not.toHaveBeenCalled();
		} finally {
			exit.mockRestore();
			log.mockRestore();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('pianola plan revise', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(readSettingValue).mockReturnValue({ pianola: true });
	});
	it('commits the correction from the transaction snapshot and preserves other plans', async () => {
		const completed = {
			id: 'done',
			title: 'Done',
			prompt: 'Done',
			status: 'done' as const,
			dependsOn: [],
			runId: 'verified',
		};
		const original: PianolaPlan = {
			...PLAN,
			tasks: [
				completed,
				{
					id: 'reviewed',
					title: 'Answer',
					prompt: 'Old prompt',
					status: 'needs_review',
					dependsOn: ['done'],
					agentId: 'engineer',
					validation: { command: ['true'], target: '/product' },
				},
			],
		};
		const other = { ...PLAN, id: 'other' };
		let saved = [original, other];
		vi.mocked(readPianolaPlans).mockReturnValue([]);
		vi.mocked(updatePianolaPlans).mockImplementationOnce((update) => (saved = update(saved)));
		await pianolaPlanRevise(PLAN.id, 'reviewed', { prompt: 'Founder correction', json: true });
		expect(saved[0]).toEqual({
			...original,
			tasks: [
				completed,
				{
					...original.tasks[1],
					prompt: 'Founder correction',
					status: 'pending',
					runId: expect.any(String),
				},
			],
		});
		expect(saved[1]).toEqual(other);
	});
	it('rejects reopening a terminal plan when another plan owns the product', async () => {
		const original: PianolaPlan = {
			...PLAN,
			programId: 'product',
			tasks: [{ id: 'failed', title: 'Failed', prompt: 'Old', dependsOn: [], status: 'failed' }],
		};
		const competitor: PianolaPlan = {
			...original,
			id: 'competitor',
			tasks: [{ ...original.tasks[0], status: 'pending' }],
		};
		let saved = [original, competitor];
		vi.mocked(updatePianolaPlans).mockImplementationOnce((update) => (saved = update(saved)));
		const exitCode = process.exitCode;
		try {
			await pianolaPlanRevise(PLAN.id, 'failed', { prompt: 'Correction', json: true });
			expect(process.exitCode).toBe(1);
			expect(saved).toEqual([original, competitor]);
		} finally {
			process.exitCode = exitCode;
		}
	});
});

describe('pianola plan skip', () => {
	it('skips a failed task through the main-process handler used by the dashboard', async () => {
		vi.mocked(readSettingValue).mockReturnValue({ pianola: true });
		const original: PianolaPlan = {
			...PLAN,
			tasks: [
				{ id: 'failed', title: 'Failed', prompt: 'Old', dependsOn: [], status: 'failed' },
				{
					id: 'dependent',
					title: 'Dependent',
					prompt: 'Later',
					dependsOn: ['failed'],
					status: 'pending',
				},
			],
		};
		const skipped: PianolaPlan = {
			...original,
			tasks: [
				{ ...original.tasks[0], status: 'skipped' },
				{ ...original.tasks[1], status: 'blocked' },
			],
		};
		sendCommandMock.mockResolvedValue({ ok: true, result: skipped });
		await pianolaPlanSkip(PLAN.id, 'failed', { json: true });
		expect(sendCommandMock).toHaveBeenCalledWith(
			{ type: 'bridge.invoke', channel: 'pianola:skip-plan-task', args: [PLAN.id, 'failed'] },
			'bridge.response',
			300000
		);
	});
});

describe.runIf(process.platform === 'win32')('real WSL oracle argument boundary', () => {
	it.for([
		{ mode: 'exec', prefix: ['--exec'] },
		{ mode: 'short exec', prefix: ['-e'] },
		{ mode: 'no shell', prefix: ['--shell-type', 'none'] },
		{ mode: 'default shell', prefix: ['--'] },
		{ mode: 'login shell', prefix: ['--shell-type', 'login', '--'] },
	])(
		'preserves quotes, whitespace, and metacharacters through $mode',
		async ({ prefix }, context) => {
			const { spawnSync } =
				await vi.importActual<typeof import('node:child_process')>('node:child_process');
			const probe = spawnSync('wsl.exe', ['--exec', 'python3', '-c', 'pass'], {
				encoding: 'utf8',
				timeout: 10000,
				windowsHide: true,
			});
			if (probe.status !== 0) context.skip(probe.stderr || 'WSL Python is unavailable');
			const expected = ["it's", '^(A|B)$', 'space with words', 'double" quote', 'Unicode café'];
			const launch = sandboxLaunchOptions('wsl.exe', expected, [
				...prefix,
				'python3',
				'-c',
				'import json,sys; print(json.dumps(sys.argv[1:]))',
			]);
			const result = spawnSync('wsl.exe', launch.args, {
				encoding: 'utf8',
				timeout: 10000,
				windowsHide: true,
				windowsVerbatimArguments: launch.windowsVerbatimArguments,
			});
			expect(result.status, result.stderr).toBe(0);
			expect(JSON.parse(result.stdout)).toEqual(expected);
		}
	);
});

describe('portable default sandbox runner', () => {
	it('names the override when the installed runner is absent', () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pianola-no-runner-'));
		try {
			expect(() => resolvePianolaSandboxRunner(dir)).toThrow('pianola.sandboxRunner');
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('reports invalid runner configuration without recording an unknown oracle verdict', async () => {
		const oldExitCode = process.exitCode;
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		try {
			vi.mocked(readSettingValue).mockImplementation((key) =>
				key === 'encoreFeatures' ? { pianola: true } : []
			);
			vi.mocked(getPianolaPlan).mockReturnValue({
				...PLAN,
				tasks: [
					{
						id: 't',
						title: 'T',
						prompt: 'p',
						dependsOn: [],
						status: 'running',
						cwd: '/work',
						validation: { command: ['true'], target: '/work' },
					},
				],
			});
			appendAgentRunEventMock.mockClear();
			await pianolaValidate('plan-1', 't', { json: true });
			const result = JSON.parse(log.mock.lastCall![0] as string);
			expect(result).toMatchObject({ success: false, code: 'PIANOLA_SANDBOX_CONFIGURATION' });
			expect(result.error).toContain('pianola.sandboxRunner');
			expect(result.verdict).toBeUndefined();
			expect(appendAgentRunEventMock).not.toHaveBeenCalled();
			expect(process.exitCode).toBe(1);
		} finally {
			process.exitCode = oldExitCode;
			log.mockRestore();
		}
	});
});

describe('sandbox launcher wall-clock ceiling', () => {
	it('kills a runner that never exits and reports an unknown observation', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pianola-hung-'));
		const runner = path.join(dir, 'runner.cjs');
		const pidFile = path.join(dir, 'pid.txt');
		const oldExitCode = process.exitCode;
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		let run: AgentRun | undefined;
		try {
			fs.writeFileSync(
				runner,
				`require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`
			);
			vi.mocked(readSettingValue).mockImplementation((key) =>
				key === 'encoreFeatures' ? { pianola: true } : [process.execPath, runner]
			);
			vi.mocked(getPianolaPlan).mockReturnValue({
				...PLAN,
				tasks: [
					{
						id: 't',
						title: 'T',
						prompt: 'p',
						dependsOn: [],
						status: 'running',
						cwd: '/work',
						validation: { command: ['true'], target: '/work', timeoutSeconds: 1 },
					},
				],
			});
			getAgentRunMock.mockImplementation(() => run);
			upsertAgentRunMock.mockImplementation((next: AgentRun) => {
				run = next;
				return next;
			});
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			const pending = pianolaValidate('plan-1', 't', { json: true });
			await vi.waitFor(() => expect(fs.existsSync(pidFile)).toBe(true));
			const pid = Number(fs.readFileSync(pidFile, 'utf8'));
			await vi.advanceTimersByTimeAsync(61_000);
			await pending;
			const result = JSON.parse(log.mock.lastCall![0] as string);
			expect(result.verdict).toBe('unknown');
			expect(result.reason).toContain('Sandbox launcher exceeded wall-clock ceiling of 61s');
			expect(result.check.status).toBe('error');
			expect(process.exitCode).toBe(3);
			vi.useRealTimers();
			await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
		} finally {
			vi.useRealTimers();
			process.exitCode = oldExitCode;
			log.mockRestore();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
});

/**
 * Grok tasks through the orchestrate CLI shell. The engine is
 * mocked, so the deps the CLI hands it are captured and driven directly.
 * A task bound to an existing Grok agent is dispatched to that agent with no
 * per-call override, so the account, model and remote target configured on
 * the agent are the ones that run; a fresh Grok session is created with the
 * Grok tool type and nothing invented (PianolaTask carries no account, model
 * or SSH field, recorded in the evidence); a refusal (unavailable, quota,
 * dispatch refusal) is returned as is with no second create and no other
 * provider; and the AgentRun lineage, the failure toast and cancellation keep
 * the Grok binding.
 */
describe('pianolaOrchestrate with Grok tasks', () => {
	let errorSpy: MockInstance;
	let logSpy: MockInstance;

	const grokTask = (overrides: Partial<PianolaTask> = {}): PianolaTask => ({
		id: 'g1',
		title: 'Grok refactor',
		prompt: 'refactor the parser',
		dependsOn: [],
		status: 'pending',
		...overrides,
	});
	const grokPlan = (tasks: PianolaTask[]): PianolaPlan => ({
		id: 'grok-plan',
		title: 'Grok work',
		createdAt: 100,
		tasks,
	});
	const session = (
		sessionId: string,
		toolType: string,
		state: 'idle' | 'busy' = 'idle'
	): DesktopSessionEntry => ({
		tabId: `${sessionId}-tab`,
		sessionId,
		agentId: `${sessionId}-owner`,
		toolType,
		state,
	});
	const desktop = (
		sessions: DesktopSessionEntry[],
		create: () => Promise<unknown> = async () => ({ success: true, sessionId: 'grok-new' })
	) => {
		sendCommandMock.mockImplementation(async (command: { type: string }) => {
			if (command.type === 'list_desktop_sessions') return { sessions };
			if (command.type === 'create_session') return create();
			return {};
		});
	};
	const capturedGrokRun = (): AgentRun => ({
		id: 'captured-grok-run',
		sessionId: 'grok-agent-1-ai-grok-tab-1',
		tabId: 'grok-tab-1',
		provider: 'grok',
		createdAt: 1,
		updatedAt: 1,
		status: 'running',
		artifacts: [],
		touchedFiles: [],
		checks: [],
		reviews: [],
	});
	const useCapturedGrokRun = (run: AgentRun) => {
		readAgentRunsMock.mockReturnValue([run]);
		getAgentRunMock.mockImplementation((id: string) => (id === run.id ? run : undefined));
	};
	const sentOfType = (type: string) =>
		sendCommandMock.mock.calls.filter(([command]) => (command as { type: string }).type === type);
	const captureDeps = async (p: PianolaPlan): Promise<OrchestratorDeps> => {
		vi.mocked(getPianolaPlan).mockReturnValue(p);
		let captured: OrchestratorDeps | undefined;
		runIterationMock.mockImplementation(
			async (state: OrchestratorState, deps: OrchestratorDeps) => {
				captured = deps;
				return doneResult(state);
			}
		);
		await pianolaOrchestrate(p.id, { once: true });
		if (!captured) throw new Error('deps were not handed to the engine');
		return captured;
	};

	beforeEach(() => {
		vi.clearAllMocks();
		({ consoleSpy: logSpy, consoleErrorSpy: errorSpy } = installCliProcessSpies({
			exitBehavior: '__exit__',
		}));
		connectMock.mockResolvedValue(undefined);
		disconnectMock.mockReturnValue(undefined);
		vi.mocked(readSettingValue).mockReturnValue({ pianola: true });
		getAgentRunMock.mockReturnValue(undefined);
		findActiveRunBySessionMock.mockReturnValue(undefined);
		upsertAgentRunMock.mockImplementation((run) => run);
		appendAgentRunEventMock.mockImplementation((event) => event);
		readAgentRunsMock.mockReturnValue([]);
		desktop([]);
	});

	it('keeps a task bound to an existing Grok agent on that agent and dispatches with no override', async () => {
		const task = grokTask({ agentId: 'grok-agent-1', agentType: 'grok', cwd: '/repo/remote' });
		const deps = await captureDeps(grokPlan([task]));
		vi.mocked(runDispatch).mockResolvedValue({ success: true, sessionId: 'grok-tab-9' } as never);

		await expect(deps.ensureAgent(task)).resolves.toEqual({
			agentId: 'grok-agent-1',
			agentType: 'grok',
		});
		await expect(deps.dispatch(task, 'grok-agent-1')).resolves.toEqual({
			success: true,
			tabId: 'grok-tab-9',
			error: undefined,
			deliveryUncertain: false,
		});
		// Placement is the only option (a new background tab, as for every
		// Pianola task): no account, model, effort or remote is forced over what
		// the Grok agent itself is configured with.
		expect(runDispatch).toHaveBeenCalledTimes(1);
		// The supervisor loop dispatches outside the per-message consult budget.
		expect(runDispatch).toHaveBeenCalledWith('grok-agent-1', 'refactor the parser', {
			newTab: true,
			background: true,
			skipConsultBudget: true,
		});
		expect(sentOfType('create_session')).toHaveLength(0);
		// Upstream lists sessions only to find the bound agent's tab; the agent
		// itself is kept, never re-chosen.
	});

	it('backfills a legacy agent-bound task as Grok from the live session and creates nothing', async () => {
		const task = grokTask({ agentId: 'grok-agent-1' });
		desktop([session('claude-1', 'claude-code'), session('grok-agent-1', 'grok')]);
		const deps = await captureDeps(grokPlan([task]));

		await expect(deps.ensureAgent(task)).resolves.toEqual({
			agentId: 'grok-agent-1',
			agentType: 'grok',
		});
		expect(sentOfType('create_session')).toHaveLength(0);
	});

	it('keeps the bound agent with no type, never another provider, when the session list is unavailable', async () => {
		const task = grokTask({ agentId: 'grok-agent-1' });
		const deps = await captureDeps(grokPlan([task]));
		sendCommandMock.mockRejectedValue(new Error('ws timeout'));

		await expect(deps.ensureAgent(task)).resolves.toEqual({ agentId: 'grok-agent-1' });
		expect(sentOfType('create_session')).toHaveLength(0);
	});

	it('creates a fresh Grok session for a task that names Grok, with nothing but name, type and cwd', async () => {
		const task = grokTask({ agentType: 'grok', cwd: '/work/grok-repo' });
		desktop([session('claude-1', 'claude-code')]);
		const deps = await captureDeps(grokPlan([task]));

		await expect(deps.ensureAgent(task)).resolves.toEqual({
			agentId: 'grok-new',
			agentType: 'grok',
		});
		const creates = sentOfType('create_session');
		expect(creates).toHaveLength(1);
		expect(creates[0]).toEqual([
			{ type: 'create_session', name: 'Grok refactor', toolType: 'grok', cwd: '/work/grok-repo' },
			'create_session_result',
		]);
		// A named provider is never re-chosen from the pool: the only session list
		// comes after the create, to find the new session's tab.
		const types = sendCommandMock.mock.calls.map(([command]) => (command as { type: string }).type);
		expect(types.indexOf('list_desktop_sessions')).toBeGreaterThan(types.indexOf('create_session'));
	});

	it('creates a Grok session from an all-Grok pool even when every Grok session is busy', async () => {
		const task = grokTask();
		desktop([session('grok-a', 'grok', 'busy'), session('grok-b', 'grok', 'busy')]);
		const deps = await captureDeps(grokPlan([task]));

		await expect(deps.ensureAgent(task)).resolves.toEqual({
			agentId: 'grok-new',
			agentType: 'grok',
			cwd: process.cwd(),
		});
		expect(sentOfType('create_session')[0][0]).toMatchObject({ toolType: 'grok' });
		expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('creating a fresh grok session'));
		expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('defaulting to'));
	});

	it('returns an unavailable or quota refusal from create_session as is, with no second create', async () => {
		const refusals = [
			'Grok CLI is not installed on this machine',
			'grok account is rate limited until 14:00',
		];
		for (const error of refusals) {
			const task = grokTask({ agentType: 'grok' });
			desktop([session('claude-1', 'claude-code')], async () => ({ success: false, error }));
			const deps = await captureDeps(grokPlan([task]));
			sendCommandMock.mockClear();

			await expect(deps.ensureAgent(task)).resolves.toEqual({ error });
			const creates = sentOfType('create_session');
			expect(creates).toHaveLength(1);
			expect(creates[0][0]).toMatchObject({ toolType: 'grok' });
		}
	});

	it('names the missing session id and propagates a lost create answer without retrying another provider', async () => {
		const task = grokTask({ agentType: 'grok' });
		desktop([], async () => ({ success: true }));
		const deps = await captureDeps(grokPlan([task]));
		await expect(deps.ensureAgent(task)).resolves.toEqual({
			error: 'create_session did not return a sessionId',
		});

		desktop([], async () => {
			throw new Error('create_session timed out');
		});
		sendCommandMock.mockClear();
		await expect(deps.ensureAgent(task)).rejects.toThrow('create_session timed out');
		expect(sentOfType('create_session')).toHaveLength(1);
	});

	it('reports a refused Grok dispatch as failed with its reason and falls back to nothing', async () => {
		const task = grokTask({ agentId: 'grok-agent-1', agentType: 'grok' });
		const deps = await captureDeps(grokPlan([task]));
		vi.mocked(runDispatch).mockResolvedValue({
			success: false,
			code: 'DISPATCH_REFUSED',
			error: 'dispatch refused: policy-denied',
		} as never);

		await expect(deps.dispatch(task, 'grok-agent-1')).resolves.toEqual({
			success: false,
			tabId: undefined,
			error: 'dispatch refused: policy-denied',
			deliveryUncertain: false,
		});
		expect(runDispatch).toHaveBeenCalledTimes(1);
		expect(sentOfType('create_session')).toHaveLength(0);
	});

	it('records a dispatched Grok task, then its failure, on one AgentRun with the Grok provider', async () => {
		const running = grokTask({
			status: 'running',
			agentId: 'grok-agent-1',
			agentType: 'grok',
			tabId: 'grok-tab-1',
			cwd: '/repo',
		});
		const failed: PianolaTask = {
			...running,
			status: 'failed',
			error: 'agent entered error state',
			runId: 'captured-grok-run',
		};
		useCapturedGrokRun(capturedGrokRun());
		const p = grokPlan([grokTask()]);
		vi.mocked(getPianolaPlan).mockReturnValue(p);
		let calls = 0;
		runIterationMock.mockImplementation(async () => {
			calls += 1;
			const first = calls === 1;
			return {
				state: { plan: grokPlan([first ? running : failed]), prevStates: {} },
				progress: { ...DONE_PROGRESS, total: 1, complete: !first },
				completedTaskIds: [],
				failedTaskIds: first ? [] : ['g1'],
				dispatchedTaskIds: first ? ['g1'] : [],
				done: !first,
			};
		});

		await pianolaOrchestrate('grok-plan', { interval: '1' });

		const runId = 'captured-grok-run';
		expect(upsertAgentRunMock).toHaveBeenCalledWith(
			expect.objectContaining({
				id: runId,
				provider: 'grok',
				status: 'running',
				agentId: 'grok-agent-1',
				sessionId: 'grok-agent-1-ai-grok-tab-1',
				tabId: 'grok-tab-1',
				cwd: '/repo',
				source: 'pianola:grok-plan',
				metadata: { pianola: { planId: 'grok-plan', taskId: 'g1', taskStatus: 'running' } },
			})
		);
		expect(upsertAgentRunMock).toHaveBeenCalledWith(
			expect.objectContaining({ id: runId, provider: 'grok', status: 'failed' })
		);
		expect(appendAgentRunEventMock).toHaveBeenCalledWith(
			expect.objectContaining({
				runId,
				type: 'pianola.failed',
				data: { planId: 'grok-plan', taskId: 'g1' },
			})
		);
		const failedEvent = appendAgentRunEventMock.mock.calls.find(
			(call) => call[0]?.runId === runId && call[0]?.type === 'pianola.failed'
		)?.[0];
		expect(failedEvent).not.toHaveProperty('status');
	});

	it('binds a Grok task to the run the desktop captured for its session', async () => {
		const running = grokTask({
			status: 'running',
			agentId: 'grok-agent-1',
			agentType: 'grok',
			tabId: 'grok-tab-1',
		});
		useCapturedGrokRun(capturedGrokRun());
		vi.mocked(getPianolaPlan).mockReturnValue(grokPlan([grokTask()]));
		runIterationMock.mockResolvedValue({
			state: { plan: grokPlan([running]), prevStates: {} },
			progress: { ...DONE_PROGRESS, total: 1, running: 1, complete: false },
			completedTaskIds: [],
			failedTaskIds: [],
			dispatchedTaskIds: ['g1'],
			done: false,
		});

		await pianolaOrchestrate('grok-plan', { once: true });

		expect(upsertAgentRunMock).toHaveBeenCalledWith(
			expect.objectContaining({
				id: 'captured-grok-run',
				provider: 'grok',
				agentId: 'grok-agent-1',
			})
		);
		expect(upsertAgentRunMock).not.toHaveBeenCalledWith(
			expect.objectContaining({ id: 'pianola:grok-plan:g1' })
		);
	});

	it('raises the failure toast on the Grok agent and tab that failed', async () => {
		const failed = grokTask({
			status: 'failed',
			agentId: 'grok-agent-1',
			agentType: 'grok',
			tabId: 'grok-tab-1',
		});
		const deps = await captureDeps(grokPlan([failed]));
		await deps.notify?.({ kind: 'task_failed', task: failed });

		expect(sendCommandMock).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'notify_toast',
				message: 'Task failed: Grok refactor',
				color: 'red',
				sessionId: 'grok-agent-1',
				tabId: 'grok-tab-1',
				clickAction: { kind: 'jump-session', sessionId: 'grok-agent-1', tabId: 'grok-tab-1' },
			}),
			'notify_toast_result'
		);
	});

	it('stops a Grok plan on SIGINT after the current tick and disconnects', async () => {
		const onSpy = vi.spyOn(process, 'on');
		const offSpy = vi.spyOn(process, 'off');
		vi.mocked(getPianolaPlan).mockReturnValue(grokPlan([grokTask()]));
		let calls = 0;
		runIterationMock.mockImplementation(async (state: OrchestratorState) => {
			calls += 1;
			if (calls > 1) return doneResult(state);
			const sigint = onSpy.mock.calls.find(([event]) => event === 'SIGINT')?.[1] as () => void;
			sigint();
			return { ...doneResult(state), done: false, progress: { ...DONE_PROGRESS, complete: false } };
		});

		await pianolaOrchestrate('grok-plan', { interval: '1' });

		expect(runIterationMock).toHaveBeenCalledTimes(1);
		expect(disconnectMock).toHaveBeenCalledTimes(1);
		const handler = onSpy.mock.calls.find(([event]) => event === 'SIGINT')?.[1];
		expect(offSpy).toHaveBeenCalledWith('SIGINT', handler);
	});

	it('stops a Grok plan when Pianola is switched off between ticks', async () => {
		let consent = true;
		vi.mocked(readSettingValue).mockImplementation(() => ({ pianola: consent }));
		vi.mocked(getPianolaPlan).mockReturnValue(grokPlan([grokTask()]));
		runIterationMock.mockImplementation(async (state: OrchestratorState) => {
			consent = false;
			return { ...doneResult(state), done: false, progress: { ...DONE_PROGRESS, complete: false } };
		});

		await pianolaOrchestrate('grok-plan', { interval: '1' });

		expect(runIterationMock).toHaveBeenCalledTimes(1);
		expect(errorSpy).toHaveBeenCalledWith('[orchestrator] Pianola disabled in Settings; stopping.');
		expect(disconnectMock).toHaveBeenCalledTimes(1);
	});
});

describe('choosePianolaToolType with Grok in the pool', () => {
	const t = (overrides: Partial<PianolaTask> = {}): PianolaTask => ({
		id: 'x',
		title: 'X',
		prompt: 'p',
		dependsOn: [],
		status: 'pending',
		...overrides,
	});
	const s = (sessionId: string, toolType: string, state: 'idle' | 'busy' = 'idle') => ({
		tabId: `${sessionId}-tab`,
		sessionId,
		agentId: sessionId,
		toolType,
		state,
	});

	it('chooses Grok from an idle all-Grok pool with no note', () => {
		expect(choosePianolaToolType(t(), [s('g1', 'grok')], [])).toEqual({ toolType: 'grok' });
	});

	it('counts running and fixing Grok tasks as load and picks the less-loaded sibling', () => {
		const pool = [s('g1', 'grok'), s('c1', 'claude-code')];
		const claudeRunning = [
			t({ id: 'c', status: 'running', agentType: 'claude-code' }),
			t({ id: 'd', status: 'done', agentType: 'claude-code' }),
		];
		// Grok idle, Claude carrying one: Grok is the less-loaded type.
		expect(choosePianolaToolType(t(), pool, claudeRunning)).toEqual({ toolType: 'grok' });
		// A Grok task in fixing holds a Grok agent: one each, the tie breaks by
		// tool type id, deterministic.
		const grokFixing = [...claudeRunning, t({ id: 'b', status: 'fixing', agentType: 'grok' })];
		expect(choosePianolaToolType(t(), pool, grokFixing)).toEqual({ toolType: 'claude-code' });
		const grokRunning = [...claudeRunning, t({ id: 'a', status: 'running', agentType: 'grok' })];
		expect(choosePianolaToolType(t(), pool, grokRunning)).toEqual({ toolType: 'claude-code' });
		const grokFinished = [...claudeRunning, t({ id: 'e', status: 'done', agentType: 'grok' })];
		expect(choosePianolaToolType(t(), pool, grokFinished)).toEqual({ toolType: 'grok' });
	});

	it('keeps Grok when its only sibling type is fully busy and Grok has a free session', () => {
		const pool = [s('g1', 'grok', 'busy'), s('g2', 'grok'), s('c1', 'claude-code', 'busy')];
		expect(choosePianolaToolType(t(), pool, [])).toEqual({ toolType: 'grok' });
	});

	it('defaults to the cold-start provider only on an empty pool', () => {
		const choice = choosePianolaToolType(t({ id: 'cold' }), [], []);
		expect(choice.toolType).toBe(PIANOLA_COLD_START_TOOL_TYPE);
		expect(choice.note).toContain('no candidate agents');
		expect(choice.note).toContain(`defaulting to ${PIANOLA_COLD_START_TOOL_TYPE}`);
	});
});

describe('worktree isolation, provider compatibility, and validation rebasing', () => {
	it('detects same-iteration checkout claims for parallel pending tasks', () => {
		const tasks: PianolaTask[] = [
			{ id: 't1', title: 'T1', prompt: 'p1', dependsOn: [], status: 'pending', cwd: '/repo/app' },
			{ id: 't2', title: 'T2', prompt: 'p2', dependsOn: [], status: 'pending', cwd: '/repo/app' },
		];
		const claimed = new Map<string, string>();
		expect(siblingUsesCheckout(tasks, claimed, 't1', '/repo/app')).toBe(false);

		// Once t1 claims /repo/app in the same iteration, t2 sees the collision immediately.
		claimed.set(checkoutKey('/repo/app'), 't1');
		expect(siblingUsesCheckout(tasks, claimed, 't2', '/repo/app')).toBe(true);
		expect(siblingUsesCheckout(tasks, claimed, 't1', '/repo/app')).toBe(false);
	});

	it('only selects a worktree parent whose root provider matches the task toolType', () => {
		const owners = [
			{
				id: 'claude-root',
				cwd: '/repo/app',
				parentSessionId: null,
				isPianola: false,
				remote: false,
			},
			{
				id: 'codex-root',
				cwd: '/repo/app',
				parentSessionId: null,
				isPianola: false,
				remote: false,
			},
		];
		const desktopSessions = [
			{ agentId: 'claude-root', toolType: 'claude-code' },
			{ agentId: 'codex-root', toolType: 'codex' },
		];

		expect(resolveWorktreeParentOwner(owners, desktopSessions, [], '/repo/app', 'codex')?.id).toBe(
			'codex-root'
		);
		expect(
			resolveWorktreeParentOwner(owners, desktopSessions, [], '/repo/app', 'grok')
		).toBeUndefined();

		// When a child session is passed, provider matching checks its root parent.
		const nestedOwners = [
			{
				id: 'claude-root',
				cwd: '/repo/other',
				parentSessionId: null,
				isPianola: false,
				remote: false,
			},
			{
				id: 'child-wt',
				cwd: '/repo/app',
				parentSessionId: 'claude-root',
				isPianola: false,
				remote: false,
			},
		];
		expect(
			resolveWorktreeParentOwner(
				nestedOwners,
				[
					{ agentId: 'claude-root', toolType: 'claude-code' },
					{ agentId: 'child-wt', toolType: 'codex' },
				],
				[],
				'/repo/app',
				'codex'
			)
		).toBeUndefined();
	});

	it('rebases validation target and absolute artifacts from original checkout into worktree', () => {
		const original = path.resolve('/repo/app');
		const worktree = path.resolve('/repo/worktrees/pianola-t2');
		const rebased = rebaseTaskValidationForWorktree(
			{
				command: ['npm', 'test'],
				target: path.join(original, 'packages', 'api'),
				artifacts: [path.join(original, 'packages', 'api', 'report.json'), 'relative.log'],
			},
			original,
			worktree
		);
		expect(rebased).toEqual({
			command: ['npm', 'test'],
			target: path.join(worktree, 'packages', 'api'),
			artifacts: [path.join(worktree, 'packages', 'api', 'report.json'), 'relative.log'],
		});
	});

	it('trusts a verified worktree child checkout for program validation while blocking forged cwds', () => {
		const programRoot = path.resolve('/repo/app');
		const worktreePath = path.resolve('/repo/worktrees/pianola-t2');
		const programs = [{ id: 'prog-1', root: programRoot }];
		const owners = [
			{ id: 'parent-1', cwd: programRoot, parentSessionId: null },
			{ id: 'wt-1', cwd: worktreePath, parentSessionId: 'parent-1' },
		];

		expect(
			resolveValidationTrustedRoot(
				{ programId: 'prog-1' },
				{ agentId: 'wt-1', cwd: worktreePath },
				programs,
				owners
			)
		).toBe(worktreePath);

		// A task claiming an arbitrary cwd without a verified parent in programRoot stays pinned to programRoot.
		expect(
			resolveValidationTrustedRoot(
				{ programId: 'prog-1' },
				{ agentId: 'rogue', cwd: path.resolve('/etc') },
				programs,
				owners
			)
		).toBe(programRoot);
	});
});
