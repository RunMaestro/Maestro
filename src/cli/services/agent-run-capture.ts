// CLI agent-run capture hook (F1 / ISC-1.9).
//
// CLI-owned agent runs (`send`, autorun batch, goal-runner, and their synopsis
// resumes) route through `spawnAgent` (agent-spawner.ts), NOT through the
// desktop `ProcessManager.spawn` seam that the main-process capture service
// wraps. This helper is the CLI-side analogue: it opens an AgentRun in the
// ledger at spawn and settles it to a terminal state on return, so those runs
// appear in the dashboard alongside desktop and Pianola runs.
//
// Capture is an observability substrate: it MUST NOT change spawn behavior,
// timing, or the caller's result. Every ledger write is wrapped so a store
// failure is logged and swallowed rather than breaking the CLI path.

import {
	resolveAgentRunProvider,
	assertTransition,
	redactPrompt,
	type AgentRun,
	type AgentRunStatus,
} from '../../shared/agent-run';
import { upsertAgentRun, appendAgentRunEvent } from './agent-run-store';
import { generateUUID } from '../../shared/uuid';
import { logger } from '../../main/utils/logger';
import { SIGINT_EXIT_CODE } from '../utils/interrupt';
import type { AgentResult } from './agent-spawner';
import type { UsageStats } from '../../shared/types';

const LOG_CONTEXT = 'AgentRunCapture';

export interface CliRunSettlement {
	status: 'completed' | 'failed' | 'cancelled';
	exitCode: number;
	/**
	 * The provider's token/cost report for the turn, when it sent one. Lands on
	 * `AgentRun.usage` so the run's usage is persisted in the data dir: `send`
	 * writes no history entry, so without this its usage existed only on stdout,
	 * which on a headless server means nowhere.
	 */
	usage?: UsageStats;
}

/**
 * Derive the run ledger settlement from an AgentResult. Interrupted turns
 * settle as cancelled (exit 130); successful turns complete (exit 0); any
 * other failure settles as failed (exit 1).
 */
export function settlementFromAgentResult(result: AgentResult): CliRunSettlement {
	// An interrupted or failed turn can still have spent tokens; keep the report.
	const usage = result.usageStats ? { usage: result.usageStats } : {};
	if (result.outcome === 'interrupted') {
		return { status: 'cancelled', exitCode: SIGINT_EXIT_CODE, ...usage };
	}
	return {
		status: result.success ? 'completed' : 'failed',
		exitCode: result.success ? 0 : 1,
		...usage,
	};
}

/**
 * The run's `usage` record: the provider's fields minus empty ones, or nothing
 * at all when it reported none. Never a fabricated zero record - the same rule
 * the desktop producer (`usageFromProvider`) follows.
 */
function runUsage(usage: UsageStats | undefined): AgentRun['usage'] {
	if (!usage) return undefined;
	const entries = Object.entries(usage).filter(([, v]) => v !== undefined && v !== null);
	return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export interface CaptureCliRunInput {
	/**
	 * Maestro session linkage when known. Omit for spawns without a stable
	 * session id; `findActiveRunBySession` tolerates undefined.
	 */
	sessionId?: string;
	/** The Maestro agent the run belongs to, when the caller knows it. */
	agentId?: string;
	/** Raw provider toolType (resolved to a canonical provider). */
	toolType: string;
	/** Working directory the agent runs in. */
	cwd: string;
	/**
	 * Prompt delivered to the agent. Stored redacted and capped, the same as a
	 * desktop run's, never verbatim: an Auto Run document or a synopsis prompt
	 * is large, and the ledger is rewritten whole on every write.
	 */
	prompt?: string;
	/** Origin classification, e.g. `cli:send`, `cli:autorun`, `cli:goal`. */
	source: string;
}

/** Build a unique run id from the source + spawn timestamp + random suffix. */
function createRunId(source: string, startedAt: number): string {
	const slug = source.replace(/[^a-z0-9]+/gi, '-');
	return `run_${slug}_${startedAt}_${generateUUID().slice(0, 8)}`;
}

/** Run a ledger write, logging and swallowing any failure. */
function safeLedger(action: () => void): void {
	try {
		action();
	} catch (error) {
		logger.error('agent-run ledger write failed', LOG_CONTEXT, error);
	}
}

/** Assemble the run record shared by the running and terminal snapshots. */
function buildRun(
	input: CaptureCliRunInput,
	runId: string,
	createdAt: number,
	updatedAt: number,
	status: AgentRunStatus,
	metadata?: AgentRun['metadata'],
	usage?: AgentRun['usage']
): AgentRun {
	return {
		id: runId,
		createdAt,
		updatedAt,
		provider: resolveAgentRunProvider(input.toolType),
		status,
		artifacts: [],
		touchedFiles: [],
		checks: [],
		reviews: [],
		cwd: input.cwd,
		source: input.source,
		...(input.agentId ? { agentId: input.agentId } : {}),
		...(input.sessionId ? { sessionId: input.sessionId } : {}),
		...(input.prompt ? { prompt: redactPrompt(input.prompt) } : {}),
		...(metadata ? { metadata } : {}),
		...(usage ? { usage } : {}),
	};
}

/** Open the run at spawn: create the record + append a status_change event. */
function startRun(input: CaptureCliRunInput, runId: string, startedAt: number): void {
	upsertAgentRun(buildRun(input, runId, startedAt, startedAt, 'running'));
	appendAgentRunEvent({
		id: `evt_${runId}_running_${startedAt}`,
		runId,
		timestamp: startedAt,
		type: 'status_change',
		status: 'running',
		message: input.source,
	});
}

/** Settle the run to a terminal state from the resolved settlement. */
function settleRun(
	input: CaptureCliRunInput,
	runId: string,
	startedAt: number,
	settlement: CliRunSettlement
): void {
	const completedAt = Date.now();
	const durationMs = completedAt - startedAt;
	const { status, exitCode } = settlement;
	const usage = runUsage(settlement.usage);
	// Guard the lifecycle edge (running -> completed/failed/cancelled) before persisting.
	assertTransition('running', status);
	upsertAgentRun(
		buildRun(input, runId, startedAt, completedAt, status, { durationMs, exitCode }, usage)
	);
	appendAgentRunEvent({
		id: `evt_${runId}_${status}_${completedAt}`,
		runId,
		timestamp: completedAt,
		type: 'status_change',
		status,
		message: input.source,
		data: { exitCode, durationMs },
	});
}

/**
 * Wrap a `spawnAgent` invocation with ledger capture. Creates a running
 * AgentRun before `run()`, settles it to completed/failed/cancelled on return using the
 * settlement from `resolveSettlement`, and settles it to failed (then re-throws) if
 * `run()` throws. All ledger errors are swallowed so the CLI path is never
 * broken by capture. Returns exactly what `run()` returned.
 */
export async function captureCliRun<T>(
	input: CaptureCliRunInput,
	run: () => Promise<T>,
	resolveSettlement: (result: T) => CliRunSettlement
): Promise<T> {
	const startedAt = Date.now();
	const runId = createRunId(input.source, startedAt);
	safeLedger(() => startRun(input, runId, startedAt));
	try {
		const result = await run();
		safeLedger(() => {
			let settlement: CliRunSettlement = { status: 'failed', exitCode: 1 };
			try {
				settlement = resolveSettlement(result);
			} catch (error) {
				logger.error('agent-run resolveSettlement failed', LOG_CONTEXT, error);
			}
			settleRun(input, runId, startedAt, settlement);
		});
		return result;
	} catch (error) {
		safeLedger(() => settleRun(input, runId, startedAt, { status: 'failed', exitCode: 1 }));
		throw error;
	}
}
