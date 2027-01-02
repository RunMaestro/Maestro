/**
 * Preload API for Cue operations
 *
 * Provides the window.maestro.cue namespace for:
 * - Engine status and activity log queries
 * - Runtime engine controls (enable/disable)
 * - Run management (stop individual or all)
 * - YAML configuration management (read, write, validate)
 * - Scheduled Tasks (list / create / edit / cancel time-driven subscriptions)
 * - Real-time activity updates via event listener
 */

import { ipcRenderer } from 'electron';
import { bindInvoke, subscribeIpc } from './ipc-helpers';
import type { CueRunProgress, CueRunStory } from '../../shared/cue/run-story';
import type { CueFleetRunGroup, CueFleetSummary } from '../../shared/cue/fleet-summary';
import type {
	ClearableCueSettingKey,
	CueAutoRunCompletion,
	CueGraphSession,
	CueRunResult,
	CueSaveSettingsResult,
	CueSessionStatus,
	CueSettings,
} from '../../shared/cue';
import type {
	ScheduledTask,
	ScheduledTaskCreateInput,
	ScheduledTaskUpdateInput,
} from '../../shared/cue/scheduled-tasks';
import type { CueOnBattery, CueOnBatteryWriteResult } from '../../shared/cue/battery-hold';
import type { CueBatteryList } from '../../shared/cue/battery-list';
import type { CueScreenStatus } from '../../shared/cue/screen-status';
import type { CueLogPayload } from '../../shared/cue-log-types';
import type { CueMetrics } from '../cue/cue-metrics';
import type { FanInHealthEntry } from '../cue/cue-fan-in-tracker';
export type {
	CueEvent,
	CueEventType,
	CueGraphSession,
	CueRunResult,
	CueRunStatus,
	CueSessionStatus,
	CueSettings,
} from '../../shared/cue';
export type { CueLogPayload } from '../../shared/cue-log-types';

/**
 * Payload shape received by `onActivityUpdate` listeners. The main process
 * forwards the `data` argument of every `onLog(level, message, data)` call
 * verbatim on `cue:activityUpdate`, and every data-bearing call passes a
 * typed `CueLogPayload` (queueOverflow, runFinished, rateLimitBackoff, …).
 * Renderer code narrows via `payload.type`.
 */
export type CueActivityPayload = CueLogPayload;

const invoke = bindInvoke('cue');

/**
 * Creates the Cue API object for preload exposure
 */
export function createCueApi() {
	return {
		// Get global Cue settings (timeout, concurrency, queue)
		getSettings: invoke<[], CueSettings>('getSettings'),

		// Which check screens outside text (GitHub, webhook) before a run.
		getScreenStatus: invoke<[], CueScreenStatus>('getScreenStatus'),

		// Persist global Cue settings to every known cue.yaml on disk +
		// refresh engine in-memory state. Returns the list of project roots
		// that were written so callers can detect the "no sessions registered"
		// case, and the roots whose write failed so callers can report it.
		saveSettings: (
			settings: CueSettings,
			clearKeys?: ClearableCueSettingKey[]
		): Promise<CueSaveSettingsResult> =>
			ipcRenderer.invoke('cue:saveSettings', {
				settings,
				...(clearKeys && clearKeys.length > 0 ? { clearKeys } : {}),
			}),

		// Get status of all Cue-enabled sessions
		getStatus: invoke<[], CueSessionStatus[]>('getStatus'),

		// Why the engine is idle although Cue is switched on (another Maestro
		// process holds the engine lease), or null when it is running.
		getLeaseBlockedReason: invoke<[], string | null>('getLeaseBlockedReason'),

		// Get all sessions with their subscriptions (for graph visualization)
		getGraphData: invoke<[], CueGraphSession[]>('getGraphData'),

		// Get currently active Cue runs
		getActiveRuns: invoke<[], CueRunResult[]>('getActiveRuns'),

		// Where each active run is now: its latest statement, call, and usual run time
		getActiveRunProgress: invoke<[], CueRunProgress[]>('getActiveRunProgress'),

		// What an active run's agent has said and done. Null when it has no story.
		getRunStory: (runId: string): Promise<CueRunStory | null> =>
			ipcRenderer.invoke('cue:getRunStory', { runId }),

		// Snapshot the in-flight stdout/stderr for an active Cue run (live logs).
		// Returns null when the runId isn't currently active.
		getRunLiveOutput: (runId: string): Promise<{ stdout: string; stderr: string } | null> =>
			ipcRenderer.invoke('cue:getRunLiveOutput', { runId }),

		// Get activity log (recent completed/failed runs)
		getActivityLog: (limit?: number): Promise<CueRunResult[]> =>
			ipcRenderer.invoke('cue:getActivityLog', { limit }),

		// Fleet summary for the Dashboard tab (runs by hour, upcoming, chains, attention)
		getFleetSummary: invoke<[], CueFleetSummary>('getFleetSummary'),

		// What every subscription does on battery, and why (the Battery tab)
		getBatteryList: invoke<[], CueBatteryList>('getBatteryList'),

		// Set a subscription's `on_battery`; null follows the Save battery setting
		setSubscriptionOnBattery: (
			subscriptionId: string,
			onBattery: CueOnBattery | null
		): Promise<CueOnBatteryWriteResult> =>
			ipcRenderer.invoke('cue:setSubscriptionOnBattery', { subscriptionId, onBattery }),

		// What ran in one window of the fleet chart
		getFleetHourRuns: invoke<
			[options: { startMs: number; endMs: number; includeHeartbeats: boolean }],
			CueFleetRunGroup[]
		>('getFleetHourRuns'),

		// Enable the Cue engine (runtime control)
		enable: invoke<[], void>('enable'),

		// Disable the Cue engine (runtime control)
		disable: invoke<[], void>('disable'),

		// Visibility-aware pause - the renderer flips this on visibilitychange
		// so the scanner subsystem skips expensive background work while the
		// app is hidden. Idempotent.
		setActive: invoke<[active: boolean], void>('setActive'),

		// Stop a specific running Cue execution
		stopRun: (runId: string): Promise<boolean> => ipcRenderer.invoke('cue:stopRun', { runId }),

		// Stop all running Cue executions
		stopAll: invoke<[], void>('stopAll'),

		// Manually trigger a subscription by name (Run Now), with optional prompt override
		triggerSubscription: (
			subscriptionName: string,
			prompt?: string,
			sourceAgentId?: string
		): Promise<boolean> =>
			ipcRenderer.invoke('cue:triggerSubscription', { subscriptionName, prompt, sourceAgentId }),

		// Report that an agent's Auto Run ended (fires `autorun.completed`
		// subscriptions). Resolves to how many fired; 0 while Cue is off.
		notifyAutoRunCompleted: invoke<[completion: CueAutoRunCompletion], number>(
			'notifyAutoRunCompleted'
		),

		// Get queue status per session
		getQueueStatus: invoke<[], Record<string, number>>('getQueueStatus'),

		// Get engine metrics snapshot (runsStarted, eventsDropped, etc.)
		getMetrics: invoke<[], CueMetrics | null>('getMetrics'),

		// Get stalled fan-in subscriptions (> 50% timeout). Empty = healthy.
		getFanInHealth: invoke<[], FanInHealthEntry[]>('getFanInHealth'),

		// Refresh a session's Cue configuration
		refreshSession: (sessionId: string, projectRoot: string): Promise<void> =>
			ipcRenderer.invoke('cue:refreshSession', { sessionId, projectRoot }),

		// Remove a session from Cue tracking
		removeSession: (sessionId: string): Promise<void> =>
			ipcRenderer.invoke('cue:removeSession', { sessionId }),

		// Scheduled Tasks (time.once / time.scheduled / time.heartbeat)
		// Same on-disk representation as `maestro-cli cue schedule`.
		listScheduledTasks: invoke<[], { tasks: ScheduledTask[]; warnings: string[] }>(
			'listScheduledTasks'
		),

		createScheduledTask: (input: ScheduledTaskCreateInput): Promise<{ names: string[] }> =>
			ipcRenderer.invoke('cue:createScheduledTask', { input }),

		updateScheduledTask: (
			projectRoot: string,
			name: string,
			patch: ScheduledTaskUpdateInput
		): Promise<{ updated: boolean; reason?: string }> =>
			ipcRenderer.invoke('cue:updateScheduledTask', { projectRoot, name, patch }),

		cancelScheduledTask: (
			projectRoot: string,
			name: string
		): Promise<{ removed: boolean; reason?: string }> =>
			ipcRenderer.invoke('cue:cancelScheduledTask', { projectRoot, name }),

		// Read raw YAML content from a session's maestro-cue.yaml
		readYaml: (projectRoot: string, sessionId?: string): Promise<string | null> =>
			ipcRenderer.invoke('cue:readYaml', { projectRoot, sessionId }),

		// Write YAML content to a session's maestro-cue.yaml (with optional external prompt files)
		// `content` in the result is the text now on disk: unless
		// `options.preserveForeign` is false, subscriptions the existing file
		// holds for agents on another install are carried into it. With
		// `options.baseContent` (the text the document was built from, `null` for
		// no file), a file changed since then is left alone and `conflict` is true.
		writeYaml: (
			projectRoot: string,
			content: string,
			promptFiles?: Record<string, string>,
			sessionId?: string,
			options?: { preserveForeign?: boolean; baseContent?: string | null }
		): Promise<{ changed: boolean; content: string; conflict?: boolean }> =>
			ipcRenderer.invoke('cue:writeYaml', {
				projectRoot,
				content,
				promptFiles,
				sessionId,
				preserveForeign: options?.preserveForeign,
				baseContent: options?.baseContent,
			}),

		// Delete a session's cue.yaml config file. A file that holds another
		// install's subscriptions is kept (`preservedForeign` > 0).
		deleteYaml: (
			projectRoot: string,
			sessionId?: string
		): Promise<{ deleted: boolean; preservedForeign: number }> =>
			ipcRenderer.invoke('cue:deleteYaml', { projectRoot, sessionId }),

		// Rename a pipeline across every cue.yaml it spans
		renamePipeline: (
			oldName: string,
			newName: string
		): Promise<{
			renamed: boolean;
			partialFailure?: boolean;
			subscriptionsUpdated: number;
			filesWritten: string[];
			reason?: string;
			warnings: string[];
		}> => ipcRenderer.invoke('cue:renamePipeline', { oldName, newName }),

		// Suspend (enabled = false) or resume whole pipelines across every cue.yaml they span
		setPipelinesEnabled: (
			pipelineNames: string[],
			enabled: boolean
		): Promise<{ subscriptionsUpdated: number; rootsWritten: string[]; warnings: string[] }> =>
			ipcRenderer.invoke('cue:setPipelinesEnabled', { pipelineNames, enabled }),

		// Validate YAML content as a Cue configuration
		validateYaml: (content: string): Promise<{ valid: boolean; errors: string[] }> =>
			ipcRenderer.invoke('cue:validateYaml', { content }),

		// Save pipeline layout (node positions, viewport, pipeline selection)
		savePipelineLayout: (layout: Record<string, unknown>): Promise<void> =>
			ipcRenderer.invoke('cue:savePipelineLayout', { layout }),

		// Load saved pipeline layout
		loadPipelineLayout: invoke<[], Record<string, unknown> | null>('loadPipelineLayout'),

		// Listen for real-time activity updates from the main process. Payload
		// is a typed CueLogPayload discriminated union - narrow on `data.type`
		// to handle specific events (queueOverflow, runFinished, ...).
		onActivityUpdate: (callback: (data: CueActivityPayload) => void): (() => void) =>
			subscribeIpc('cue:activityUpdate', callback),
	};
}

export type CueApi = ReturnType<typeof createCueApi>;
export {
	createCuePolicyApi,
	createCueSusFactorApi,
	type CuePolicyApi,
	type CueSusFactorApi,
	type CuePolicyGrantRequest,
	type CuePolicyApproveEscalationInput,
	type CuePolicyAbortEscalationInput,
	type CueSusFactorAllowRequest,
	type CueSusFactorDismissRequest,
	type CueEscalationResolvedEvent,
} from './cuePolicy';
