/**
 * `maestro-cli cue run list|stop <run-id>|stop-all` - inspect and stop live
 * Cue executions in the running Maestro desktop engine.
 *
 * Delegates through the WebSocket bridge (`cue_run_list`, `cue_run_stop`,
 * `cue_run_stop_all`) directly to `CueEngine.getActiveRuns()`, `stopRun()`,
 * and `stopAll()`, matching `src/main/ipc/handlers/cue.ts`.
 */

import type { CueRunResult } from '../../shared/cue/contracts';
import { ExitCode } from '../exit-codes';
import { formatTextTable } from '../output/formatter';
import { applyDataDirOption, requireDataDirOrExit } from '../services/data-dir-option';
import { withMaestroClient } from '../services/maestro-client';
import { exitIfMaestroNotRunning, failCommand } from '../services/session-command';

const WS_TIMEOUT_MS = 15_000;

export interface CueRunCommandOptions {
	dataDir?: string;
	json?: boolean;
}

async function sendRunCommand<T>(
	action: 'cue_run_list' | 'cue_run_stop' | 'cue_run_stop_all',
	payload: Record<string, unknown>,
	options: CueRunCommandOptions
): Promise<T> {
	if (options.dataDir !== undefined) {
		applyDataDirOption(options.dataDir);
		requireDataDirOrExit({ json: options.json });
	}
	try {
		const response = await withMaestroClient((client) =>
			client.sendCommand<{
				type: string;
				ok: boolean;
				data?: T;
				error?: string;
			}>({ type: action, ...payload }, `${action}_result`, WS_TIMEOUT_MS)
		);
		if (!response.ok) {
			failCommand(response.error || `Cue run command "${action}" failed`, options.json);
		}
		return response.data as T;
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
}

/** `maestro-cli cue run list [--json]` */
export async function cueRunList(options: CueRunCommandOptions): Promise<void> {
	const runs = await sendRunCommand<CueRunResult[]>('cue_run_list', {}, options);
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
	]);
	console.log(formatTextTable(['RUN ID', 'SUBSCRIPTION', 'AGENT', 'EVENT', 'STARTED'], rows));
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
