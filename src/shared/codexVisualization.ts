/**
 * Wire types for rendering a Codex `visualize` content reference inline.
 * See `src/main/codex-visualization.ts` for how the document is built.
 */

export interface CodexVisualizationLoadRequest {
	/** The agent that wrote the reference; picks its CODEX_HOME and SSH status. */
	sessionId?: string;
	/** Absolute path to the HTML fragment, as written in the reference. */
	path: string;
	title?: string;
}

/**
 * Why a visualization could not be rendered inline. Every failure falls back
 * to the file chip, so the reason only decides what the chip's hover says.
 */
export type CodexVisualizationFailure = 'remote' | 'no-runtime' | 'not-found' | 'invalid';

export type CodexVisualizationLoadResult =
	| { ok: true; id: string; revision: number }
	| { ok: false; reason: CodexVisualizationFailure; message: string };

/**
 * Write a visualization as a standalone page: the shell Codex's `render.py`
 * builds around the same frame, so it runs in any browser on its own (and,
 * unlike the inline frame, keeps widget state in that browser's storage).
 */
export interface CodexVisualizationExportRequest extends CodexVisualizationLoadRequest {
	/** Absolute file to write. Default: one stable temp file per fragment path. */
	outputPath?: string;
	/** Open the written page in the system's default browser. */
	open?: boolean;
}

export type CodexVisualizationExportResult =
	| {
			ok: true;
			/** The standalone page that was written. */
			path: string;
			opened: boolean;
			/** Why the page was written but could not be opened. */
			openError?: string;
	  }
	| { ok: false; reason: CodexVisualizationFailure; message: string };

/** Largest height the bridge may ask for, matching Codex's own shell. */
export const MAX_CODEX_VISUALIZATION_HEIGHT = 10_000;
