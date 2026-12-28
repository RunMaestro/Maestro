/**
 * System Log Viewer WebSocket message handlers.
 *
 * Handles: system_logs, system_logs_clear. The CLI's route (`maestro-cli logs`)
 * to `readSystemLogs()` and `clearSystemLogs()`, the same reads and the same
 * clear the System Log Viewer performs.
 *
 * `system_logs_read` is the older read of Maestro's own log. It is part of typed
 * protocol version 1, so a client that knows only that one still gets an answer.
 *
 * CLI only. Log entries carry paths, prompts, and error detail; the web
 * interface has the viewer itself and no reason to pull the raw buffer.
 */

import { clearSystemLogs, readSystemLogs } from '../../../system-logs';
import { logger } from '../../../utils/logger';
import { parseSystemLogsQuery } from '../../../../shared/logSources';
import { LOG_LEVEL_PRIORITY, type MainLogLevel } from '../../../../shared/logger-types';
import { LOG_CONTEXT, type MessageHandlerFn } from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

function refuseNonCli(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage,
	resultType: string
): boolean {
	if (client.cli) return false;
	logger.warn(`Refused ${message.type} from non-CLI client ${client.id}`, LOG_CONTEXT);
	ctx.send(client, {
		type: resultType,
		success: false,
		error: 'The system log is available to maestro-cli only',
		requestId: message.requestId,
	});
	return true;
}

export async function handleSystemLogs(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	if (refuseNonCli(ctx, client, message, 'system_logs_result')) return;

	const parsed = parseSystemLogsQuery((message as { query?: unknown }).query);
	if ('error' in parsed) {
		ctx.send(client, {
			type: 'system_logs_result',
			success: false,
			error: parsed.error,
			requestId: message.requestId,
		});
		return;
	}
	try {
		const result = await readSystemLogs(parsed.query);
		ctx.send(client, {
			type: 'system_logs_result',
			success: true,
			result,
			requestId: message.requestId,
		});
	} catch (error) {
		ctx.send(client, {
			type: 'system_logs_result',
			success: false,
			error: `Failed to read the system logs: ${error instanceof Error ? error.message : String(error)}`,
			requestId: message.requestId,
		});
	}
}

/** `level` is a floor (warn means warn and error), and `limit` keeps the newest entries. */
export function handleSystemLogsRead(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const type = 'system_logs_read_result';
	if (refuseNonCli(ctx, client, message, type)) return;

	const { level, context, since, limit, requestId } = message;
	if (level !== undefined && !Object.keys(LOG_LEVEL_PRIORITY).includes(String(level))) {
		ctx.send(client, {
			type,
			success: false,
			error: `Unknown log level: ${String(level)}. Use one of: ${Object.keys(LOG_LEVEL_PRIORITY).join(', ')}`,
			requestId,
		});
		return;
	}
	let entries = logger.getLogs({
		level: level as MainLogLevel | undefined,
		context: typeof context === 'string' ? context : undefined,
	});
	if (typeof since === 'number') entries = entries.filter((entry) => entry.timestamp >= since);
	if (typeof limit === 'number' && limit >= 1) entries = entries.slice(-Math.floor(limit));
	ctx.send(client, { type, success: true, entries, requestId });
}

export function handleSystemLogsClear(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	if (refuseNonCli(ctx, client, message, 'system_logs_clear_result')) return;

	clearSystemLogs();
	ctx.send(client, {
		type: 'system_logs_clear_result',
		success: true,
		requestId: message.requestId,
	});
}

export const SYSTEM_LOGS_HANDLERS: Record<string, MessageHandlerFn> = {
	system_logs: handleSystemLogs,
	system_logs_read: handleSystemLogsRead,
	system_logs_clear: handleSystemLogsClear,
};
