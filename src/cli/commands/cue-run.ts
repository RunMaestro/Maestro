/**
 * `maestro-cli cue run list|show <run-id>|stop <run-id>|stop-all` - inspect and stop live
 * Cue executions in the running Maestro desktop engine.
 *
 * Delegates through the WebSocket bridge (`cue_run_list`, `cue_run_show`,
 * `cue_run_stop`, `cue_run_stop_all`) directly to `CueEngine.getActiveRuns()`,
 * `getActiveRunProgress()`, `getRunStory()`, `stopRun()`, and `stopAll()`, matching `src/main/ipc/handlers/cue.ts`.
 */

import type { CueRunResult } from '../../shared/cue/contracts';
import {
	cueRunHeadline,
	type CueRunProgress,
	type CueRunStep,
	type CueRunStory,
} from '../../shared/cue/run-story';
import { formatDurationHuman } from '../../shared/duration';
import { ExitCode } from '../exit-codes';
import { formatTextTable, terminalSafeLine } from '../output/formatter';
import { applyDataDirOption, requireDataDirOrExit } from '../services/data-dir-option';
import { callCueBridge } from '../services/cue-policy-cli';
import { exitIfMaestroNotRunning, failCommand } from '../services/session-command';

export interface CueRunCommandOptions {
	dataDir?: string;
	json?: boolean;
}

async function sendRunCommand<T>(
	action: 'cue_run_list' | 'cue_run_show' | 'cue_run_stop' | 'cue_run_stop_all',
	payload: Record<string, unknown>,
	options: CueRunCommandOptions
): Promise<T> {
	if (options.dataDir !== undefined) {
		applyDataDirOption(options.dataDir);
		requireDataDirOrExit({ json: options.json });
	}
	try {
		return await callCueBridge<T>(action, payload, {
			fallbackError: `Cue run command "${action}" failed`,
		});
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
}

/** `1h 12m (usually 2h 7m)`: how long a run has gone, beside what its completed runs take. */
function runTime(run: CueRunResult, progress: CueRunProgress | null | undefined): string {
	const startedAt = Date.parse(run.startedAt);
	const elapsed = Number.isNaN(startedAt)
		? '-'
		: formatDurationHuman(Math.max(0, Date.now() - startedAt));
	const typical = progress?.typical;
	return typical ? `${elapsed} (usually ${formatDurationHuman(typical.medianMs)})` : elapsed;
}

/** What a run is doing now: the agent's latest statement, else the call it is making. */
function runStatus(progress: CueRunProgress | null | undefined): string {
	return progress?.headline ?? (progress?.step ? stepLine(progress.step) : '-');
}

function stepLine(step: CueRunStep): string {
	return step.code ? `${step.text}: ${step.code}` : step.text;
}

const STEP_MARKS: Record<CueRunStep['status'], string> = {
	completed: '✓',
	failed: '✗',
	running: '●',
};

/** `maestro-cli cue run list [--json]` */
export async function cueRunList(options: CueRunCommandOptions): Promise<void> {
	const runs = await sendRunCommand<Array<CueRunResult & { progress?: CueRunProgress | null }>>(
		'cue_run_list',
		{},
		options
	);
	if (options.json) {
		console.log(JSON.stringify({ ok: true, count: runs.length, runs }, null, 2));
		return;
	}
	if (runs.length === 0) {
		console.log('No active Cue runs.');
		return;
	}
	const rows = runs.map((r) => [
		r.runId,
		r.subscriptionName,
		r.sessionName || r.sessionId,
		r.event?.type ?? '-',
		r.startedAt,
		runTime(r, r.progress),
		runStatus(r.progress),
	]);
	console.log(
		formatTextTable(['RUN ID', 'SUBSCRIPTION', 'AGENT', 'EVENT', 'STARTED', 'RUNNING', 'NOW'], rows)
	);
}

/** `maestro-cli cue run show <run-id> [--json]` */
export async function cueRunShow(runId: string, options: CueRunCommandOptions): Promise<void> {
	const trimmed = runId.trim();
	if (!trimmed) {
		failCommand('Run ID must be non-empty', options.json);
	}
	const shown = await sendRunCommand<{
		run: CueRunResult;
		progress: CueRunProgress | null;
		story: CueRunStory | null;
	} | null>('cue_run_show', { runId: trimmed }, options);
	if (!shown) {
		failCommand(`Active Cue run "${trimmed}" was not found.`, options.json);
	}
	if (options.json) {
		console.log(JSON.stringify({ ok: true, ...shown }, null, 2));
		return;
	}
	const { run, progress, story } = shown;
	console.log(terminalSafeLine(`${run.sessionName || run.sessionId} - ${run.subscriptionName}`));
	console.log(`Running ${runTime(run, progress)}`);
	if (!story || story.chapters.length === 0) {
		console.log('\nThis run has reported nothing yet.');
		return;
	}
	if (story.droppedChapters > 0) {
		console.log(`\n(${story.droppedChapters} earlier updates not kept)`);
	}
	for (const chapter of story.chapters) {
		const at = new Date(chapter.startedAt).toLocaleTimeString();
		console.log(`\n${at}  ${terminalSafeLine(cueRunHeadline(chapter.text)) || 'Getting started'}`);
		const hidden = chapter.stepCount - chapter.steps.length;
		if (hidden > 0) console.log(`    (${hidden} earlier steps not kept)`);
		for (const step of chapter.steps) {
			console.log(`    ${STEP_MARKS[step.status]} ${terminalSafeLine(stepLine(step))}`);
		}
	}
}

/** `maestro-cli cue run stop <run-id> [--json]` */
export async function cueRunStop(runId: string, options: CueRunCommandOptions): Promise<void> {
	const trimmed = runId.trim();
	if (!trimmed) {
		failCommand('Run ID must be non-empty', options.json);
	}
	const result = await sendRunCommand<{ runId: string; stopped: boolean }>(
		'cue_run_stop',
		{ runId: trimmed },
		options
	);
	if (options.json) {
		console.log(JSON.stringify({ ok: result.stopped, ...result }, null, 2));
		if (!result.stopped) process.exit(ExitCode.GeneralError);
		return;
	}
	if (!result.stopped) {
		console.error(`Error: Active Cue run "${trimmed}" was not found.`);
		process.exit(ExitCode.GeneralError);
	}
	console.log(`Stopped Cue run ${result.runId}.`);
}

/** `maestro-cli cue run stop-all [--json]` */
export async function cueRunStopAll(options: CueRunCommandOptions): Promise<void> {
	const result = await sendRunCommand<{ stoppedCount: number }>('cue_run_stop_all', {}, options);
	if (options.json) {
		console.log(JSON.stringify({ ok: true, ...result }, null, 2));
		return;
	}
	console.log(
		`Stopped ${result.stoppedCount} active Cue run${result.stoppedCount === 1 ? '' : 's'}.`
	);
}
