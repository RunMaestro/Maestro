/**
 * Preload API for stats operations
 *
 * Provides the window.maestro.stats namespace for:
 * - Usage tracking and analytics
 * - Query event recording
 * - Auto Run session tracking
 */

import { ipcRenderer } from 'electron';
import { bindInvoke, subscribeIpc } from './ipc-helpers';
import type {
	QueryEvent,
	AutoRunSession,
	AutoRunTask,
	AutoRunTurnsByHour,
	SessionLifecycleEvent,
	ShortcutUsageDay,
	ShortcutUsageByShortcut,
	StatsAggregation,
	StatsTimeRange,
	StatsTable,
	AutoDriveEvent,
	RefusalOutcome,
	ResilienceEvent,
	WizardRun,
	PianolaEvent,
	UsageExportFormat,
	UsageExportResult,
} from '../../shared/stats-types';
import type { ModelUsage } from '../../shared/local-models/model-usage';
export type {
	QueryEvent,
	AutoRunSession,
	AutoRunTask,
	ShortcutUsageDay,
	StatsAggregation,
} from '../../shared/stats-types';
import type { TokenUsageQuery, TokenUsageAggregate } from '../../shared/tokenUsage';
import type { AgentTypeTokenTotals } from '../../shared/leaderboardActivity';
import type { SeasonReviewStats } from '../../shared/seasonReview';
export type { TokenUsageQuery, TokenUsageAggregate } from '../../shared/tokenUsage';
import type { DelegationDay, DelegationTotals } from '../../shared/delegation';
export type { DelegationDay, DelegationTotals } from '../../shared/delegation';
import type { StatsIndexingState } from '../../shared/statsIndexing';
import type { RefusalImportState } from '../../shared/refusalImport';
import type { RefusalStats } from '../../shared/refusalStats';
export type { StatsIndexingState } from '../../shared/statsIndexing';

/**
 * Session lifecycle event for recording session creation.
 * Subset of SessionLifecycleEvent from shared/stats-types.
 */
export type SessionCreatedEvent = Pick<
	SessionLifecycleEvent,
	'sessionId' | 'agentType' | 'projectPath' | 'createdAt' | 'isRemote' | 'isWorktree'
>;

const invoke = bindInvoke('stats');

/**
 * Creates the Stats API object for preload exposure
 */
export function createStatsApi() {
	return {
		recordQuery: invoke<[event: Omit<QueryEvent, 'id'>], string>('record-query'),
		startAutoRun: invoke<
			[session: Omit<AutoRunSession, 'id' | 'duration' | 'tasksCompleted'>],
			string
		>('start-autorun'),
		endAutoRun: invoke<
			[id: string, duration: number, tasksCompleted: number, tasksTotal?: number],
			boolean
		>('end-autorun'),
		recordAutoTask: invoke<[task: Omit<AutoRunTask, 'id'>], string>('record-task'),
		getStats: invoke<
			[
				range: StatsTimeRange,
				filters?: {
					agentType?: string;
					source?: 'user' | 'auto';
					projectPath?: string;
					sessionId?: string;
				},
			],
			QueryEvent[]
		>('get-stats'),
		getAutoRunSessions: invoke<[range: StatsTimeRange], AutoRunSession[]>('get-autorun-sessions'),
		getAutoRunTurnsByHour: invoke<[range: StatsTimeRange], AutoRunTurnsByHour[]>(
			'get-autorun-turns-by-hour'
		),
		getAggregation: invoke<[range: StatsTimeRange], StatsAggregation>('get-aggregation'),
		// What every model other than a provider's own did in a range, per source,
		// task and agent (the Models tab). Names are resolved in the main process.
		getModelUsage: (range: StatsTimeRange = 'week'): Promise<ModelUsage> =>
			ipcRenderer.invoke('stats:get-model-usage', range),
		// Refused turns and their rate (the Refusals tab).
		getRefusals: invoke<[range: StatsTimeRange], RefusalStats>('get-refusals'),
		/** Read past refusals out of the transcripts. Returns at once; poll the state. */
		startRefusalImport: invoke<[days: number], RefusalImportState>('start-refusal-import'),
		getRefusalImport: invoke<[], RefusalImportState>('get-refusal-import'),
		cancelRefusalImport: invoke<[], RefusalImportState>('cancel-refusal-import'),
		// Lifetime token totals per provider, over every recorded turn.
		getTokenTotalsByAgentType: invoke<[], AgentTypeTokenTotals[]>('get-token-totals-by-agent-type'),
		getDelegationTotals: (range: StatsTimeRange = 'all'): Promise<DelegationTotals> =>
			ipcRenderer.invoke('stats:get-delegation-totals', range),
		// The year behind the Season in Review film, or null when it is not on.
		getSeasonReview: invoke<[], SeasonReviewStats | null>('get-season-review'),
		getDelegationByDay: (range: StatsTimeRange = 'all'): Promise<DelegationDay[]> =>
			ipcRenderer.invoke('stats:get-delegation-by-day', range),
		getTokenUsage: (
			query: TokenUsageQuery = {},
			force = false,
			waitForRemote = false
		): Promise<TokenUsageAggregate> =>
			ipcRenderer.invoke('stats:get-token-usage', query, force, waitForRemote),
		exportUsage: invoke<
			[range: StatsTimeRange, format: UsageExportFormat, filePath: string],
			UsageExportResult
		>('export'),
		getIndexingState: invoke<[], StatsIndexingState>('get-indexing-state'),
		onIndexingUpdate: (callback: (state: StatsIndexingState) => void) =>
			subscribeIpc('stats:indexingUpdate', callback),
		onStatsUpdate: (callback: (table?: StatsTable) => void) =>
			subscribeIpc('stats:updated', callback),
		getDatabaseSize: invoke<[], number>('get-database-size'),
		recordShortcutUsage: invoke<[firedAt: number, shortcutId?: string], string | null>(
			'record-shortcut-usage'
		),
		getShortcutUsageByDay: invoke<[range: StatsTimeRange], ShortcutUsageDay[]>(
			'get-shortcut-usage-by-day'
		),
		getShortcutUsageTotal: invoke<[range: StatsTimeRange], number>('get-shortcut-usage-total'),
		getShortcutUsageByShortcut: invoke<[range: StatsTimeRange], ShortcutUsageByShortcut[]>(
			'get-shortcut-usage-by-shortcut'
		),
		recordImageAnnotation: invoke<[createdAt: number], string | null>('record-image-annotation'),
		recordResilience: invoke<[event: ResilienceEvent], string | null>('record-resilience'),
		getResilience: invoke<[range: StatsTimeRange], ResilienceEvent[]>('get-resilience'),
		recordAutoDrive: invoke<[event: AutoDriveEvent], string | null>('record-auto-drive'),
		/** Say what became of a refusal main recorded. False when it is not on record. */
		setRefusalOutcome: invoke<[id: string, outcome: RefusalOutcome], boolean>(
			'set-refusal-outcome'
		),
		getAutoDrive: invoke<[range: StatsTimeRange], AutoDriveEvent[]>('get-auto-drive'),
		recordWizardRun: invoke<[run: WizardRun], string | null>('record-wizard-run'),
		getWizardRuns: invoke<[range: StatsTimeRange], WizardRun[]>('get-wizard-runs'),
		recordPianola: invoke<[event: PianolaEvent], string | null>('record-pianola'),
		getPianola: invoke<[range: StatsTimeRange], PianolaEvent[]>('get-pianola'),
		recordSessionCreated: invoke<[event: SessionCreatedEvent], string | null>(
			'record-session-created'
		),
		recordSessionClosed: invoke<[sessionId: string, closedAt: number], boolean>(
			'record-session-closed'
		),
		getSessionLifecycle: invoke<[range: StatsTimeRange], SessionLifecycleEvent[]>(
			'get-session-lifecycle'
		),
		getInitializationResult: invoke<
			[],
			{
				success: boolean;
				wasReset: boolean;
				backupPath?: string;
				error?: string;
				userMessage?: string;
			} | null
		>('get-initialization-result'),
		clearInitializationResult: invoke<[], boolean>('clear-initialization-result'),
	};
}

export type StatsApi = ReturnType<typeof createStatsApi>;
