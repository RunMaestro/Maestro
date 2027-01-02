/**
 * Suspend and resume whole Cue pipelines on disk.
 *
 * A pipeline is the set of subscriptions sharing a pipeline key, spread over
 * every cue.yaml it has a leg in, so suspending one switches `enabled: false`
 * onto every member in every file; resuming removes the flag again. The engine's
 * YAML watcher picks the change up; the desktop handler also refreshes the
 * touched agents so the dashboard reflects it at once.
 *
 * Which pipelines a request names is decided by the pure
 * `src/shared/cue/pipeline-suspension.ts`. The Pipeline List and
 * `maestro-cli cue suspend|resume` both end here.
 *
 * Resume switches every member back on, including one that was switched off by
 * hand before the suspend: a pipeline-level switch does not remember per-
 * subscription history. `cue disable <subscription>` after a resume puts a
 * single member back off.
 *
 * No Electron imports: the CLI bundles this module and runs it with the desktop
 * app closed.
 */

import { isForeignSubscription } from '../../shared/cue/foreign-subscriptions';
import { pipelineKeyForSubscription } from '../../shared/cue/subscription-id';
import type { CueGraphSession } from '../../shared/cue/contracts';
import { loadPipelineFirstSeen } from './cue-pipeline-first-seen';
import { createCueQueryService } from './cue-query-service';
import { loadCueConfig, resolveCueConfigPath } from './cue-yaml-loader';
import { patchSubscriptionsInYaml } from './cue-subscription-edit';

export interface SetCuePipelinesEnabledInput {
	/** Every project root the pipelines may span. Duplicates are ignored. */
	projectRoots: readonly string[];
	pipelineNames: readonly string[];
	enabled: boolean;
	/** Agent ids on this install. A subscription owned by another install is never touched. */
	knownAgentIds: ReadonlySet<string>;
}

export interface SetCuePipelinesEnabledResult {
	/** Subscriptions whose `enabled` flag actually changed. */
	subscriptionsUpdated: number;
	/** Project roots whose cue.yaml was rewritten. */
	rootsWritten: string[];
	/** Roots that hold a member but could not be written, with the reason. */
	warnings: string[];
}

/**
 * Switch every local member of the named pipelines on or off. A file whose
 * members are already in the requested state is not rewritten, so a repeated
 * suspend is a no-op rather than a formatting churn.
 */
export async function setCuePipelinesEnabled(
	input: SetCuePipelinesEnabledInput
): Promise<SetCuePipelinesEnabledResult> {
	const names = new Set(input.pipelineNames);
	const result: SetCuePipelinesEnabledResult = {
		subscriptionsUpdated: 0,
		rootsWritten: [],
		warnings: [],
	};
	if (names.size === 0) return result;

	for (const projectRoot of new Set(input.projectRoots)) {
		if (!projectRoot || !resolveCueConfigPath(projectRoot)) continue;
		const patch = await patchSubscriptionsInYaml(projectRoot, (subscriptions) => {
			let changed = 0;
			for (const sub of subscriptions) {
				if (typeof sub.name !== 'string') continue;
				const key = pipelineKeyForSubscription({
					name: sub.name,
					pipeline_name: typeof sub.pipeline_name === 'string' ? sub.pipeline_name : undefined,
				});
				if (!names.has(key) || isForeignSubscription(sub, input.knownAgentIds)) continue;
				if ((sub.enabled !== false) === input.enabled) continue;
				if (input.enabled) delete sub.enabled;
				else sub.enabled = false;
				changed++;
			}
			return { changed };
		});
		if (patch.updated) {
			result.subscriptionsUpdated += patch.changed;
			result.rootsWritten.push(projectRoot);
		} else if (patch.reason) {
			result.warnings.push(`${projectRoot}: ${patch.reason}`);
		}
	}
	return result;
}

/** Minimal agent shape {@link readCueGraphFromDisk} needs. Satisfied by the CLI's `SessionInfo`. */
export interface CueGraphDiskAgent {
	id: string;
	name: string;
	toolType: string;
	projectRoot: string;
}

/**
 * The Cue graph read straight from every agent's cue.yaml, for callers without
 * a running engine (the CLI). Same projection as `CueEngine.getGraphData()`:
 * it runs the engine's own query service with no live session state, which is
 * the branch the engine uses for an agent it has not loaded.
 */
export function readCueGraphFromDisk(agents: readonly CueGraphDiskAgent[]): CueGraphSession[] {
	const withRoots = agents.filter((agent) => agent.projectRoot);
	return createCueQueryService({
		getAllSessions: () => withRoots,
		getSessionStates: () => new Map(),
		getActiveRunCount: () => 0,
		loadConfigForProjectRoot: loadCueConfig,
		loadPipelineFirstSeen,
	}).getGraphData();
}
