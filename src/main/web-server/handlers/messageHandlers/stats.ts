/**
 * Stats domain WebSocket message handlers.
 *
 * Extracted from WebSocketMessageHandler.ts. Handles:
 * get_stats_aggregation, get_model_usage, get_token_usage, get_lifetime_usage,
 * get_leaderboard_standing, get_project_token_usage, get_stats_indexing, stats_query,
 * get_achievements, generate_director_notes_synopsis.
 */

import { app } from 'electron';
import { getStatsDB } from '../../../stats/singleton';
import { runReadonlyStatsQuery } from '../../../stats/readonly-query';
import { readModelUsage } from '../../../local-models/model-usage';
import { isStatsTimeRange, STATS_TIME_RANGES } from '../../../../shared/stats-types';
import { tokenUsageQueryForRange } from '../../../../shared/tokenUsage';
import {
	getProjectTokenUsage,
	getTokenUsageAggregate,
} from '../../../stats/token-usage/token-usage-accessor';
import {
	MAX_PROJECT_TOKEN_USAGE_PROJECTS,
	PROJECT_TOKEN_USAGE_FAILED,
	parseProjectTokenUsageRequest,
	projectTokenUsageFailureFrame,
	projectTokenUsageReplyFrame,
} from '../../../../shared/projectTokenUsage';
import { getLifetimeUsage } from '../../../stats/lifetime-usage/lifetime-usage-service';
import { readLeaderboardStanding } from '../../../leaderboard/standing';
import { leaderboardUserAgent } from '../../../leaderboard/sync';
import { getSettingsStore } from '../../../stores';
import { isEncoreFeatureEnabled } from '../../../../shared/encoreFeatureDefaults';
import { getStatsIndexingState } from '../../../stats/stats-indexing';
import { logger } from '../../../utils/logger';
import { captureException } from '../../../utils/sentry';
import { invokeCallbackReply, type MessageHandlerFn } from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

const LOG_CONTEXT = '[StatsHandlers]';

/**
 * Refuse a stats read while Usage & Stats is off, the way the desktop never
 * opens the dashboard then. Returns true when the request was refused.
 */
function refuseWhenUsageStatsOff(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): boolean {
	if (isEncoreFeatureEnabled(getSettingsStore(), 'usageStats')) return false;
	ctx.sendError(
		client,
		'Usage & Stats is turned off. Run `maestro-cli encore enable usageStats` first.',
		{ requestId: message.requestId }
	);
	return true;
}

/**
 * Handle get_stats_aggregation message - return the Usage Dashboard's
 * aggregated stats (query counts, durations, per-agent/day/hour breakdowns)
 * for a time range. Reads the main-process stats singleton directly.
 */
export function handleGetStatsAggregation(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	if (refuseWhenUsageStatsOff(ctx, client, message)) return;
	const range = (message.range as string) || 'week';

	if (!isStatsTimeRange(range)) {
		ctx.sendError(client, `Invalid range. Must be one of: ${STATS_TIME_RANGES.join(', ')}`);
		return;
	}

	try {
		const data = getStatsDB().getAggregatedStats(range);
		ctx.send(client, {
			type: 'stats_aggregation',
			data,
			requestId: message.requestId,
			timestamp: Date.now(),
		});
	} catch (error) {
		ctx.sendError(
			client,
			`Failed to get stats aggregation: ${error instanceof Error ? error.message : String(error)}`
		);
	}
}

/**
 * Handle get_model_usage message - what every model other than a provider's
 * own did in a range, per source, task and agent, with System One's decisions
 * and the token proxy's totals (`maestro-cli stats models`). The same record
 * the `stats:get-model-usage` IPC channel answers with. A range that is not
 * one of the six is an error; none reads the week.
 *
 * A failure answers under the reply's own type with the request's id, so the
 * caller hears it at once: an `error` message carries no id, and a CLI waiting
 * on `model_usage` would sit out its whole timeout.
 */
export async function handleGetModelUsage(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const reply = { type: 'model_usage', requestId: message.requestId, timestamp: Date.now() };
	try {
		ctx.send(client, { ...reply, success: true, data: await readModelUsage(message.range) });
	} catch (error) {
		ctx.send(client, {
			...reply,
			success: false,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/**
 * Handle get_token_usage message - the Usage Dashboard's Tokens payload (totals,
 * breakdowns, and per-call token speed) for a time range, read from the
 * agents' transcripts by the same accessor the Tokens tab uses.
 */
export function handleGetTokenUsage(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	if (refuseWhenUsageStatsOff(ctx, client, message)) return;
	const range = (message.range as string) || 'week';
	if (!isStatsTimeRange(range)) {
		ctx.sendError(client, `Invalid range. Must be one of: ${STATS_TIME_RANGES.join(', ')}`);
		return;
	}

	// A script asking (`maestro-cli stats-tokens`) wants the whole number, so this
	// read waits for the agents on another computer to be counted.
	getTokenUsageAggregate(tokenUsageQueryForRange(range), message.force === true, {
		waitForRemote: true,
	})
		.then((data) => {
			ctx.send(client, {
				type: 'token_usage',
				data,
				requestId: message.requestId,
				timestamp: Date.now(),
			});
		})
		.catch((error) => {
			ctx.sendError(
				client,
				`Failed to get token usage: ${error instanceof Error ? error.message : String(error)}`
			);
		});
}

/**
 * Handle get_lifetime_usage - the lifetime totals About Maestro's Global
 * Statistics shows (per provider, per source, the first-use date, and the
 * agents not counted), from the lifetime usage service the About panel reads.
 * A script asking wants the whole number, so this waits for the agents on other
 * computers to be counted. Not gated on Usage & Stats, as the About panel is not.
 */
export function handleGetLifetimeUsage(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	getLifetimeUsage({ waitForRemote: true })
		.then((data) => {
			ctx.send(client, {
				type: 'lifetime_usage',
				data,
				requestId: message.requestId,
				timestamp: Date.now(),
			});
		})
		.catch((error) => {
			ctx.sendError(
				client,
				`Failed to get lifetime usage: ${error instanceof Error ? error.message : String(error)}`,
				{ requestId: message.requestId }
			);
		});
}

/**
 * Handle get_leaderboard_standing - the registered conductor's rank and the
 * conductors directly ahead and behind (`maestro-cli leaderboard-standing`).
 * The same read as About Maestro's standing strip. An install that is not
 * registered gets a `success: false` reply and no request leaves the machine.
 */
export function handleGetLeaderboardStanding(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	readLeaderboardStanding({
		registration: getSettingsStore().get('leaderboardRegistration'),
		userAgent: leaderboardUserAgent(app.getVersion()),
	})
		.then((data) => {
			ctx.send(client, {
				type: 'leaderboard_standing',
				data,
				requestId: message.requestId,
				timestamp: Date.now(),
			});
		})
		.catch((error) => {
			ctx.sendError(
				client,
				`Failed to get leaderboard standing: ${error instanceof Error ? error.message : String(error)}`,
				{ requestId: message.requestId }
			);
		});
}

/**
 * Handle get_project_token_usage - a Federation peer asking for the token usage
 * of its agents' projects on this machine (`projectTokenUsage()` over this
 * desktop's own session storages). Only numbers go back, never transcript text.
 * Not gated on this machine's Usage & Stats: the peer's dashboard is the one
 * reading, and the read touches no stats table.
 */
export function handleGetProjectTokenUsage(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const projects = parseProjectTokenUsageRequest(message as Record<string, unknown>);
	const reply = (frame: Record<string, unknown>): void => {
		ctx.send(client, { ...frame, requestId: message.requestId, timestamp: Date.now() });
	};
	if (!projects) {
		reply(
			projectTokenUsageFailureFrame(
				`Name 1 to ${MAX_PROJECT_TOKEN_USAGE_PROJECTS} projects, each with a provider and a path.`
			)
		);
		return;
	}
	getProjectTokenUsage(projects)
		.then((usage) => reply(projectTokenUsageReplyFrame(usage)))
		.catch((error) => {
			// The message can name this machine's paths: it goes to this machine's log
			// and Sentry, and the peer gets a generic error.
			logger.error('Token usage read for a peer failed', LOG_CONTEXT, {
				error: error instanceof Error ? error.message : String(error),
			});
			void captureException(error, { operation: 'tokenUsage:peerAnswer' });
			reply(projectTokenUsageFailureFrame(PROJECT_TOKEN_USAGE_FAILED));
		});
}

/**
 * Handle get_stats_indexing message - the progress of the long transcript
 * scans behind the usage caches (`maestro-cli stats-indexing`). State lives in
 * the main process, so this answers with no renderer round trip.
 */
export function handleGetStatsIndexing(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	ctx.send(client, {
		type: 'stats_indexing',
		data: getStatsIndexingState(),
		requestId: message.requestId,
		timestamp: Date.now(),
	});
}

/**
 * Handle stats_query message - run a single read-only SQL statement against
 * the stats database and return the rows. Read-only enforcement lives in
 * runReadonlyStatsQuery (dedicated readonly connection + single-statement +
 * stmt.readonly assertion).
 */
export function handleStatsQuery(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	if (refuseWhenUsageStatsOff(ctx, client, message)) return;
	const sql = message.sql as string | undefined;
	const params = Array.isArray(message.params) ? (message.params as unknown[]) : [];

	if (!sql || typeof sql !== 'string') {
		ctx.sendError(client, 'Missing required "sql" string for stats_query');
		return;
	}

	try {
		const result = runReadonlyStatsQuery(sql, params);
		ctx.send(client, {
			type: 'stats_query_result',
			columns: result.columns,
			rows: result.rows,
			rowCount: result.rowCount,
			truncated: result.truncated,
			requestId: message.requestId,
			timestamp: Date.now(),
		});
	} catch (error) {
		ctx.sendError(
			client,
			`Stats query failed: ${error instanceof Error ? error.message : String(error)}`
		);
	}
}

/**
 * Handle get_achievements message - fetch achievement data
 */
export function handleGetAchievements(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'getAchievements',
		notConfigured: 'Achievements not available',
		replyType: 'achievements',
		invoke: (cb) => cb(),
		formatReply: (achievements) => ({ achievements, timestamp: Date.now() }),
		errorPrefix: 'Failed to get achievements',
	});
}

/**
 * Handle generate_director_notes_synopsis - generate AI synopsis via batch-mode agent
 */
export function handleGenerateDirectorNotesSynopsis(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const lookbackDays = (message.lookbackDays as number) || 7;
	const provider = (message.provider as string) || 'claude-code';
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'generateDirectorNotesSynopsis',
		notConfigured: "Director's Notes synopsis generation not available",
		replyType: 'generate_director_notes_synopsis_result',
		invoke: (cb) =>
			cb(lookbackDays, provider, client.cli !== true || client.federationPeer === true),
		formatReply: (result) => ({ ...result, timestamp: Date.now() }),
		errorMode: 'typed',
		errorPrefix: 'Synopsis generation failed',
	});
}

export const STATS_HANDLERS: Record<string, MessageHandlerFn> = {
	get_stats_aggregation: handleGetStatsAggregation,
	get_model_usage: handleGetModelUsage,
	get_token_usage: handleGetTokenUsage,
	get_lifetime_usage: handleGetLifetimeUsage,
	get_leaderboard_standing: handleGetLeaderboardStanding,
	get_project_token_usage: handleGetProjectTokenUsage,
	get_stats_indexing: handleGetStatsIndexing,
	stats_query: handleStatsQuery,
	get_achievements: handleGetAchievements,
	generate_director_notes_synopsis: handleGenerateDirectorNotesSynopsis,
};
