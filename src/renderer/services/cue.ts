/**
 * Cue IPC service
 *
 * Wraps all window.maestro.cue.* IPC calls with consistent error handling via
 * createIpcMethod. Read methods return a safe default on failure; write methods
 * rethrow so callers can handle or report errors.
 */

import type {
	CueSaveSettingsResult,
	CueSettings,
	CueSessionStatus,
	CueGraphSession,
	CueRunResult,
} from '../../shared/cue/contracts';
import type { CueLogPayload } from '../../shared/cue-log-types';
import type {
	ScheduledTask,
	ScheduledTaskCreateInput,
	ScheduledTaskUpdateInput,
} from '../../shared/cue/scheduled-tasks';
import { createIpcMethod } from './ipcWrapper';
import type { CueFleetRunGroup } from '../../shared/cue/fleet-summary';

export const cueService = {
	// ── Read methods (return default on error) ────────────────────────────────

	async getSettings(): Promise<CueSettings> {
		return createIpcMethod({
			call: () => window.maestro.cue.getSettings(),
			errorContext: 'Cue getSettings',
			defaultValue: {} as CueSettings,
		});
	},

	async saveSettings(settings: CueSettings): Promise<CueSaveSettingsResult> {
		return createIpcMethod({
			call: () => window.maestro.cue.saveSettings(settings),
			errorContext: 'Cue saveSettings',
			rethrow: true,
		});
	},

	async getStatus(): Promise<CueSessionStatus[]> {
		return createIpcMethod({
			call: () => window.maestro.cue.getStatus(),
			errorContext: 'Cue getStatus',
			defaultValue: [],
		});
	},

	async getGraphData(): Promise<CueGraphSession[]> {
		return createIpcMethod({
			call: () => window.maestro.cue.getGraphData(),
			errorContext: 'Cue getGraphData',
			// An empty graph is a real answer (no cue.yaml anywhere). A failed
			// read must not look like one: the graph view would count it as a
			// finished load, and Discard would reset the editor to nothing.
			rethrow: true,
		});
	},

	async getActiveRuns(): Promise<CueRunResult[]> {
		return createIpcMethod({
			call: () => window.maestro.cue.getActiveRuns(),
			errorContext: 'Cue getActiveRuns',
			defaultValue: [],
		});
	},

	async getActivityLog(limit?: number): Promise<CueRunResult[]> {
		return createIpcMethod({
			call: () => window.maestro.cue.getActivityLog(limit),
			errorContext: 'Cue getActivityLog',
			defaultValue: [],
		});
	},

	async getFleetHourRuns(options: {
		startMs: number;
		endMs: number;
		includeHeartbeats: boolean;
	}): Promise<CueFleetRunGroup[]> {
		return createIpcMethod({
			call: () => window.maestro.cue.getFleetHourRuns(options),
			errorContext: 'Cue getFleetHourRuns',
			// The hour list says "Nothing ran" for an empty answer; a failed
			// query must not read the same.
			rethrow: true,
		});
	},

	async getQueueStatus(): Promise<Record<string, number>> {
		return createIpcMethod({
			call: () => window.maestro.cue.getQueueStatus(),
			errorContext: 'Cue getQueueStatus',
			defaultValue: {},
		});
	},

	async getMetrics(): Promise<import('../../main/cue/cue-metrics').CueMetrics | null> {
		return createIpcMethod({
			call: () => window.maestro.cue.getMetrics(),
			errorContext: 'Cue getMetrics',
			defaultValue: null,
		});
	},

	async getFanInHealth(): Promise<import('../../main/cue/cue-fan-in-tracker').FanInHealthEntry[]> {
		return createIpcMethod({
			call: () => window.maestro.cue.getFanInHealth(),
			errorContext: 'Cue getFanInHealth',
			defaultValue: [],
		});
	},

	async readYaml(projectRoot: string): Promise<string | null> {
		// rethrow (instead of swallow + null) so callers can distinguish two
		// outcomes that the IPC handler models distinctly:
		//   - resolves to null  → file does not exist (handler returned null)
		//   - throws            → IPC / fs read failure
		// The previous defaultValue: null collapsed both into "null" and made
		// callers like CueYamlEditor silently fall back to a template even on
		// transport errors. Existing call sites already cope with throws via
		// outer try/catch (CueYamlEditor) or the write-back verification path
		// in handleSave (which is now strictly more informative - the IPC
		// error message propagates instead of "did not persist").
		return createIpcMethod({
			call: () => window.maestro.cue.readYaml(projectRoot),
			errorContext: 'Cue readYaml',
			rethrow: true,
		});
	},

	async loadPipelineLayout(): Promise<Record<string, unknown> | null> {
		return createIpcMethod({
			call: () => window.maestro.cue.loadPipelineLayout(),
			errorContext: 'Cue loadPipelineLayout',
			defaultValue: null,
		});
	},

	async validateYaml(content: string): Promise<{ valid: boolean; errors: string[] }> {
		// rethrow on IPC failure (instead of swallowing as `{ valid: true }`).
		// The previous default was actively dangerous: a transport failure
		// would surface as "yaml is valid, save freely" - exactly the wrong
		// fallback. Callers (CueYamlEditor) already catch the rejection and
		// gate Save by setting isValid=false + a meaningful error.
		return createIpcMethod({
			call: () => window.maestro.cue.validateYaml(content),
			errorContext: 'Cue validateYaml',
			rethrow: true,
		});
	},

	// ── Write methods (rethrow on error) ──────────────────────────────────────

	async enable(): Promise<void> {
		return createIpcMethod({
			call: () => window.maestro.cue.enable(),
			errorContext: 'Cue enable',
			rethrow: true,
		});
	},

	async disable(): Promise<void> {
		return createIpcMethod({
			call: () => window.maestro.cue.disable(),
			errorContext: 'Cue disable',
			rethrow: true,
		});
	},

	async stopRun(runId: string): Promise<boolean> {
		return createIpcMethod({
			call: () => window.maestro.cue.stopRun(runId),
			errorContext: 'Cue stopRun',
			rethrow: true,
		});
	},

	// Read-side: getter for live in-flight stdout/stderr of an active Cue run.
	// Returns `null` when the runId is no longer active (or was never active),
	// so the dashboard's expand-row UI degrades silently to "no live output"
	// rather than throwing on completed/stopped runs.
	async getRunLiveOutput(runId: string): Promise<{ stdout: string; stderr: string } | null> {
		return createIpcMethod({
			call: () => window.maestro.cue.getRunLiveOutput(runId),
			errorContext: 'Cue getRunLiveOutput',
			defaultValue: null,
		});
	},

	async stopAll(): Promise<void> {
		return createIpcMethod({
			call: () => window.maestro.cue.stopAll(),
			errorContext: 'Cue stopAll',
			rethrow: true,
		});
	},

	async triggerSubscription(
		subscriptionName: string,
		prompt?: string,
		sourceAgentId?: string
	): Promise<boolean> {
		return createIpcMethod({
			call: () => window.maestro.cue.triggerSubscription(subscriptionName, prompt, sourceAgentId),
			errorContext: 'Cue triggerSubscription',
			rethrow: true,
		});
	},

	async refreshSession(sessionId: string, projectRoot: string): Promise<void> {
		return createIpcMethod({
			call: () => window.maestro.cue.refreshSession(sessionId, projectRoot),
			errorContext: 'Cue refreshSession',
			rethrow: true,
		});
	},

	async removeSession(sessionId: string): Promise<void> {
		return createIpcMethod({
			call: () => window.maestro.cue.removeSession(sessionId),
			errorContext: 'Cue removeSession',
			rethrow: true,
		});
	},

	// ── Scheduled Tasks ───────────────────────────────────────────────────────
	// Listing degrades to an empty list (the tab shows its empty state); every
	// mutation rethrows so the tab can surface exactly what went wrong.

	async listScheduledTasks(): Promise<{ tasks: ScheduledTask[]; warnings: string[] }> {
		return createIpcMethod({
			call: () => window.maestro.cue.listScheduledTasks(),
			errorContext: 'Cue listScheduledTasks',
			defaultValue: { tasks: [], warnings: [] },
		});
	},

	async createScheduledTask(input: ScheduledTaskCreateInput): Promise<{ names: string[] }> {
		return createIpcMethod({
			call: () => window.maestro.cue.createScheduledTask(input),
			errorContext: 'Cue createScheduledTask',
			rethrow: true,
		});
	},

	async updateScheduledTask(
		projectRoot: string,
		name: string,
		patch: ScheduledTaskUpdateInput
	): Promise<{ updated: boolean; reason?: string }> {
		return createIpcMethod({
			call: () => window.maestro.cue.updateScheduledTask(projectRoot, name, patch),
			errorContext: 'Cue updateScheduledTask',
			rethrow: true,
		});
	},

	async cancelScheduledTask(
		projectRoot: string,
		name: string
	): Promise<{ removed: boolean; reason?: string }> {
		return createIpcMethod({
			call: () => window.maestro.cue.cancelScheduledTask(projectRoot, name),
			errorContext: 'Cue cancelScheduledTask',
			rethrow: true,
		});
	},

	/** Write a cue.yaml. Subscriptions the existing file holds for agents on
	 *  another install are carried into it unless `options.preserveForeign` is
	 *  false; the result's `content` is the text now on disk. When
	 *  `options.baseContent` is given and the file no longer holds it, nothing is
	 *  written and `conflict` is true. */
	async writeYaml(
		projectRoot: string,
		content: string,
		promptFiles?: Record<string, string>,
		options?: { preserveForeign?: boolean; baseContent?: string | null }
	): Promise<{ changed: boolean; content: string; conflict?: boolean }> {
		return createIpcMethod({
			call: () => window.maestro.cue.writeYaml(projectRoot, content, promptFiles, options),
			errorContext: 'Cue writeYaml',
			rethrow: true,
		});
	},

	/** Delete a cue.yaml. A file holding another install's subscriptions is
	 *  kept, with only this install's removed (`preservedForeign` > 0). */
	async deleteYaml(projectRoot: string): Promise<{ deleted: boolean; preservedForeign: number }> {
		return createIpcMethod({
			call: () => window.maestro.cue.deleteYaml(projectRoot),
			errorContext: 'Cue deleteYaml',
			rethrow: true,
		});
	},

	/** Rename a pipeline across every cue.yaml it spans. Rethrows so the caller
	 *  can tell the user their rename did not land. */
	async renamePipeline(
		oldName: string,
		newName: string
	): Promise<{
		renamed: boolean;
		subscriptionsUpdated: number;
		filesWritten: string[];
		reason?: string;
		warnings: string[];
	}> {
		return createIpcMethod({
			call: () => window.maestro.cue.renamePipeline(oldName, newName),
			errorContext: 'Cue renamePipeline',
			rethrow: true,
		});
	},

	/** Suspend (`enabled: false`) or resume whole pipelines across every
	 *  cue.yaml they span. Rethrows so the caller can report a failed switch. */
	async setPipelinesEnabled(
		pipelineNames: string[],
		enabled: boolean
	): Promise<{ subscriptionsUpdated: number; rootsWritten: string[]; warnings: string[] }> {
		return createIpcMethod({
			call: () => window.maestro.cue.setPipelinesEnabled(pipelineNames, enabled),
			errorContext: 'Cue setPipelinesEnabled',
			rethrow: true,
		});
	},

	async savePipelineLayout(layout: Record<string, unknown>): Promise<void> {
		return createIpcMethod({
			call: () => window.maestro.cue.savePipelineLayout(layout),
			errorContext: 'Cue savePipelineLayout',
			rethrow: true,
		});
	},

	// ── Event passthrough ─────────────────────────────────────────────────────

	onActivityUpdate(callback: (data: CueLogPayload) => void): () => void {
		return window.maestro.cue.onActivityUpdate(callback);
	},
};
