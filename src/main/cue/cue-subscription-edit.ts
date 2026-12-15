/**
 * In-place edits to one subscription in an agent's `cue.yaml`.
 *
 * {@link patchSubscriptionInYaml} is the one read-mutate-write path for
 * changing a subscription that already exists: it keeps the file's leading
 * comment header, writes atomically, and never triggers a reload (the engine's
 * YAML watcher picks the change up). The Scheduled Tasks editor rides it, and
 * so does {@link setSubscriptionTurnSettings}, which is what
 * `maestro-cli cue model` and the Scheduled Tasks form both call to change a
 * subscription's model tier, exact model, or effort.
 *
 * No Electron imports: the CLI bundles this module and runs it with the desktop
 * app closed.
 */

import * as fs from 'fs';
import * as yaml from 'js-yaml';
import type { CueSubscription } from '../../shared/cue/contracts';
import {
	applyCueTurnSettingsPatch,
	cueTurnSettingsOf,
	type CueTurnSettings,
	type CueTurnSettingsPatch,
} from '../../shared/cue/turn-settings';
import { loadCueConfigDetailed, resolveCueConfigPath } from './cue-yaml-loader';
import {
	CueYamlConflictError,
	extractLeadingCommentBlock,
	guardedCueYamlWriteSync,
	updateCueYaml,
	writeCueYamlAtomicSync,
} from './cue-yaml-write';

export interface SubscriptionPatchResult {
	updated: boolean;
	reason?: string;
}

export interface SubscriptionsPatchResult extends SubscriptionPatchResult {
	/** Subscriptions the mutation reported as changed (0 when nothing was written). */
	changed: number;
}

/**
 * What a {@link patchSubscriptionsInYaml} mutation returns: how many records it
 * changed, or the reason it refused. A refusal, or a count of 0, writes nothing.
 */
export type SubscriptionsMutation = (
	subscriptions: Record<string, unknown>[]
) => { changed: number } | string;

function errText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/**
 * Load `cue.yaml`, hand the subscription named `name` to `mutate`, and write the
 * file back. `mutate` edits the raw record in place and returns the reason it
 * refused, or `null` to accept. A refusal writes nothing.
 */
export async function patchSubscriptionInYaml(
	projectRoot: string,
	name: string,
	mutate: (target: Record<string, unknown>) => string | null
): Promise<SubscriptionPatchResult> {
	const result = await patchSubscriptionsInYaml(projectRoot, (subscriptions) => {
		const target = subscriptions.find((entry) => entry.name === name);
		if (!target) return `subscription "${name}" not found`;
		return mutate(target) ?? { changed: 1 };
	});
	return result.reason === undefined
		? { updated: result.updated }
		: { updated: result.updated, reason: result.reason };
}

/**
 * Load `cue.yaml`, hand every subscription record to `mutate`, and write the
 * file back when it changed at least one. Same file handling as
 * {@link patchSubscriptionInYaml}, for edits that span several subscriptions in
 * one file (suspending a pipeline flips every member at once).
 *
 * The whole read-modify-write runs through {@link updateCueYaml}: when another
 * writer changes the file between this read and this write, `mutate` runs again
 * on the fresh text instead of the stale copy overwriting that change. A
 * mutation must therefore be safe to run more than once.
 */
export async function patchSubscriptionsInYaml(
	projectRoot: string,
	mutate: SubscriptionsMutation
): Promise<SubscriptionsPatchResult> {
	try {
		return await updateCueYaml(projectRoot, () => patchOnce(projectRoot, mutate));
	} catch (err) {
		if (err instanceof CueYamlConflictError) {
			return { updated: false, changed: 0, reason: err.message };
		}
		throw err;
	}
}

async function patchOnce(
	projectRoot: string,
	mutate: SubscriptionsMutation
): Promise<SubscriptionsPatchResult> {
	const refuse = (reason: string): SubscriptionsPatchResult => ({
		updated: false,
		changed: 0,
		reason,
	});
	const configPath = resolveCueConfigPath(projectRoot);
	if (!configPath) return refuse('cue.yaml not found');

	let raw: string;
	try {
		raw = await fs.promises.readFile(configPath, 'utf-8');
	} catch (err) {
		return refuse(`read failed: ${errText(err)}`);
	}

	let parsed: unknown;
	try {
		parsed = yaml.load(raw);
	} catch (err) {
		return refuse(`yaml parse failed: ${errText(err)}`);
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return refuse('cue.yaml root is not a mapping');
	}

	const root = parsed as Record<string, unknown>;
	const subs = root.subscriptions;
	if (!Array.isArray(subs)) return refuse('cue.yaml has no subscriptions list');

	const records = subs.filter(
		(entry): entry is Record<string, unknown> =>
			!!entry && typeof entry === 'object' && !Array.isArray(entry)
	);
	const outcome = mutate(records);
	if (typeof outcome === 'string') return refuse(outcome);
	if (outcome.changed === 0) return { updated: false, changed: 0 };

	const header = extractLeadingCommentBlock(raw);
	const dumped = yaml.dump(root, { lineWidth: -1, noRefs: true, sortKeys: false });
	try {
		guardedCueYamlWriteSync(projectRoot, raw, () => {
			// Same text is not same file: a canonical file created since the read
			// (settings save) makes Cue read that one, so this legacy write would
			// be silently ignored. Refuse so updateCueYaml re-reads the new target.
			if (resolveCueConfigPath(projectRoot) !== configPath) {
				throw new CueYamlConflictError(projectRoot);
			}
			writeCueYamlAtomicSync(configPath, header + dumped);
		});
	} catch (err) {
		if (err instanceof CueYamlConflictError) throw err; // updateCueYaml re-runs us
		return refuse(`write failed: ${errText(err)}`);
	}
	return { updated: true, changed: outcome.changed };
}

/**
 * Change one subscription's model tier, exact model, or effort. Works on any
 * subscription that runs an agent; `action: command` and `action: notify`
 * subscriptions are refused, matching the validator.
 */
export async function setSubscriptionTurnSettings(
	projectRoot: string,
	name: string,
	patch: CueTurnSettingsPatch
): Promise<SubscriptionPatchResult> {
	return patchSubscriptionInYaml(projectRoot, name, (target) =>
		applyCueTurnSettingsPatch(target, patch)
	);
}

/** Minimal agent shape the lookup needs. Satisfied by the CLI's `SessionInfo`. */
export interface SubscriptionLookupAgent {
	id: string;
	name?: string;
	projectRoot: string;
}

export interface SubscriptionMatch<A extends SubscriptionLookupAgent> {
	/** The agent the subscription runs on (`agent_id`), else the agent whose
	 *  cue.yaml declares it. */
	agent: A;
	/** Project root of the cue.yaml that declares the subscription. */
	projectRoot: string;
	subscription: CueSubscription;
	turnSettings: CueTurnSettings;
}

/**
 * Find every subscription named `name` across the given agents' cue.yaml files.
 *
 * Agents that share a project root share one cue.yaml, so each file is read
 * once: counting it per agent would report a single subscription as ambiguous.
 * Unreadable or invalid files become `warnings` rather than hiding the rest.
 */
export function findSubscriptionsByName<A extends SubscriptionLookupAgent>(
	agents: A[],
	name: string
): { matches: SubscriptionMatch<A>[]; warnings: string[] } {
	const matches: SubscriptionMatch<A>[] = [];
	const warnings: string[] = [];
	const seenRoots = new Set<string>();

	for (const agent of agents) {
		if (seenRoots.has(agent.projectRoot)) continue;
		seenRoots.add(agent.projectRoot);

		const result = loadCueConfigDetailed(agent.projectRoot);
		if (!result.ok) {
			if (result.reason === 'missing') continue;
			const detail = result.reason === 'parse-error' ? result.message : result.errors.join('; ');
			warnings.push(`failed to load cue.yaml for agent ${agent.name || agent.id}: ${detail}`);
			continue;
		}
		for (const subscription of result.config.subscriptions) {
			if (subscription.name !== name) continue;
			const runner = subscription.agent_id
				? agents.find((candidate) => candidate.id === subscription.agent_id)
				: undefined;
			matches.push({
				agent: runner ?? agent,
				projectRoot: agent.projectRoot,
				subscription,
				turnSettings: cueTurnSettingsOf(subscription) ?? {},
			});
		}
	}

	return { matches, warnings };
}
