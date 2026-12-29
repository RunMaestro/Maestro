/**
 * The runtime's turn runner for Auto Run: one process per task, iteration, synopsis, or handoff.
 *
 * The engine (`autorun/run-playbook.ts`, `run-goal.ts`) decides what to ask and what the answer
 * means; this starts the agent. It is the same path a chat turn takes, with an Auto Run's
 * differences (`spawnAgentForSession`, `assembleAutoRunTurn`):
 *
 * | Step | Piece |
 * | --- | --- |
 * | Read what the turn needs | `loadTurnContext` |
 * | Decide arguments and environment | `assembleAutoRunTurn` (no tab, no nudge, always writes, `querySource: auto`) |
 * | Start, stream, stop | `runAgentTurn`, under the desktop's batch id `<agentId>-batch-<ts>` |
 * | Be seen as busy | the process registry, as `(agentId, 'autorun')` |
 * | Notice a hung agent | `createIdleWatchdog` (AE11) |
 * | Count the work | one `query_events` row, `source: 'auto'` (AE12) |
 *
 * A run does not write a transcript: it has no tab, and its record is History.
 *
 * What the watchdog does is the desktop's: a turn silent for `autoRunInactivityTimeoutMin`, or
 * running past `autoRunMaxTaskDurationMin`, is killed and comes back `crashed` with an
 * `errorKind`, so the stall guard trips at once instead of after three more dispatches. A
 * watchdog kill is not an operator stop, which is why it never reads as `interrupted`.
 *
 * A turn sent with an effort the provider refuses is run once more without it, as the CLI's
 * `spawnAgent` and the desktop's `spawnAgentForSession` do. The effort an Auto Run sends usually
 * came off Maestro's static ladder (a document hint, the synopsis pin), and a provider can retire
 * a rung without notice: failing every task on a value nobody typed is the wrong outcome. The
 * refusal is noted (by `runAgentTurn`), so later turns stop asking for the value. A turn that
 * ran on Grok is never retried: the request proves no automatic-hint provenance and clearing the
 * effort validates no distinct fallback for the selected model, account, host and version (the
 * agent's own value may be the refused one, or an explicit choice), so its first failure stands,
 * as in the CLI's `spawnAgent` and the context groomer.
 */

import { modelDeclinedEvent } from '../stats/refusal-event-insert';
import { getClaudeTokenSourceFields, type ClaudeTokenSourceFields } from '../../claudeTokenMode';
import { usageStatsToTurnFields } from '../../turnUsageLedger';
import type { UsageStats } from '../../types';
import { getAgentDisplayName } from '../../agentMetadata';
import type { TurnRefusal } from '../../modelRefusal';
import { refusalLaunchSettings } from '../../refusalSideStep';
import { generateUUID } from '../../uuid';
import {
	createUnattendedSideStep,
	runSideSteppedTurn,
	type UnattendedSideStep,
} from '../refusal/unattended';
import type { AgentRepository } from '../agents/repository';
import type { NativeSessionBinding } from '../agents/providerSwap';
import type { AutoRunTurnResult, AutoRunTurnRequest } from '../autorun/engine-types';
import { createIdleWatchdog } from '../control/idle-watchdog';
import { logger } from '../host';
import { toolActivityState } from '../../toolActivityLabel';
import { createOutputParser } from '../parsers/parser-factory';
import type { AgentRunRequest } from '../client/agent-run';
import type { TurnToolCall } from '../client/types';
import type { MaestroPaths } from '../paths/resolve';
import { readSettingsStore } from '../store/read-stores';
import { sshRecordOf } from '../agents/rules';
import {
	assembleAutoRunTurn,
	assembleHelperTurn,
	assembleSideQuestionTurn,
} from '../turns/assemble';
import { loadTurnContext } from '../turns/context';
import { describeCrash } from '../turns/record-turn';
import { toTurnAgent } from '../turns/records';
import { effortRefusalOf, runAgentTurn } from '../turns/run-agent-turn';
import type { StatsRecorder } from '../turns/stats';
import { createTurnEventMapper } from '../turns/turn-events';
import type { ProcessRegistry } from './processes';
import { createSshRemoteStore } from './ssh-store';
import type { RuntimeTurnDeps, RuntimeTurnOptions } from './turns';

const LOG_CONTEXT = '[AutoRunTurns]';

/** The registry tab id an Auto Run's process is filed under: the run has no tab of its own. */
export const AUTORUN_PROCESS_TAB_ID = 'autorun';

/** The desktop's defaults (`settingsStore`): four hours of silence, eight hours in all. 0 turns one off. */
const DEFAULT_INACTIVITY_TIMEOUT_MIN = 240;
const DEFAULT_MAX_TASK_DURATION_MIN = 480;
/** The longest delay `setTimeout` takes. An idle budget of "never" is this. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * What a run's process says while it works, folded by `reduceAutoRun` into the output tail and
 * totals. Reasoning and tool calls also reach a client's Thought Stream.
 */
export type AutoRunStreamEvent =
	| { kind: 'output'; processId: string; text: string }
	| { kind: 'usage'; processId: string; usage: UsageStats }
	| { kind: 'thinking'; processId: string; text: string }
	| {
			kind: 'tool';
			processId: string;
			toolName: string;
			state?: unknown;
			toolCallId?: string;
	  };

/**
 * A tool call in the desktop's own `process:tool-execution` state shape (`{ status, input }`).
 * A provider's own state already has it; a call announced in an assistant message carries only its
 * raw arguments, which go under `input` so the call's line still names its file or command.
 */
export function toolStateOf(tool: TurnToolCall): Record<string, unknown> {
	const detail = tool.detail;
	if (
		typeof detail === 'object' &&
		detail !== null &&
		!Array.isArray(detail) &&
		('status' in detail || 'input' in detail)
	) {
		return detail as Record<string, unknown>;
	}
	return { status: tool.status, ...(detail !== undefined ? { input: detail } : {}) };
}

export interface AutoRunTurnRunnerOptions {
	agentId: string;
	paths: MaestroPaths;
	repository: Pick<AgentRepository, 'getAgent'> & Partial<Pick<AgentRepository, 'writeRefusal'>>;
	registry: ProcessRegistry;
	statsRecorder: Pick<StatsRecorder, 'recordQuery' | 'recordRefusal' | 'settleRefusal'>;
	/** What the host told the runtime about prompts, the CLI script, and maestro-p. */
	host: RuntimeTurnOptions;
	deps: Pick<RuntimeTurnDeps, 'runAgentTurn' | 'probeBinary' | 'readGitBranch' | 'now'>;
	/** The run's live output and usage, for the progress stream. */
	onStream(event: AutoRunStreamEvent): void;
	/**
	 * The registry slot the turn's process is filed under. Default `AUTORUN_PROCESS_TAB_ID`; a
	 * tab's `/history` synopsis uses its own slot beside the tab (`synopsisProcessSlot`).
	 */
	processTabId?: string;
	/**
	 * The ownership of the tab session a turn resumes (a synopsis resumes a tab's): a Grok resume
	 * is refused without it, as a chat turn's would be (`runAgentTurn`).
	 */
	retainedNativeSessionBinding?: NativeSessionBinding;
	/**
	 * Each turn is a `/btw` side question (`runtime/side-questions.ts`): `request.prompt` is the
	 * question, assembled by `assembleSideQuestionTurn` as a read-only throwaway fork with tools
	 * off. Claude runs `claude --print` whatever its token source (maestro-p tails the transcript
	 * it resumed, which a fork never writes), and no usage row is written, as the desktop's
	 * `sideQuestion:ask` writes none.
	 */
	sideQuestion?: boolean;
	/**
	 * Each turn answers one question for Maestro itself (`runtime/helper-models.ts`): the prompt goes
	 * alone, read-only, with tools off, and writes no usage row, as the desktop's one-shot turns do.
	 */
	helper?: boolean;
	/**
	 * Each turn is an agent run another machine asked for (`runtime/agent-runs.ts`): it has the
	 * permission and images that machine sent, and no usage row, since the asker records the run.
	 */
	agentRun?: Pick<AgentRunRequest, 'permissionMode' | 'querySource' | 'images'>;
}

export interface AutoRunTurnRunner {
	run(request: AutoRunTurnRequest): Promise<AutoRunTurnResult>;
}

function minutesSetting(value: unknown, fallback: number): number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** The watchdog's two budgets in ms, read fresh so a change in the desktop applies to the next turn. */
function watchdogLimits(paths: Pick<MaestroPaths, 'settingsFile'>): {
	idleMs: number;
	maxMs: number;
} {
	const read = readSettingsStore(paths.settingsFile);
	const data = read.status === 'ok' ? read.data : {};
	const idle = minutesSetting(data.autoRunInactivityTimeoutMin, DEFAULT_INACTIVITY_TIMEOUT_MIN);
	const max = minutesSetting(data.autoRunMaxTaskDurationMin, DEFAULT_MAX_TASK_DURATION_MIN);
	return { idleMs: idle * 60_000, maxMs: max * 60_000 };
}

const failure = (error: string): AutoRunTurnResult => ({ success: false, error });

/** One attempt's result, and whether it failed on a refused effort it may retry without. */
interface AutoRunAttempt {
	result: AutoRunTurnResult;
	effortRefused: boolean;
	refusal?: TurnRefusal;
}

const attempt = (result: AutoRunTurnResult): AutoRunAttempt => ({ result, effortRefused: false });

export function createAutoRunTurnRunner(options: AutoRunTurnRunnerOptions): AutoRunTurnRunner {
	const { agentId, paths, repository, registry, statsRecorder, host, deps } = options;
	const sshStore = createSshRemoteStore(paths);
	const startTurn = deps.runAgentTurn ?? runAgentTurn;

	/** The steps after a refusal, for a turn that is the agent's own work. */
	function planSideStep(request: AutoRunTurnRequest): UnattendedSideStep | null {
		const record = repository.getAgent(agentId);
		if (!record || options.sideQuestion || options.helper) return null;
		const provider = record.toolType as string;
		return createUnattendedSideStep({
			read: (key) => {
				const settings = readSettingsStore(paths.settingsFile);
				return settings.status === 'ok'
					? (settings.data as Record<string, unknown>)[key]
					: undefined;
			},
			turn: {
				provider,
				model: request.model ?? (record.customModel as string | undefined),
				runOn: record.runOn,
			},
			prompt: request.prompt,
			resumeSessionId: request.resumeSessionId,
			where: { surface: options.agentRun ? 'agent-run' : 'auto-run', agentId },
			cannotRun: (target) => {
				if (target.runOn.type === 'source') return 'This host cannot run a turn on a model source.';
				return target.provider === provider
					? null
					: `This host keeps the turn on ${getAgentDisplayName(provider)}.`;
			},
			recordOutcome: (id, outcome) => void statsRecorder.settleRefusal(id, outcome),
		});
	}

	async function run(request: AutoRunTurnRequest): Promise<AutoRunTurnResult> {
		const { result } = await runSideSteppedTurn(
			planSideStep(request),
			(step) => {
				if (!step) return runWithEffortRetry(request);
				const settings =
					step.target &&
					refusalLaunchSettings(step.target, {
						provider: step.target.provider,
						effort: request.effort,
					});
				return runWithEffortRetry(
					{
						...request,
						prompt: step.prompt,
						resumeSessionId: step.resumeSessionId,
						...(settings && { model: settings.customModel, effort: settings.customEffort }),
					},
					step.disableProviderFallback
				);
			},
			({ result: ended, refusal }) => ({
				refusal,
				succeeded: ended.success,
				stopped: ended.outcome === 'interrupted' || request.signal?.aborted === true,
				sessionId: ended.agentSessionId,
			})
		);
		return result;
	}

	async function runWithEffortRetry(
		request: AutoRunTurnRequest,
		disableRefusalFallback = false
	): Promise<AutoRunAttempt> {
		const first = await runOnce(request, disableRefusalFallback);
		// Only a turn that sent an effort retries, so a refusal of the agent's own configured
		// effort cannot loop. A run stopped meanwhile is not started again.
		if (first.result.success || !request.effort || !first.effortRefused) return first;
		if (request.signal?.aborted) return first;
		logger.warn(
			`The provider refused effort "${request.effort}"; running the turn again at the agent's own effort`,
			LOG_CONTEXT,
			{ agentId }
		);
		return runOnce({ ...request, effort: undefined }, disableRefusalFallback);
	}

	async function runOnce(
		request: AutoRunTurnRequest,
		disableRefusalFallback: boolean
	): Promise<AutoRunAttempt> {
		const record = repository.getAgent(agentId);
		const agent = record ? toTurnAgent(record) : undefined;
		if (!record || !agent)
			return attempt(failure('The agent is gone or has no working directory to run in.'));

		const loaded = await loadTurnContext(agent, {
			paths,
			...(host.bundledPromptsDir ? { bundledPromptsDir: host.bundledPromptsDir } : {}),
			...(host.moduleDirectory ? { moduleDirectory: host.moduleDirectory } : {}),
			...(host.maestroCliPath ? { maestroCliPath: host.maestroCliPath } : {}),
			...(deps.probeBinary ? { probeBinary: deps.probeBinary } : {}),
			...(deps.readGitBranch ? { readGitBranch: deps.readGitBranch } : {}),
			now: () => new Date(deps.now()),
		});
		if (!loaded.ok) return attempt(failure(loaded.message));

		const input = {
			resumeSessionId: request.resumeSessionId,
			model: request.model,
			effort: request.effort,
		};
		const assembled = options.sideQuestion
			? assembleSideQuestionTurn(
					agent,
					{
						...input,
						cyberAccessProgram: request.cyberAccessProgram,
						question: request.prompt,
					},
					loaded.context
				)
			: options.helper
				? assembleHelperTurn(agent, { ...input, prompt: request.prompt }, loaded.context)
				: assembleAutoRunTurn(
						agent,
						{ ...input, ...options.agentRun, prompt: request.prompt },
						loaded.context
					);
		if (!assembled.ok) return attempt(failure(assembled.message));
		const turn = assembled.turn;
		const provider = turn.settings.provider;

		// Nothing starts once the turn was stopped, or the host stopped being the data directory's
		// writer (shutdown, fencing): the process would outlive the lock it was started under.
		if (request.signal?.aborted) return attempt(failure('The turn was stopped before it started.'));
		const fenced = repository.writeRefusal?.();
		if (fenced) return attempt(failure(fenced));
		const sessionId = `${agentId}-batch-${deps.now()}`;
		const started = await startTurn(turn, {
			sessionId,
			sshStore,
			...(options.sideQuestion
				? {}
				: { claudeTokenSource: getClaudeTokenSourceFields(record as ClaudeTokenSourceFields) }),
			maestroPBinPath: host.maestroPBinPath ?? null,
			...(options.agentRun || options.helper ? { unattended: true } : {}),
			...(request.signal ? { signal: request.signal } : {}),
			...(disableRefusalFallback ? { disableRefusalFallback } : {}),
			...(host.grokLaunchScope ? { grokLaunchScope: host.grokLaunchScope } : {}),
			...(options.retainedNativeSessionBinding
				? { retainedNativeSessionBinding: structuredClone(options.retainedNativeSessionBinding) }
				: {}),
		});
		if (!started.ok) return attempt(failure(started.message));
		const process = started.run;
		const startedAt = deps.now();

		// The watchdog is the run's own: one budget for silence, one for the whole turn. A turn it
		// gives up on is killed, and the result says why (the stall guard reads that).
		let watchdogKind: 'watchdog-stalled' | 'watchdog-timeout' | undefined;
		const limits = watchdogLimits(paths);
		const watchdog =
			limits.idleMs > 0 || limits.maxMs > 0
				? createIdleWatchdog({
						idleMs: limits.idleMs > 0 ? Math.min(limits.idleMs, MAX_TIMER_MS) : MAX_TIMER_MS,
						...(limits.maxMs > 0 ? { maxMs: Math.min(limits.maxMs, MAX_TIMER_MS) } : {}),
						onIdle: () => {
							watchdogKind = 'watchdog-stalled';
							process.terminate();
						},
						onMax: () => {
							watchdogKind = 'watchdog-timeout';
							process.terminate();
						},
					})
				: undefined;

		const mapper = createTurnEventMapper({
			agentId: provider,
			parser: createOutputParser(provider) ?? undefined,
			resumedSessionId: turn.resumeSessionId,
			now: deps.now,
		});

		const finished = (async () => {
			try {
				for await (const parsed of process.events) {
					watchdog?.touch();
					for (const event of mapper.map(parsed)) {
						if (event.kind === 'text') {
							options.onStream({ kind: 'output', processId: sessionId, text: event.text });
						} else if (event.kind === 'usage') {
							options.onStream({ kind: 'usage', processId: sessionId, usage: event.usage });
						} else if (event.kind === 'thinking') {
							options.onStream({ kind: 'thinking', processId: sessionId, text: event.text });
						} else if (event.kind === 'tool') {
							options.onStream({
								kind: 'tool',
								processId: sessionId,
								toolName: event.tool.name,
								// What the Thought Stream reads, never the tool's output.
								state: toolActivityState(toolStateOf(event.tool)),
								...(event.tool.id ? { toolCallId: event.tool.id } : {}),
							});
						}
					}
				}
			} catch (error) {
				logger.warn(
					`Reading an Auto Run turn's events failed: ${error instanceof Error ? error.message : String(error)}`,
					LOG_CONTEXT
				);
			}
			const completed = await process.result;
			watchdog?.disarm();
			return completed;
		})();

		registry.register(agentId, options.processTabId ?? AUTORUN_PROCESS_TAB_ID, {
			interrupt: () => process.interrupt(),
			terminate: () => process.terminate(),
			terminateNow: () => process.terminateNow(),
			done: finished,
		});
		const completed = await finished;
		const endedAt = deps.now();
		// Named here, so that what becomes of the refusal can be recorded on its row.
		const refusal = completed.refusal && {
			...completed.refusal,
			refusal: { ...completed.refusal.refusal, eventId: generateUUID() },
		};

		// The usage row the desktop writes for every turn it spawns, marked as automation.
		if (!options.sideQuestion && !options.agentRun && !options.helper) {
			await statsRecorder.recordQuery({
				sessionId: agentId,
				agentType: provider,
				source: 'auto',
				startTime: startedAt,
				duration: endedAt - startedAt,
				projectPath: agent.cwd,
				isRemote: sshRecordOf(record.sessionSshRemoteConfig)?.enabled === true,
				isWorktree: typeof record.parentSessionId === 'string' && record.parentSessionId !== '',
				...usageStatsToTurnFields(completed.usage),
			});
			if (refusal) {
				await statsRecorder.recordRefusal(
					modelDeclinedEvent(refusal, {
						sessionId: agentId,
						agentType: provider,
						// A summary too: its turn is in the row above, so its refusal belongs to the same rate.
						surface: 'auto-run',
						turnStartedAt: startedAt,
					})
				);
			}
		}

		const finishedWell =
			completed.outcome === 'completed' || completed.outcome === 'completed-with-warning';
		const common = {
			...(completed.answerText ? { response: completed.answerText } : {}),
			...(completed.sessionId ? { agentSessionId: completed.sessionId } : {}),
			...(completed.usage ? { usageStats: completed.usage } : {}),
		};

		if (watchdogKind) {
			// Killed by the watchdog, which is a stuck agent and not a stop: `crashed`, never
			// `interrupted`, so the engine does not end the run as if the operator had.
			return attempt({
				success: false,
				outcome: 'crashed',
				errorKind: watchdogKind,
				error:
					watchdogKind === 'watchdog-timeout'
						? 'The agent task exceeded the maximum duration'
						: 'The agent task stalled: no output within the inactivity timeout',
				...common,
			});
		}
		return {
			// Keyed on the provider that ran, not the one requested; see the header on Grok.
			refusal,
			effortRefused: provider !== 'grok' && effortRefusalOf(completed) !== null,
			result: {
				success: finishedWell,
				outcome: completed.outcome,
				...(finishedWell
					? {}
					: {
							error: completed.error?.message ?? describeCrash(completed.exit),
							// A classified failure is what pauses a run that has somebody to answer it.
							...(completed.error && completed.outcome !== 'interrupted'
								? { agentError: completed.error }
								: {}),
						}),
				...common,
			},
		};
	}

	return { run };
}
