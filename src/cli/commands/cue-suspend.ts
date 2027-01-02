/**
 * `maestro-cli cue suspend|resume|pipelines` - switch whole Cue pipelines off
 * and back on, by pipeline name, by owning agent, or by Left Bar group.
 *
 * The CLI twin of the Suspend / Resume buttons on the Cue modal's Pipeline List
 * (per row, and Suspend all / Resume all on a By agent or By group section).
 * Selection runs through `src/shared/cue/pipeline-suspension.ts` and the write
 * through `setCuePipelinesEnabled()`, both shared with the desktop app, so
 * "the pipelines of agent X" is the set the list files under X.
 *
 * Reads and writes the agents' cue.yaml files directly and does not need the
 * app running: the engine's YAML watcher picks the change up.
 */

import { readGroups, readSessions, resolveAgentId, resolveGroupId } from '../services/storage';
import { applyDataDirOption } from '../services/data-dir-option';
import {
	readCueGraphFromDisk,
	setCuePipelinesEnabled,
	type SetCuePipelinesEnabledResult,
} from '../../main/cue/cue-pipeline-suspend';
import {
	compareNewestPipelineFirst,
	selectCuePipelines,
	summarizePipelineSuspension,
	type CuePipelineSelector,
	type CuePipelineSuspension,
} from '../../shared/cue/pipeline-suspension';

export interface CuePipelinesOptions {
	agent?: string;
	group?: string;
	json?: boolean;
	/** Explicit data directory; wins over MAESTRO_USER_DATA (see data-dir-option.ts). */
	dataDir?: string;
}

export interface CuePipelinesListOptions extends CuePipelinesOptions {
	/** `name` (default) or `creation`, the Pipeline List's default order. */
	sort?: string;
}

export interface CueSuspendOptions extends CuePipelinesOptions {
	dryRun?: boolean;
}

function errorOut(message: string, options: CuePipelinesOptions, code: string): never {
	if (options.json) {
		console.log(JSON.stringify({ ok: false, error: message, code }));
	} else {
		console.error(`Error: ${message}`);
	}
	process.exit(1);
}

/** Every pipeline on disk with its owner, group, and on/off state. */
function readPipelineStates(): CuePipelineSuspension[] {
	const sessions = readSessions();
	return summarizePipelineSuspension(readCueGraphFromDisk(sessions), sessions, readGroups());
}

/** Turn `--agent` / `--group` into ids, exiting on an unknown or ambiguous one. */
function resolveScope(
	options: CuePipelinesOptions
): Pick<CuePipelineSelector, 'agentId' | 'groupId'> {
	// Every verb here resolves its scope first, so this is where `--data-dir`
	// points the storage readers at the right install.
	if (options.dataDir !== undefined) applyDataDirOption(options.dataDir);
	try {
		return {
			agentId: options.agent ? resolveAgentId(options.agent) : undefined,
			groupId: options.group ? resolveGroupId(options.group) : undefined,
		};
	} catch (err) {
		errorOut(err instanceof Error ? err.message : String(err), options, 'TARGET_NOT_FOUND');
	}
}

function toJson(p: CuePipelineSuspension) {
	return {
		name: p.name,
		state: p.state,
		owner_id: p.ownerId,
		owner_name: p.ownerName,
		group_id: p.groupId,
		group_name: p.groupName,
		enabled: p.enabledCount,
		subscriptions: p.subscriptionCount,
		first_seen_at: p.firstSeenAt === null ? null : new Date(p.firstSeenAt).toISOString(),
	};
}

function describe(p: CuePipelineSuspension): string {
	const where = [p.ownerName, p.groupName].filter(Boolean).join(' / ') || 'no owning agent';
	const counts = p.state === 'partial' ? `  (${p.enabledCount}/${p.subscriptionCount} on)` : '';
	return `  ${p.state.padEnd(9)}  ${p.name}  [${where}]${counts}`;
}

/** `cue pipelines` - list pipelines and whether each is suspended. */
export function cuePipelines(options: CuePipelinesListOptions): void {
	const sort = options.sort ?? 'name';
	if (sort !== 'name' && sort !== 'creation') {
		errorOut(`--sort takes name or creation, not '${sort}'`, options, 'INVALID_SORT');
	}
	const scope = resolveScope(options);
	const all = readPipelineStates();
	const shown = scope.agentId || scope.groupId ? selectCuePipelines(all, scope).selected : all;
	if (sort === 'creation') shown.sort(compareNewestPipelineFirst);

	if (options.json) {
		console.log(JSON.stringify(shown.map(toJson), null, 2));
		return;
	}
	if (shown.length === 0) {
		console.log(all.length === 0 ? 'No Cue pipelines.' : 'No Cue pipelines match.');
		return;
	}
	for (const p of shown) console.log(describe(p));
}

async function setEnabled(
	pipelineNames: string[],
	enabled: boolean,
	options: CueSuspendOptions
): Promise<void> {
	const verb = enabled ? 'resume' : 'suspend';
	const scope = resolveScope(options);
	const selector: CuePipelineSelector = { pipelines: pipelineNames, ...scope };
	if (pipelineNames.length === 0 && !scope.agentId && !scope.groupId) {
		errorOut(
			`name a pipeline, or pass --agent or --group to ${verb} every pipeline they own`,
			options,
			'MISSING_TARGET'
		);
	}

	const { selected, unmatched } = selectCuePipelines(readPipelineStates(), selector);
	// All or nothing: a typo in one name must not leave the rest half-applied.
	if (unmatched.length > 0) {
		errorOut(
			`No Cue pipeline named ${unmatched.map((n) => `'${n}'`).join(', ')}. List them with \`cue pipelines\`.`,
			options,
			'NOT_FOUND'
		);
	}
	if (selected.length === 0) {
		errorOut(
			`No Cue pipelines are owned by that ${scope.groupId ? 'group' : 'agent'}.`,
			options,
			'NOT_FOUND'
		);
	}

	const names = selected.map((p) => p.name);
	let result: SetCuePipelinesEnabledResult = {
		subscriptionsUpdated: 0,
		rootsWritten: [],
		warnings: [],
	};
	if (!options.dryRun) {
		const sessions = readSessions();
		result = await setCuePipelinesEnabled({
			projectRoots: sessions.map((s) => s.projectRoot),
			pipelineNames: names,
			enabled,
			knownAgentIds: new Set(sessions.map((s) => s.id)),
		});
	}

	// Re-read from disk so the report states what was written, not what was asked.
	const after = options.dryRun
		? selected
		: selectCuePipelines(readPipelineStates(), { pipelines: names }).selected;
	const failed = result.warnings.length > 0;

	if (options.json) {
		console.log(
			JSON.stringify({
				ok: !failed,
				action: verb,
				dry_run: !!options.dryRun,
				subscriptions_updated: result.subscriptionsUpdated,
				roots_written: result.rootsWritten,
				warnings: result.warnings,
				pipelines: after.map(toJson),
			})
		);
	} else {
		const subject = `${names.length} pipeline${names.length === 1 ? '' : 's'}`;
		if (options.dryRun) {
			console.log(`Would ${verb} ${subject}:`);
		} else {
			const files = result.rootsWritten.length;
			console.log(
				`${enabled ? 'Resumed' : 'Suspended'} ${subject} (${result.subscriptionsUpdated} subscription${
					result.subscriptionsUpdated === 1 ? '' : 's'
				} switched ${enabled ? 'on' : 'off'} in ${files} cue.yaml file${files === 1 ? '' : 's'}):`
			);
		}
		for (const p of after) console.log(describe(p));
		for (const warning of result.warnings) console.error(`Warning: ${warning}`);
	}
	if (failed) process.exit(1);
}

/** `cue suspend` - switch every subscription of the selected pipelines off. */
export function cueSuspend(pipelineNames: string[], options: CueSuspendOptions): Promise<void> {
	return setEnabled(pipelineNames, false, options);
}

/** `cue resume` - switch every subscription of the selected pipelines back on. */
export function cueResume(pipelineNames: string[], options: CueSuspendOptions): Promise<void> {
	return setEnabled(pipelineNames, true, options);
}
