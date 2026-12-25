/**
 * Auto Run launch queue: document runs stacked behind an agent's current Auto
 * Run (`maestro-cli auto-run --queue`). The queue lives in the main process
 * (`src/main/autorun/autorun-launch-queue.ts`); these are the wire shapes the
 * CLI reads back.
 */

import { getBasename } from './formatters';
import type { RunOnTarget } from './local-models/run-on';

/**
 * What a launch of document Auto Run carries from the CLI to the renderer
 * (`configure_auto_run`). A queued run stores exactly this and replays it.
 */
export interface ConfigureAutoRunConfig {
	documents: Array<{ filename: string; resetOnCompletion?: boolean }>;
	prompt?: string;
	loopEnabled?: boolean;
	maxLoops?: number;
	saveAsPlaybook?: string;
	launch?: boolean;
	/**
	 * Per-run model/effort override (CLI `--model` / `--effort`). Wins over the
	 * session's configured model for this run's spawns only; never written back
	 * to the session. Absent means "use the agent default".
	 */
	model?: string;
	effort?: string;
	/** Per-run model source (CLI `--model-source`), in place of the agent's own. */
	runOn?: RunOnTarget;
	/** Skip the documents' MAESTRO:MODEL markers for this run (CLI `--ignore-model-hints`). */
	ignoreModelHints?: boolean;
	worktree?: {
		enabled: boolean;
		path: string;
		branchName: string;
		baseBranch: string;
		createPROnCompletion: boolean;
		prTargetBranch: string;
	};
}

/**
 * Why a queue stopped advancing on its own:
 * - `stopped`: the user stopped or aborted the run in front of it.
 * - `launch-failed`: the desktop refused the next run, or accepted it and the
 *   run never started. The run that failed stays at the head of the queue.
 */
export type AutoRunQueueHoldReason = 'stopped' | 'launch-failed';

export interface QueuedAutoRun {
	/** Stable ID for `auto-run-queue --remove`. */
	id: string;
	/** Epoch ms the run was queued. */
	queuedAt: number;
	config: ConfigureAutoRunConfig;
}

/** One agent's queue as the CLI reads it back. */
export interface AutoRunQueueSnapshot {
	agentId: string;
	/** True while a run is active for the agent (or the next one is starting). */
	running: boolean;
	held: boolean;
	holdReason?: AutoRunQueueHoldReason;
	/** The desktop's reason for the last failed launch, while held for it. */
	lastError?: string;
	items: QueuedAutoRun[];
}

/** File names of a queued run's documents, for display. */
export function queuedAutoRunDocumentNames(run: QueuedAutoRun): string[] {
	return run.config.documents.map((doc) => getBasename(doc.filename));
}
