/**
 * Dataview WebSocket handler: `dataview_command`, the CLI half of Dataview (`maestro-cli dataview ...`,
 * D8, DV-13).
 *
 * One message carrying an `action`, answered by the SAME DataviewService request methods the
 * `dataview:*` IPC handlers call, so a CLI result is the result the preview shows. The request fields
 * travel as the message's own fields and the service validates them (a bad request throws, and the
 * reply carries the error). `refresh` goes through `refreshDataviewNote()`, which asks the main window. While
 * the `dataview` Encore Feature is off the service refuses every action, and the reply carries that refusal.
 *
 * The trust actions (`trust`, `untrust`, `trusted`, D3, D8) edit which vaults run scripts, `refresh` runs
 * them, and `open` starts an app on this computer. They answer the CLI's secret-authenticated connection
 * only, never a browser client (DataviewJS is desktop only).
 */

import { logger } from '../../../utils/logger';
import { ensureDataviewService, refreshDataviewNote } from '../../../ipc/handlers/dataview';
import { LOG_CONTEXT } from './shared';
import type { DataviewCommandAction } from '../../../../shared/dataview';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

const ACTIONS: ReadonlySet<string> = new Set<DataviewCommandAction>([
	'query',
	'queryInline',
	'queryFile',
	'status',
	'rebuild',
	'rendered',
	'refresh',
	'open',
	'trust',
	'untrust',
	'trusted',
]);

/** Actions that answer `maestro-cli` connections only. */
const CLI_ONLY_ACTIONS: ReadonlySet<string> = new Set<DataviewCommandAction>([
	'refresh',
	'open',
	'trust',
	'untrust',
	'trusted',
]);

function field<T>(message: WebClientMessage, key: string): T {
	return message[key] as T;
}

async function run(action: DataviewCommandAction, message: WebClientMessage): Promise<unknown> {
	const service = await ensureDataviewService();
	const filePath = field<string>(message, 'filePath');
	const agentId = field<string>(message, 'agentId');
	switch (action) {
		case 'query':
			return service.query({
				filePath,
				agentId,
				source: field(message, 'source'),
				// `tasks` runs the source as an Obsidian Tasks query (`maestro-cli dataview tasks`).
				language: field(message, 'language'),
			});
		case 'queryInline':
			return service.queryInline({ filePath, agentId, expression: field(message, 'expression') });
		case 'queryFile':
			return service.queryFile({ filePath, agentId, block: field(message, 'block') });
		case 'status':
			return service.indexStatus({
				root: field(message, 'root'),
				agentId: field(message, 'agentId'),
			});
		case 'rebuild':
			return service.rebuildIndex({ root: field(message, 'root'), agentId });
		case 'rendered':
			return service.noteRenderStatus({ filePath, agentId });
		case 'refresh':
			return refreshDataviewNote({ filePath, agentId });
		case 'open':
			return service.openInObsidian({ filePath });
		case 'trust':
			return service.trustRoot({ root: field(message, 'root') });
		case 'untrust':
			return service.untrustRoot({ root: field(message, 'root') });
		case 'trusted':
			return service.trustedRootList();
	}
}

export async function handleDataviewCommand(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const reply = (payload: Record<string, unknown>) => {
		ctx.send(client, { type: 'dataview_result', ...payload, requestId: message.requestId });
	};

	const action = typeof message.action === 'string' ? message.action : '';
	if (!ACTIONS.has(action)) {
		reply({ success: false, error: `Unknown Dataview action: ${action || '(none)'}` });
		return;
	}
	if (CLI_ONLY_ACTIONS.has(action) && client.cli !== true) {
		reply({ success: false, error: `Dataview ${action} is available to maestro-cli only` });
		return;
	}
	logger.info(`[Web] Received dataview_command: action=${action}`, LOG_CONTEXT);

	try {
		reply({ success: true, response: await run(action as DataviewCommandAction, message) });
	} catch (error) {
		reply({ success: false, error: error instanceof Error ? error.message : String(error) });
	}
}
