/**
 * Stats IPC Handlers
 *
 * These handlers provide access to the stats tracking database for recording
 * and querying AI interaction metrics across Maestro sessions.
 */

import { ipcMain, BrowserWindow, app } from 'electron';
import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';
import { withIpcErrorLogging, createHandlerOpts } from '../../utils/ipcHandler';
import { createSafeSend, SafeSendFn } from '../../utils/safe-send';
import { getStatsDB } from '../../stats';
import { isStatsCollectionEnabled } from '../../stats/utils';
import {
	getDelegationByDay,
	getDelegationTotals,
	getRefusalStats,
	getSeasonReview,
} from '../../stats/usage-dashboard-reads';
import type { SeasonReviewStats } from '../../../shared/seasonReview';
import { setRefusalRecordedListener } from '../../stats/record-refusal';
import {
	cancelRefusalImport,
	getRefusalImport,
	startRefusalImport,
} from '../../stats/refusal-import';
import { flushQueryEventsSync, setQueryEventsFlushListener } from '../../stats/query-events-buffer';
import { recordQueryEvent } from '../../stats/record-query';
import type {
	QueryEvent,
	AutoRunSession,
	AutoRunTask,
	SessionLifecycleEvent,
	AutoDriveEvent,
	RefusalOutcome,
	ResilienceEvent,
	WizardRun,
	PianolaEvent,
	StatsTimeRange,
	StatsTable,
	StatsFilters,
	UsageExportFormat,
	UsageExportResult,
} from '../../../shared/stats-types';
import type { DelegationDay, DelegationTotals } from '../../../shared/delegation';
import type { AgentTypeTokenTotals } from '../../../shared/leaderboardActivity';
import type { TokenUsageQuery } from '../../../shared/tokenUsage';
import { getTokenUsageAggregate } from '../../stats/token-usage/token-usage-accessor';
import { readModelUsage } from '../../local-models/model-usage';
import {
	STATS_INDEXING_CHANNEL,
	getStatsIndexingState,
	setStatsIndexingBroadcaster,
} from '../../stats/stats-indexing';
import type { StatsIndexingState } from '../../../shared/statsIndexing';

const LOG_CONTEXT = '[Stats]';
const handlerOpts = createHandlerOpts(LOG_CONTEXT);

export interface StatsHandlerDependencies {
	settingsStore?: {
		get: (key: string) => unknown;
	};
}

function broadcastStatsUpdate(safeSend: SafeSendFn, table: StatsTable): void {
	safeSend('stats:updated', table);
}

interface StatsWriteSpec<TArgs extends unknown[], TResult> {
	channel: string;
	op: string;
	table?: StatsTable;
	/** Skip when stats collection is disabled (default true). */
	checkEnabled?: boolean;
	/** Skip silently if the stats DB is not yet ready (fire-and-forget boot calls). */
	requireReady?: boolean;
	/** Value returned when skipped by checkEnabled or requireReady (default null). */
	skipResult?: TResult;
	/** Debug label logged when skipped because collection is disabled. */
	disabledLabel?: string;
	run: (db: ReturnType<typeof getStatsDB>, ...args: TArgs) => TResult | Promise<TResult>;
}

/**
 * Register all Stats-related IPC handlers.
 */
export function registerStatsHandlers(deps: StatsHandlerDependencies): void {
	const { settingsStore } = deps;

	// Every app window (and web-desktop client) can open the Usage Dashboard, so
	// stats updates and indexing progress reach all of them, not just the main
	// window. Offscreen host browser pages and feature windows are filtered out
	// by the safeSend recipient filter installed at startup.
	const broadcastToAllWindows = createSafeSend(() => BrowserWindow.getAllWindows());
	const safeSend = broadcastToAllWindows;
	setStatsIndexingBroadcaster((state) => broadcastToAllWindows(STATS_INDEXING_CHANNEL, state));

	// Query events are buffered, so the update is announced when the batch is
	// committed: a dashboard that refetches on the event then reads the new rows.
	setQueryEventsFlushListener(() => broadcastStatsUpdate(safeSend, 'query_events'));
	setRefusalRecordedListener(() => broadcastStatsUpdate(safeSend, 'refusals'));

	app.on('before-quit', () => {
		try {
			flushQueryEventsSync();
		} catch (err) {
			logger.warn('Failed to flush query event buffer on quit', LOG_CONTEXT, err);
			void captureException(err instanceof Error ? err : new Error(String(err)), {
				operation: 'stats:beforeQuitFlush',
			});
		}
	});

	const registerStatsRead = <TArgs extends unknown[], TResult>(
		channel: string,
		op: string,
		handler: (...args: TArgs) => TResult | Promise<TResult>
	): void => {
		ipcMain.handle(
			channel,
			withIpcErrorLogging(handlerOpts(op), async (...args: TArgs) => handler(...args))
		);
	};

	const registerStatsWrite = <TArgs extends unknown[], TResult>(
		spec: StatsWriteSpec<TArgs, TResult>
	): void => {
		const checkEnabled = spec.checkEnabled ?? true;
		const skipResult = (spec.skipResult !== undefined ? spec.skipResult : null) as TResult;
		ipcMain.handle(
			spec.channel,
			withIpcErrorLogging(handlerOpts(spec.op), async (...args: TArgs) => {
				if (checkEnabled && !isStatsCollectionEnabled(settingsStore)) {
					if (spec.disabledLabel) {
						logger.debug(`Stats collection disabled, skipping ${spec.disabledLabel}`, LOG_CONTEXT);
					}
					return skipResult;
				}
				const db = getStatsDB();
				if (spec.requireReady && !db.isReady()) {
					return skipResult;
				}
				const result = await spec.run(db, ...args);
				if (spec.table) {
					broadcastStatsUpdate(safeSend, spec.table);
				}
				return result;
			})
		);
	};

	// --- Write handlers ---

	registerStatsWrite({
		channel: 'stats:record-query',
		op: 'recordQuery',
		disabledLabel: 'query event',
		run: (db, event: Omit<QueryEvent, 'id'>) => {
			const id = recordQueryEvent(db, event);
			logger.debug(`Buffered query event: ${id}`, LOG_CONTEXT, {
				sessionId: event.sessionId,
				agentType: event.agentType,
				source: event.source,
				duration: event.duration,
			});
			// Broadcast happens in the flush listener once the batch commits.
			return id;
		},
	});

	registerStatsWrite({
		channel: 'stats:start-autorun',
		op: 'startAutoRun',
		table: 'auto_run',
		disabledLabel: 'Auto Run session start',
		run: (db, session: Omit<AutoRunSession, 'id' | 'duration'>) => {
			const id = db.insertAutoRunSession({ ...session, duration: 0 });
			logger.info(`Started Auto Run session: ${id}`, LOG_CONTEXT, {
				sessionId: session.sessionId,
				documentPath: session.documentPath,
				kind: session.kind,
			});
			return id;
		},
	});

	registerStatsWrite({
		channel: 'stats:end-autorun',
		op: 'endAutoRun',
		table: 'auto_run',
		checkEnabled: false,
		run: (db, id: string, duration: number, tasksCompleted: number, tasksTotal?: number) => {
			const updated = db.finishAutoRunSession(
				id,
				duration,
				tasksCompleted,
				typeof tasksTotal === 'number' && Number.isFinite(tasksTotal) ? tasksTotal : undefined
			);
			if (updated) {
				logger.info(`Ended Auto Run session: ${id}`, LOG_CONTEXT, { duration, tasksCompleted });
			} else {
				logger.warn(`Auto Run session not found: ${id}`, LOG_CONTEXT);
			}
			// Flush Cue telemetry outbox fire-and-forget on autorun completion.
			void import('../../cue/cue-telemetry')
				.then((m) => m.flushTelemetry({ reason: 'autorun' }))
				.catch((error) => {
					void captureException(error, { operation: 'stats:end-autorun.flushTelemetry' });
				});
			return updated;
		},
	});

	registerStatsWrite({
		channel: 'stats:record-task',
		op: 'recordTask',
		table: 'auto_run',
		disabledLabel: 'Auto Run task',
		run: (db, task: Omit<AutoRunTask, 'id'>) => {
			const id = db.insertAutoRunTask(task);
			logger.debug(`Recorded Auto Run task: ${id}`, LOG_CONTEXT, {
				autoRunSessionId: task.autoRunSessionId,
				taskIndex: task.taskIndex,
				success: task.success,
			});
			return id;
		},
	});

	registerStatsWrite({
		channel: 'stats:record-session-created',
		op: 'recordSessionCreated',
		table: 'session_lifecycle',
		requireReady: true,
		disabledLabel: 'session creation',
		run: (db, event: Omit<SessionLifecycleEvent, 'id' | 'closedAt' | 'duration'>) => {
			const id = db.recordSessionCreated(event);
			logger.debug(`Recorded session created: ${event.sessionId}`, LOG_CONTEXT, {
				agentType: event.agentType,
				projectPath: event.projectPath,
			});
			return id;
		},
	});

	registerStatsWrite({
		channel: 'stats:record-session-closed',
		op: 'recordSessionClosed',
		table: 'session_lifecycle',
		checkEnabled: false,
		requireReady: true,
		skipResult: false,
		run: (db, sessionId: string, closedAt: number) => {
			const updated = db.recordSessionClosed(sessionId, closedAt);
			if (updated) {
				logger.debug(`Recorded session closed: ${sessionId}`, LOG_CONTEXT);
			}
			return updated;
		},
	});

	registerStatsWrite({
		channel: 'stats:record-resilience',
		op: 'recordResilience',
		table: 'resilience',
		disabledLabel: 'resilience event',
		run: (db, event: ResilienceEvent) => db.recordResilienceEvent(event),
	});

	registerStatsWrite({
		channel: 'stats:record-auto-drive',
		op: 'recordAutoDrive',
		table: 'auto_drive',
		disabledLabel: 'Auto Drive event',
		run: (db, event: AutoDriveEvent) => db.recordAutoDriveEvent(event),
	});

	// The refusal itself is written in main when its turn ends; only the renderer
	// that asks the message again knows what came of that.
	registerStatsWrite({
		channel: 'stats:set-refusal-outcome',
		op: 'setRefusalOutcome',
		table: 'refusals',
		requireReady: true,
		skipResult: false,
		run: (db, id: string, outcome: RefusalOutcome) => db.setRefusalOutcome(id, outcome),
	});

	registerStatsWrite({
		channel: 'stats:record-wizard-run',
		op: 'recordWizardRun',
		table: 'wizard_runs',
		disabledLabel: 'wizard run',
		run: (db, run: WizardRun) => db.recordWizardRun(run),
	});

	registerStatsWrite({
		channel: 'stats:record-pianola',
		op: 'recordPianola',
		table: 'pianola',
		disabledLabel: 'Pianola event',
		run: (db, event: PianolaEvent) => db.recordPianolaEvent(event),
	});

	registerStatsWrite({
		channel: 'stats:record-shortcut-usage',
		op: 'recordShortcutUsage',
		table: 'shortcut_usage',
		requireReady: true,
		run: (db, firedAt: number, shortcutId?: unknown) =>
			db.incrementShortcutUsage(
				firedAt,
				typeof shortcutId === 'string' && shortcutId.length > 0 ? shortcutId : undefined
			),
	});

	registerStatsWrite({
		channel: 'stats:record-image-annotation',
		op: 'recordImageAnnotation',
		table: 'image_annotations',
		disabledLabel: 'image annotation',
		run: (db, createdAt: number) => {
			const id = db.insertImageAnnotation(createdAt);
			logger.debug(`Recorded image annotation: ${id}`, LOG_CONTEXT);
			return id;
		},
	});

	// --- Read handlers ---

	registerStatsRead(
		'stats:get-stats',
		'getStats',
		(range: StatsTimeRange, filters?: StatsFilters) => getStatsDB().getQueryEvents(range, filters)
	);
	registerStatsRead('stats:get-autorun-sessions', 'getAutoRunSessions', (range: StatsTimeRange) =>
		getStatsDB().getAutoRunSessions(range)
	);
	registerStatsRead(
		'stats:get-autorun-turns-by-hour',
		'getAutoRunTurnsByHour',
		(range: StatsTimeRange) => getStatsDB().getAutoRunTurnsByHour(range)
	);
	registerStatsRead('stats:get-aggregation', 'getAggregation', (range: StatsTimeRange) =>
		getStatsDB().getAggregatedStats(range)
	);
	// What every model other than a provider's own did in a range: the Models
	// tab's one read, and the same record `maestro-cli stats models` prints.
	registerStatsRead('stats:get-model-usage', 'getModelUsage', (range?: StatsTimeRange) =>
		readModelUsage(range)
	);
	// Lifetime token totals per provider, over every recorded turn. The same
	// rows the leaderboard submits; the share card's Total Tokens reads them.
	registerStatsRead(
		'stats:get-token-totals-by-agent-type',
		'getTokenTotalsByAgentType',
		(): AgentTypeTokenTotals[] => getStatsDB().getTokenTotalsByAgentType()
	);
	registerStatsRead(
		'stats:get-delegation-totals',
		'getDelegationTotals',
		(range: StatsTimeRange = 'all'): DelegationTotals => getDelegationTotals(range)
	);
	registerStatsRead('stats:get-season-review', 'getSeasonReview', (): SeasonReviewStats | null =>
		settingsStore ? getSeasonReview(settingsStore) : null
	);
	registerStatsRead(
		'stats:get-delegation-by-day',
		'getDelegationByDay',
		(range: StatsTimeRange = 'all'): DelegationDay[] => getDelegationByDay(range)
	);
	registerStatsRead(
		'stats:get-indexing-state',
		'getIndexingState',
		(): StatsIndexingState => getStatsIndexingState()
	);
	registerStatsRead(
		'stats:get-token-usage',
		'getTokenUsage',
		(query: TokenUsageQuery = {}, force: boolean = false, waitForRemote: boolean = false) =>
			getTokenUsageAggregate(query, force, { waitForRemote: waitForRemote === true })
	);
	registerStatsRead(
		'stats:export',
		'export',
		(
			range: StatsTimeRange,
			format: UsageExportFormat,
			filePath: string
		): Promise<UsageExportResult> =>
			import('../../stats/usage-export').then(({ exportUsageData }) =>
				exportUsageData({
					range,
					format,
					filePath,
					settingsStore: settingsStore ?? { get: () => undefined },
					appVersion: app.getVersion(),
				})
			)
	);
	registerStatsRead('stats:get-database-size', 'getDatabaseSize', () =>
		getStatsDB().getDatabaseSize()
	);
	registerStatsRead('stats:get-resilience', 'getResilience', (range: StatsTimeRange) =>
		getStatsDB().getResilienceEvents(range)
	);
	registerStatsRead('stats:get-auto-drive', 'getAutoDrive', (range: StatsTimeRange) =>
		getStatsDB().getAutoDriveEvents(range)
	);
	registerStatsRead('stats:get-refusals', 'getRefusals', (range: StatsTimeRange) =>
		getRefusalStats(range)
	);
	// Past refusals, read from the transcripts. A person starts it; nothing else does.
	registerStatsRead('stats:start-refusal-import', 'startRefusalImport', (days: number) =>
		startRefusalImport(days, settingsStore)
	);
	registerStatsRead('stats:get-refusal-import', 'getRefusalImport', getRefusalImport);
	registerStatsRead('stats:cancel-refusal-import', 'cancelRefusalImport', cancelRefusalImport);
	registerStatsRead('stats:get-wizard-runs', 'getWizardRuns', (range: StatsTimeRange) =>
		getStatsDB().getWizardRuns(range)
	);
	registerStatsRead('stats:get-pianola', 'getPianola', (range: StatsTimeRange) =>
		getStatsDB().getPianolaEvents(range)
	);
	registerStatsRead('stats:get-session-lifecycle', 'getSessionLifecycle', (range: StatsTimeRange) =>
		getStatsDB().getSessionLifecycleEvents(range)
	);
	registerStatsRead(
		'stats:get-shortcut-usage-by-day',
		'getShortcutUsageByDay',
		(range: StatsTimeRange) => getStatsDB().getShortcutUsageByDay(range)
	);
	registerStatsRead(
		'stats:get-shortcut-usage-total',
		'getShortcutUsageTotal',
		(range: StatsTimeRange) => getStatsDB().getShortcutUsageTotal(range)
	);
	registerStatsRead(
		'stats:get-shortcut-usage-by-shortcut',
		'getShortcutUsageByShortcut',
		(range: StatsTimeRange) => getStatsDB().getShortcutUsageByShortcut(range)
	);
	registerStatsRead('stats:get-initialization-result', 'getInitializationResult', () =>
		getStatsDB().getInitializationResult()
	);
	registerStatsRead('stats:clear-initialization-result', 'clearInitializationResult', () => {
		getStatsDB().clearInitializationResult();
		return true;
	});
}
