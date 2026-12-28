/**
 * `maestro-cli open-visualization` - the "Open in browser" button on a Codex
 * `visualize` frame, for an agent. Writes the fragment as the standalone page
 * Codex's own `render.py` exports (its shell hosting the sandboxed frame) and
 * opens it in the system's default browser. `--no-open` only writes it, and
 * `--output` names the file instead of the default temp location.
 *
 * The agent only decides which CODEX_HOME supplies the visualize plugin: its
 * own account dir first, then `~/.codex`. With no agent resolvable from the
 * flag, the shell, or the path, the default home is used.
 */

import { withMaestroClient } from '../services/maestro-client';
import { ExitCode, exitCodeForError, exitWith } from '../exit-codes';
import { resolveCliPath } from '../utils/parse';
import { resolveTargetAgent } from '../utils/owning-agent';
import type { CodexVisualizationExportResult } from '../../shared/codexVisualization';

/** Reading the plugin and writing the page is quick; this only bounds a stuck app. */
const OPEN_TIMEOUT_MS = 30_000;

interface OpenVisualizationOptions {
	agent?: string;
	title?: string;
	output?: string;
	/** Commander turns `--no-open` into `open: false`; absent means open. */
	open?: boolean;
	json?: boolean;
}

function fail(message: string, json: boolean | undefined, code = ExitCode.GeneralError): never {
	if (json) console.log(JSON.stringify({ success: false, error: message }));
	else console.error(`Error: ${message}`);
	exitWith(code);
}

export async function openVisualization(
	fragmentPath: string,
	options: OpenVisualizationOptions
): Promise<void> {
	const absolutePath = resolveCliPath(fragmentPath);
	const resolved = resolveTargetAgent(absolutePath, options.agent);
	if ('error' in resolved && options.agent) fail(resolved.error, options.json);
	const sessionId = 'agent' in resolved ? resolved.agent.id : undefined;

	let result: CodexVisualizationExportResult;
	try {
		result = await withMaestroClient((client) =>
			client.sendCommand(
				{
					type: 'codex_visualization_open',
					path: absolutePath,
					sessionId,
					title: options.title,
					outputPath: options.output ? resolveCliPath(options.output) : undefined,
					open: options.open !== false,
				},
				'codex_visualization_open_result',
				OPEN_TIMEOUT_MS
			)
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (options.json) console.log(JSON.stringify({ success: false, error: message }));
		else console.error(`Error: ${message}`);
		exitWith(exitCodeForError(error));
	}

	if (!result.ok) fail(result.message, options.json);

	// Written but not opened, when opening was asked for, is a failure a script
	// must be able to see; the path still comes back so the page is usable.
	const openFailed = options.open !== false && !result.opened;
	if (options.json) {
		console.log(
			JSON.stringify({
				success: !openFailed,
				path: result.path,
				opened: result.opened,
				...(result.openError ? { openError: result.openError } : {}),
			})
		);
	} else {
		console.log(`Visualization page written: ${result.path}`);
		if (result.opened) console.log('Opened in the default browser.');
		else if (openFailed) console.error(`Could not open it: ${result.openError ?? 'unknown error'}`);
	}
	if (openFailed) exitWith(ExitCode.GeneralError);
}
