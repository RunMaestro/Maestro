/**
 * Preload API for Codex `visualize` content references.
 */

import { ipcRenderer } from 'electron';
import type {
	CodexVisualizationExportResult,
	CodexVisualizationLoadRequest,
	CodexVisualizationLoadResult,
} from '../../shared/codexVisualization';

export function createCodexVisualizationApi() {
	return {
		/** Build and register the isolated document for one visualization. */
		load: (request: CodexVisualizationLoadRequest): Promise<CodexVisualizationLoadResult> =>
			ipcRenderer.invoke('codexVisualization:load', request),
		/** Write the visualization as a standalone page and open it in the system browser. */
		openInBrowser: (
			request: CodexVisualizationLoadRequest
		): Promise<CodexVisualizationExportResult> =>
			ipcRenderer.invoke('codexVisualization:openInBrowser', request),
	};
}

export type CodexVisualizationApi = ReturnType<typeof createCodexVisualizationApi>;
