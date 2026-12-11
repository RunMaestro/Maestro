// Cue pipeline commands - list / get / export / add / replace / remove
// pipeline entries from `cue-pipeline-layout.json`. Goes through the running
// Maestro daemon so layout edits are atomic and don't race with the desktop
// app's own writes.
//
// While the Pipeline Graph is open, the renderer's in-memory state is the
// authoritative source of truth and will overwrite CLI edits on its next
// save. Surface to the user via documentation; we don't gate here.

import * as fs from 'fs';
import { ExitCode, exitWith } from '../exit-codes';
import {
	renamePipelineOnDisk,
	type RenamePipelineResult,
} from '../../main/cue/cue-pipeline-rename';
import {
	MaestroNotRunningError,
	withMaestroClient,
	type MaestroClient,
} from '../services/maestro-client';
import { diskFallbackPeer, exitIfMaestroNotRunning } from '../services/session-command';
import { applyDataDirOption, requireDataDirOrExit } from '../services/data-dir-option';
import { readSessions } from '../services/storage';
import { resolvePolicyDataDir, shouldUseDesktopPolicyBridge } from '../services/cue-policy-cli';

interface CommonOptions {
	json?: boolean;
}
interface AddOptions extends CommonOptions {
	from: string;
	force?: boolean;
}
interface ReplaceOptions extends CommonOptions {
	from: string;
}
interface RemoveOptions extends CommonOptions {
	force?: boolean;
}
export interface RenameOptions extends CommonOptions {
	dataDir?: string;
}

interface PipelineEntry {
	id: string;
	name: string;
	color?: string;
	nodes?: unknown[];
	edges?: unknown[];
}

function readPipelineFile(filePath: string): unknown {
	const raw = fs.readFileSync(filePath, 'utf-8');
	try {
		return JSON.parse(raw);
	} catch (err) {
		throw new Error(
			`Failed to parse ${filePath} as JSON: ${err instanceof Error ? err.message : String(err)}`
		);
	}
}

function reportError(message: string, options: CommonOptions): never {
	if (options.json) {
		console.log(JSON.stringify({ type: 'error', error: message }));
	} else {
		console.error(`Error: ${message}`);
	}
	exitWith(ExitCode.GeneralError);
}

/**
 * What a headless host says to every `cue pipeline` verb. The layout file is
 * the desktop Pipeline Graph's own document (it carries node positions and
 * colors the engine never reads), so a host does not serve it. What the engine
 * runs is each agent's `.maestro/cue.yaml`, which other verbs change without
 * the app.
 */
export const CUE_PIPELINE_HEADLESS_MESSAGE =
	'`cue pipeline` edits the desktop Pipeline Graph layout (cue-pipeline-layout.json), which the headless host (`maestro-cli host`) does not serve. ' +
	"Run it while the desktop app serves this data directory, or change what Cue runs in the agent's .maestro/cue.yaml (`cue schedule` and `cue model` edit it with no app running).";

function reportBridgeError(error: unknown, options: CommonOptions): never {
	exitIfMaestroNotRunning(error, { json: options.json, jsonExtra: { type: 'error' } });
	if (diskFallbackPeer(error) === 'headless-host')
		reportError(CUE_PIPELINE_HEADLESS_MESSAGE, options);
	return reportError(error instanceof Error ? error.message : String(error), options);
}

async function listPipelines(client: MaestroClient): Promise<PipelineEntry[]> {
	const result = await client.sendCommand<{
		type: string;
		pipelines: PipelineEntry[];
	}>({ type: 'cue_pipeline_list' }, 'cue_pipeline_list_result');
	return result.pipelines ?? [];
}

async function getPipeline(
	client: MaestroClient,
	identifier: string
): Promise<PipelineEntry | null> {
	const result = await client.sendCommand<{
		type: string;
		pipeline: PipelineEntry | null;
	}>({ type: 'cue_pipeline_get', identifier }, 'cue_pipeline_get_result');
	return result.pipeline ?? null;
}

interface MutationOk {
	ok: true;
}
interface MutationErr {
	ok: false;
	code: string;
	message: string;
}
type MutationResultPayload = MutationOk | MutationErr;

async function setPipeline(
	client: MaestroClient,
	identifier: string,
	pipeline: unknown,
	policy: 'add' | 'replace'
): Promise<MutationResultPayload> {
	const result = await client.sendCommand<{
		type: string;
		result: MutationResultPayload;
	}>({ type: 'cue_pipeline_set', identifier, pipeline, policy }, 'cue_pipeline_set_result');
	return result.result;
}

async function removePipeline(
	client: MaestroClient,
	identifier: string
): Promise<MutationResultPayload> {
	const result = await client.sendCommand<{
		type: string;
		result: MutationResultPayload;
	}>({ type: 'cue_pipeline_remove', identifier }, 'cue_pipeline_remove_result');
	return result.result;
}

// ─── Subcommands ────────────────────────────────────────────────────────────

export async function cuePipelineList(options: CommonOptions): Promise<void> {
	try {
		const pipelines = await withMaestroClient(listPipelines);

		if (options.json) {
			console.log(JSON.stringify(pipelines, null, 2));
			return;
		}

		if (pipelines.length === 0) {
			console.log('No pipelines found in cue-pipeline-layout.json.');
			return;
		}

		const lines: string[] = [`Cue Pipelines (${pipelines.length}):\n`];
		for (const p of pipelines) {
			const nodes = Array.isArray(p.nodes) ? p.nodes.length : 0;
			const edges = Array.isArray(p.edges) ? p.edges.length : 0;
			lines.push(`  ${p.name}`);
			lines.push(
				`     id: ${p.id}  |  ${nodes} node${nodes === 1 ? '' : 's'}, ${edges} edge${edges === 1 ? '' : 's'}`
			);
		}
		console.log(lines.join('\n'));
	} catch (error) {
		reportBridgeError(error, options);
	}
}

export async function cuePipelineGet(name: string, options: CommonOptions): Promise<void> {
	try {
		const pipeline = await withMaestroClient((client) => getPipeline(client, name));
		if (!pipeline) {
			reportError(`Pipeline "${name}" not found`, options);
		}

		// `get` always emits JSON to stdout - pipelines have no readable
		// non-JSON form, and this output is meant to be consumed by tooling
		// or piped into `add`/`replace --from -`.
		console.log(JSON.stringify(pipeline, null, 2));
	} catch (error) {
		reportBridgeError(error, options);
	}
}

/** `export` is just `get` - kept as a separate entry point so the help text
 *  reads naturally for users coming from "I want to back this pipeline up". */
export async function cuePipelineExport(name: string, options: CommonOptions): Promise<void> {
	return cuePipelineGet(name, options);
}

export async function cuePipelineAdd(name: string, options: AddOptions): Promise<void> {
	try {
		if (!options.from) {
			reportError('--from <file> is required', options);
		}
		const pipeline = readPipelineFile(options.from);

		const policy: 'add' | 'replace' = options.force ? 'replace' : 'add';
		const result = await withMaestroClient((client) => setPipeline(client, name, pipeline, policy));

		if (result.ok) {
			if (options.json) {
				console.log(JSON.stringify({ ok: true, identifier: name, policy }));
			} else {
				console.log(`Pipeline "${name}" ${policy === 'add' ? 'added' : 'replaced'}.`);
			}
			return;
		}
		reportError(`${result.message} (${result.code})`, options);
	} catch (error) {
		reportBridgeError(error, options);
	}
}

export async function cuePipelineReplace(name: string, options: ReplaceOptions): Promise<void> {
	try {
		if (!options.from) {
			reportError('--from <file> is required', options);
		}
		const pipeline = readPipelineFile(options.from);
		const result = await withMaestroClient((client) =>
			setPipeline(client, name, pipeline, 'replace')
		);

		if (result.ok) {
			if (options.json) {
				console.log(JSON.stringify({ ok: true, identifier: name, policy: 'replace' }));
			} else {
				console.log(`Pipeline "${name}" replaced.`);
			}
			return;
		}
		reportError(`${result.message} (${result.code})`, options);
	} catch (error) {
		reportBridgeError(error, options);
	}
}

export async function cuePipelineRemove(name: string, options: RemoveOptions): Promise<void> {
	try {
		const result = await withMaestroClient((client) => removePipeline(client, name));
		if (result.ok) {
			if (options.json) {
				console.log(JSON.stringify({ ok: true, identifier: name }));
			} else {
				console.log(`Pipeline "${name}" removed.`);
			}
			return;
		}
		reportError(`${result.message} (${result.code})`, options);
	} catch (error) {
		reportBridgeError(error, options);
	}
}

/**
 * `maestro-cli cue pipeline rename <old> <new> [--data-dir <path>] [--json]`
 *
 * Renames a pipeline across every participating `.maestro/cue.yaml` file and
 * re-keys its saved layout entry via `renamePipelineOnDisk()` (under
 * `withCueYamlLock`). Routes through the running desktop app when available
 * and no `--data-dir` is given; falls back to offline `renamePipelineOnDisk`
 * using the data directory's stored sessions when the desktop app is closed.
 */
export async function cuePipelineRename(
	oldName: string,
	newName: string,
	options: RenameOptions
): Promise<void> {
	if (options.dataDir !== undefined) {
		applyDataDirOption(options.dataDir);
		requireDataDirOrExit({ json: options.json });
	}

	const runOffline = async (): Promise<RenamePipelineResult> => {
		const dataDir = resolvePolicyDataDir({
			dataDir: options.dataDir,
			createDataDir: false,
			json: options.json,
		});
		const roots = Array.from(
			new Set(
				readSessions()
					.map((s) => s.projectRoot || s.cwd)
					.filter((root): root is string => typeof root === 'string' && root.length > 0)
			)
		);
		return renamePipelineOnDisk(roots, oldName, newName, { dataDir });
	};

	let result: RenamePipelineResult;
	let via: 'app' | 'offline' = 'offline';
	try {
		if (shouldUseDesktopPolicyBridge({ dataDir: options.dataDir, json: options.json })) {
			try {
				const response = await withMaestroClient((client) =>
					client.sendCommand<{
						type: string;
						ok: boolean;
						data?: RenamePipelineResult;
						error?: string;
					}>(
						{ type: 'cue_pipeline_rename', oldName, newName },
						'cue_pipeline_rename_result',
						15_000
					)
				);
				if (!response.ok) {
					throw new Error(response.error || 'Failed to rename pipeline');
				}
				result = response.data!;
				via = 'app';
			} catch (error) {
				if (!(error instanceof MaestroNotRunningError)) throw error;
				result = await runOffline();
			}
		} else {
			result = await runOffline();
		}
	} catch (error) {
		reportError(error instanceof Error ? error.message : String(error), options);
	}

	const succeeded = result.renamed && !result.partialFailure;
	if (options.json) {
		console.log(JSON.stringify({ ok: succeeded, via, oldName, newName, ...result }, null, 2));
		if (!succeeded) process.exit(1);
		return;
	}
	if (!result.renamed) {
		reportError(result.reason || `Could not rename pipeline "${oldName}"`, options);
	}
	if (result.partialFailure) {
		console.error(
			`Error: Partially renamed pipeline "${oldName}" to "${newName}" (${result.subscriptionsUpdated} subscription(s) across ${result.filesWritten.length} file(s)), but one or more project roots failed.`
		);
		for (const warning of result.warnings) {
			console.error(`Warning: ${warning}`);
		}
		process.exit(1);
	}
	console.log(
		`Renamed pipeline "${oldName}" to "${newName}" (${result.subscriptionsUpdated} subscription(s) across ${result.filesWritten.length} file(s)).`
	);
	for (const warning of result.warnings) {
		console.error(`Warning: ${warning}`);
	}
}
