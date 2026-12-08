/**
 * Codex visualization IPC: build and register the isolated document for one
 * `visualize` content reference. The renderer gets back an id and revision and
 * loads the document through the Concerto scheme (or the web route).
 *
 * `openInBrowser` writes the same visualization as a standalone page and opens
 * it in the system browser; `maestro-cli open-visualization` reaches the same
 * `exportCodexVisualization()` over the WebSocket bridge.
 */

import { ipcMain, shell } from 'electron';
import { exportCodexVisualization, loadCodexVisualization } from '../../codex-visualization';
import type {
	CodexVisualizationExportResult,
	CodexVisualizationLoadRequest,
	CodexVisualizationLoadResult,
} from '../../../shared/codexVisualization';

export function registerCodexVisualizationHandlers(): void {
	ipcMain.handle(
		'codexVisualization:load',
		async (_event, request: CodexVisualizationLoadRequest): Promise<CodexVisualizationLoadResult> =>
			loadCodexVisualization(request)
	);
	ipcMain.handle(
		'codexVisualization:openInBrowser',
		async (
			_event,
			request: CodexVisualizationLoadRequest
		): Promise<CodexVisualizationExportResult> =>
			// Only the fields the load request names cross the wire: the renderer
			// never picks where the page is written.
			exportCodexVisualization(
				{ sessionId: request?.sessionId, path: request?.path, title: request?.title, open: true },
				(target) => shell.openPath(target)
			)
	);
}
