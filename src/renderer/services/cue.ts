/**
 * Cue IPC service
 *
 * Wraps all window.maestro.cue.* IPC calls with consistent error handling via
 * createIpcMethod. Read methods return a safe default on failure; write methods
 * rethrow so callers can handle or report errors.
 */

import type {
	ClearableCueSettingKey,
	CueAutoRunCompletion,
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
import type { CueOnBattery, CueOnBatteryWriteResult } from '../../shared/cue/battery-hold';
import type { CueBatteryList } from '../../shared/cue/battery-list';
import type { CueRunProgress, CueRunStory } from '../../shared/cue/run-story';
import type { CueFleetRunGroup } from '../../shared/cue/fleet-summary';

function cueRead<T>(name: string, call: () => Promise<T>, defaultValue: T): Promise<T> {
	return createIpcMethod({ call, errorContext: `Cue ${name}`, defaultValue });
}

function cueWrite<T>(name: string, call: () => Promise<T>): Promise<T> {
	return createIpcMethod({ call, errorContext: `Cue ${name}`, rethrow: true });
}

export const cueService = {
	// Read methods (return default on error)
	getSettings: (): Promise<CueSettings> =>
		cueRead('getSettings', () => window.maestro.cue.getSettings(), {} as CueSettings),
	saveSettings: (
		settings: CueSettings,
		clearKeys?: ClearableCueSettingKey[]
	): Promise<CueSaveSettingsResult> =>
		cueWrite('saveSettings', () =>
			clearKeys && clearKeys.length > 0
				? window.maestro.cue.saveSettings(settings, clearKeys)
				: window.maestro.cue.saveSettings(settings)
		),
	getStatus: (): Promise<CueSessionStatus[]> =>
		cueRead('getStatus', () => window.maestro.cue.getStatus(), []),
	// Rethrow: an empty graph is a real answer (no cue.yaml anywhere). A failed read
	// must not look like one: the graph view would count it as a finished load, and
	// Discard would reset the editor to nothing.
	getGraphData: (): Promise<CueGraphSession[]> =>
		cueWrite('getGraphData', () => window.maestro.cue.getGraphData()),
	getActiveRuns: (): Promise<CueRunResult[]> =>
		cueRead('getActiveRuns', () => window.maestro.cue.getActiveRuns(), []),
	getActivityLog: (limit?: number): Promise<CueRunResult[]> =>
		cueRead('getActivityLog', () => window.maestro.cue.getActivityLog(limit), []),
	// Rethrow: the hour list says "Nothing ran" for an empty answer, so a failed
	// query must not read the same.
	getFleetHourRuns: (options: {
		startMs: number;
		endMs: number;
		includeHeartbeats: boolean;
	}): Promise<CueFleetRunGroup[]> =>
		cueWrite('getFleetHourRuns', () => window.maestro.cue.getFleetHourRuns(options)),
	// Rethrow: an empty list says "no subscriptions", which a failed read is not.
	getBatteryList: (): Promise<CueBatteryList> =>
		cueWrite('getBatteryList', () => window.maestro.cue.getBatteryList()),
	setSubscriptionOnBattery: (
		subscriptionId: string,
		onBattery: CueOnBattery | null
	): Promise<CueOnBatteryWriteResult> =>
		cueWrite('setSubscriptionOnBattery', () =>
			window.maestro.cue.setSubscriptionOnBattery(subscriptionId, onBattery)
		),
	getQueueStatus: (): Promise<Record<string, number>> =>
		cueRead('getQueueStatus', () => window.maestro.cue.getQueueStatus(), {}),
	getMetrics: (): Promise<import('../../main/cue/cue-metrics').CueMetrics | null> =>
		cueRead('getMetrics', () => window.maestro.cue.getMetrics(), null),
	getFanInHealth: (): Promise<import('../../main/cue/cue-fan-in-tracker').FanInHealthEntry[]> =>
		cueRead('getFanInHealth', () => window.maestro.cue.getFanInHealth(), []),
	// Rethrow so callers distinguish "file does not exist" (null) from IPC / fs failure.
	readYaml: (projectRoot: string, sessionId?: string): Promise<string | null> =>
		cueWrite('readYaml', () => window.maestro.cue.readYaml(projectRoot, sessionId)),
	loadPipelineLayout: (): Promise<Record<string, unknown> | null> =>
		cueRead('loadPipelineLayout', () => window.maestro.cue.loadPipelineLayout(), null),
	// Rethrow on IPC failure rather than falling back to `{ valid: true }`.
	validateYaml: (content: string): Promise<{ valid: boolean; errors: string[] }> =>
		cueWrite('validateYaml', () => window.maestro.cue.validateYaml(content)),

	// Write methods (rethrow on error)
	enable: (): Promise<void> => cueWrite('enable', () => window.maestro.cue.enable()),
	disable: (): Promise<void> => cueWrite('disable', () => window.maestro.cue.disable()),
	stopRun: (runId: string): Promise<boolean> =>
		cueWrite('stopRun', () => window.maestro.cue.stopRun(runId)),
	getRunLiveOutput: (runId: string): Promise<{ stdout: string; stderr: string } | null> =>
		cueRead('getRunLiveOutput', () => window.maestro.cue.getRunLiveOutput(runId), null),
	getActiveRunProgress: (): Promise<CueRunProgress[]> =>
		cueRead('getActiveRunProgress', () => window.maestro.cue.getActiveRunProgress(), []),
	getRunStory: (runId: string): Promise<CueRunStory | null> =>
		cueRead('getRunStory', () => window.maestro.cue.getRunStory(runId), null),
	stopAll: (): Promise<void> => cueWrite('stopAll', () => window.maestro.cue.stopAll()),
	triggerSubscription: (
		subscriptionName: string,
		prompt?: string,
		sourceAgentId?: string
	): Promise<boolean> =>
		cueWrite('triggerSubscription', () =>
			window.maestro.cue.triggerSubscription(subscriptionName, prompt, sourceAgentId)
		),
	// Report that an agent's Auto Run ended, so `autorun.completed` subscriptions
	// fire. Resolves to how many fired. A failed report is logged and answers 0:
	// it must never break the end of the run that raised it.
	notifyAutoRunCompleted: (completion: CueAutoRunCompletion): Promise<number> =>
		cueRead(
			'notifyAutoRunCompleted',
			() => window.maestro.cue.notifyAutoRunCompleted(completion),
			0
		),
	refreshSession: (sessionId: string, projectRoot: string): Promise<void> =>
		cueWrite('refreshSession', () => window.maestro.cue.refreshSession(sessionId, projectRoot)),
	removeSession: (sessionId: string): Promise<void> =>
		cueWrite('removeSession', () => window.maestro.cue.removeSession(sessionId)),

	// Scheduled Tasks
	listScheduledTasks: (): Promise<{ tasks: ScheduledTask[]; warnings: string[] }> =>
		cueRead('listScheduledTasks', () => window.maestro.cue.listScheduledTasks(), {
			tasks: [],
			warnings: [],
		}),
	createScheduledTask: (input: ScheduledTaskCreateInput): Promise<{ names: string[] }> =>
		cueWrite('createScheduledTask', () => window.maestro.cue.createScheduledTask(input)),
	updateScheduledTask: (
		projectRoot: string,
		name: string,
		patch: ScheduledTaskUpdateInput
	): Promise<{ updated: boolean; reason?: string }> =>
		cueWrite('updateScheduledTask', () =>
			window.maestro.cue.updateScheduledTask(projectRoot, name, patch)
		),
	cancelScheduledTask: (
		projectRoot: string,
		name: string
	): Promise<{ removed: boolean; reason?: string }> =>
		cueWrite('cancelScheduledTask', () =>
			window.maestro.cue.cancelScheduledTask(projectRoot, name)
		),
	writeYaml: (
		projectRoot: string,
		content: string,
		promptFiles?: Record<string, string>,
		sessionId?: string,
		options?: { preserveForeign?: boolean; baseContent?: string | null }
	): Promise<{ changed: boolean; content: string; conflict?: boolean }> =>
		cueWrite('writeYaml', () =>
			window.maestro.cue.writeYaml(projectRoot, content, promptFiles, sessionId, options)
		),
	deleteYaml: (
		projectRoot: string,
		sessionId?: string
	): Promise<{ deleted: boolean; preservedForeign: number }> =>
		cueWrite('deleteYaml', () => window.maestro.cue.deleteYaml(projectRoot, sessionId)),
	renamePipeline: (
		oldName: string,
		newName: string
	): Promise<{
		renamed: boolean;
		subscriptionsUpdated: number;
		filesWritten: string[];
		reason?: string;
		warnings: string[];
	}> => cueWrite('renamePipeline', () => window.maestro.cue.renamePipeline(oldName, newName)),
	/** Suspend (`enabled: false`) or resume whole pipelines across every
	 *  cue.yaml they span. Rethrows so the caller can report a failed switch. */
	setPipelinesEnabled: (
		pipelineNames: string[],
		enabled: boolean
	): Promise<{ subscriptionsUpdated: number; rootsWritten: string[]; warnings: string[] }> =>
		cueWrite('setPipelinesEnabled', () =>
			window.maestro.cue.setPipelinesEnabled(pipelineNames, enabled)
		),
	savePipelineLayout: (layout: Record<string, unknown>): Promise<void> =>
		cueWrite('savePipelineLayout', () => window.maestro.cue.savePipelineLayout(layout)),

	// Event passthrough
	onActivityUpdate(callback: (data: CueLogPayload) => void): () => void {
		return window.maestro.cue.onActivityUpdate(callback);
	},
};
