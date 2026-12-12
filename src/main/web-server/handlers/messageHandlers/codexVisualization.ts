/**
 * Codex visualization WebSocket message handler.
 *
 * Handles: codex_visualization_open. The CLI's route (`maestro-cli
 * open-visualization`) to the same `exportCodexVisualization()` the frame's
 * "Open in browser" button runs over IPC, so both write the byte-identical page.
 */

import { shell } from 'electron';
import { exportCodexVisualization } from '../../../codex-visualization';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

/**
 * Handle codex_visualization_open - write the standalone page for one fragment
 * and, unless `open` is false, open it in the system browser. `outputPath` is
 * where the CLI wants the file instead of the default temp location.
 */
export async function handleCodexVisualizationOpen(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const str = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
	const result = await exportCodexVisualization(
		{
			sessionId: str(message.sessionId),
			path: str(message.path) ?? '',
			title: str(message.title),
			outputPath: str(message.outputPath),
			open: message.open !== false,
		},
		(target) => shell.openPath(target)
	).catch((error: unknown) => ({
		ok: false as const,
		reason: 'invalid' as const,
		message: error instanceof Error ? error.message : String(error),
	}));
	ctx.send(client, {
		type: 'codex_visualization_open_result',
		...result,
		requestId: message.requestId,
	});
}
