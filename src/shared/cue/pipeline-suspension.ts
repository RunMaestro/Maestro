/**
 * Which agent and Left Bar group a Cue pipeline is filed under, whether it is
 * suspended, and which pipelines a "suspend by pipeline / agent / group"
 * request names.
 *
 * A pipeline is not an object on disk: it is the set of subscriptions sharing a
 * pipeline key, spread over every cue.yaml it has a leg in. Suspending one means
 * switching every member's `enabled` flag off; this module only decides WHICH
 * pipelines and reports their state. The disk write is
 * `setCuePipelinesEnabled()` in `src/main/cue/cue-pipeline-suspend.ts`.
 *
 * Pure and renderer-safe: the Pipeline List groups its rows with it and
 * `maestro-cli cue suspend|resume|pipelines` selects with it, so "the pipelines
 * of agent X" means the same set in both places.
 */

import type { CueGraphSession, CueSubscription } from './contracts';
import { compareNamesIgnoringEmojis } from '../emojiUtils';
import { pipelineKeyForSubscription } from './subscription-id';

/** The one agent a pipeline is filed under. */
export interface PipelineOwner {
	sessionId: string;
	sessionName: string;
}

/**
 * Whether `sessionId` is drawn in `pipelineName`, used only to break a tie
 * between agents that declare the same number of its subscriptions.
 */
export type PipelineInvolvement = (pipelineName: string, sessionId: string) => boolean;

/**
 * Default involvement, read from the graph data alone: the agent runs at least
 * one of the pipeline's subscriptions itself. A subscription with a fan-out
 * runs on its targets, so the agent that merely declares it is not involved
 * unless it is also a target.
 */
export function graphInvolvement(graphSessions: readonly CueGraphSession[]): PipelineInvolvement {
	const involved = new Set<string>();
	for (const gs of graphSessions) {
		for (const sub of gs.subscriptions) {
			const targets = [...(sub.fan_out ?? []), ...(sub.fan_out_ids ?? [])];
			if (
				targets.length === 0 ||
				targets.includes(gs.sessionId) ||
				targets.includes(gs.sessionName)
			) {
				involved.add(`${pipelineKeyForSubscription(sub)}\u0000${gs.sessionId}`);
			}
		}
	}
	return (pipelineName, sessionId) => involved.has(`${pipelineName}\u0000${sessionId}`);
}

/**
 * Resolve every pipeline's owner in one pass, keyed by pipeline name.
 *
 * The owner is the agent declaring the MOST of the pipeline's subscriptions;
 * ties go to an agent that is also drawn in the pipeline, then to the
 * alphabetically first name. Deterministic, so a list grouped by owner does not
 * reshuffle between renders. The Pipeline Graph's `resolvePipelineHomes()`
 * delegates here with its own node-based involvement test.
 */
export function resolvePipelineOwners(
	graphSessions: readonly CueGraphSession[],
	isInvolved: PipelineInvolvement = graphInvolvement(graphSessions)
): Map<string, PipelineOwner> {
	// pipeline name -> sessionId -> declared subscription count
	const declaredCounts = new Map<string, Map<string, number>>();
	const sessionNames = new Map<string, string>();
	for (const gs of graphSessions) {
		sessionNames.set(gs.sessionId, gs.sessionName);
		for (const sub of gs.subscriptions) {
			const key = pipelineKeyForSubscription(sub);
			const perSession = declaredCounts.get(key) ?? new Map<string, number>();
			perSession.set(gs.sessionId, (perSession.get(gs.sessionId) ?? 0) + 1);
			declaredCounts.set(key, perSession);
		}
	}

	const owners = new Map<string, PipelineOwner>();
	for (const [pipelineName, declarers] of declaredCounts) {
		let best: { sessionId: string; count: number; involved: boolean; name: string } | null = null;
		for (const [sessionId, count] of declarers) {
			const candidate = {
				sessionId,
				count,
				involved: isInvolved(pipelineName, sessionId),
				name: sessionNames.get(sessionId) ?? sessionId,
			};
			if (
				!best ||
				candidate.count > best.count ||
				(candidate.count === best.count && candidate.involved && !best.involved) ||
				(candidate.count === best.count &&
					candidate.involved === best.involved &&
					candidate.name.localeCompare(best.name) < 0)
			) {
				best = candidate;
			}
		}
		if (best) owners.set(pipelineName, { sessionId: best.sessionId, sessionName: best.name });
	}
	return owners;
}

/** `active`: every member on. `suspended`: every member off. `partial`: a mix. */
export type CuePipelineRunState = 'active' | 'suspended' | 'partial';

/** One pipeline, as `cue pipelines` lists it and the Pipeline List groups it. */
export interface CuePipelineSuspension {
	name: string;
	ownerId: string | null;
	ownerName: string | null;
	groupId: string | null;
	groupName: string | null;
	/** Distinct subscriptions in the pipeline, across every cue.yaml it spans. */
	subscriptionCount: number;
	/** How many of them are switched on. */
	enabledCount: number;
	state: CuePipelineRunState;
	/** When this install first saw the pipeline, epoch ms; null when not recorded yet. */
	firstSeenAt: number | null;
}

/** Minimal agent and group shapes; satisfied by renderer `Session`/`Group` and the CLI's `SessionInfo`/`Group`. */
export interface PipelineSuspensionAgent {
	id: string;
	groupId?: string;
}
export interface PipelineSuspensionGroup {
	id: string;
	name: string;
}

export function pipelineRunState(enabledCount: number, total: number): CuePipelineRunState {
	if (enabledCount === 0 && total > 0) return 'suspended';
	return enabledCount === total ? 'active' : 'partial';
}

/**
 * Every pipeline in the graph with its owner, owner's group, and on/off state,
 * sorted by name.
 *
 * Members are counted once per name: a fan-out subscription is listed under
 * its owner AND each target, and a legacy subscription under every agent that
 * shares the root, but it is one switch on disk. Subscription names are unique
 * within a pipeline (validator contract), so the name is the identity.
 */
export function summarizePipelineSuspension(
	graphSessions: readonly CueGraphSession[],
	agents: readonly PipelineSuspensionAgent[],
	groups: readonly PipelineSuspensionGroup[],
	owners: Map<string, PipelineOwner> = resolvePipelineOwners(graphSessions)
): CuePipelineSuspension[] {
	const members = new Map<string, Map<string, CueSubscription>>();
	const firstSeen = new Map<string, number>();
	for (const gs of graphSessions) {
		for (const [name, at] of Object.entries(gs.pipelineFirstSeenAt ?? {})) firstSeen.set(name, at);
		for (const sub of gs.subscriptions) {
			const key = pipelineKeyForSubscription(sub);
			const byName = members.get(key) ?? new Map<string, CueSubscription>();
			if (!byName.has(sub.name)) byName.set(sub.name, sub);
			members.set(key, byName);
		}
	}

	const agentGroup = new Map(agents.map((agent) => [agent.id, agent.groupId]));
	const groupName = new Map(groups.map((group) => [group.id, group.name]));

	const result: CuePipelineSuspension[] = [];
	for (const [name, byName] of members) {
		const subs = Array.from(byName.values());
		const enabledCount = subs.filter((sub) => sub.enabled !== false).length;
		const owner = owners.get(name) ?? null;
		const groupId = owner ? (agentGroup.get(owner.sessionId) ?? null) : null;
		result.push({
			name,
			ownerId: owner?.sessionId ?? null,
			ownerName: owner?.sessionName ?? null,
			groupId,
			groupName: groupId ? (groupName.get(groupId) ?? null) : null,
			subscriptionCount: subs.length,
			enabledCount,
			state: pipelineRunState(enabledCount, subs.length),
			firstSeenAt: firstSeen.get(name) ?? null,
		});
	}
	return result.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Newest pipeline first, ties by name. One with no date sorts above the rest:
 * the record is written when the engine loads a config, so a missing date means
 * the pipeline was added since.
 */
export function compareNewestPipelineFirst(
	a: Pick<CuePipelineSuspension, 'name' | 'firstSeenAt'>,
	b: Pick<CuePipelineSuspension, 'name' | 'firstSeenAt'>
): number {
	const at = a.firstSeenAt ?? Infinity;
	const bt = b.firstSeenAt ?? Infinity;
	return at === bt ? compareNamesIgnoringEmojis(a.name, b.name) : bt - at;
}

/** What a suspend or resume request names. Every field adds to the selection. */
export interface CuePipelineSelector {
	/** Pipeline names: exact, or a case-insensitive match when exactly one fits. */
	pipelines?: readonly string[];
	/** Every pipeline this agent owns. */
	agentId?: string;
	/** Every pipeline owned by an agent in this Left Bar group. */
	groupId?: string;
}

export interface CuePipelineSelection {
	selected: CuePipelineSuspension[];
	/** Names in `selector.pipelines` that match no pipeline (or more than one). */
	unmatched: string[];
}

/** Resolve a selector to pipelines, in name order, each at most once. */
export function selectCuePipelines(
	pipelines: readonly CuePipelineSuspension[],
	selector: CuePipelineSelector
): CuePipelineSelection {
	const picked = new Set<string>();
	const unmatched: string[] = [];

	for (const wanted of selector.pipelines ?? []) {
		const exact = pipelines.find((p) => p.name === wanted);
		if (exact) {
			picked.add(exact.name);
			continue;
		}
		const folded = wanted.trim().toLowerCase();
		const loose = pipelines.filter((p) => p.name.toLowerCase() === folded);
		if (loose.length === 1) picked.add(loose[0].name);
		else unmatched.push(wanted);
	}
	for (const p of pipelines) {
		if (selector.agentId && p.ownerId === selector.agentId) picked.add(p.name);
		if (selector.groupId && p.groupId === selector.groupId) picked.add(p.name);
	}

	return { selected: pipelines.filter((p) => picked.has(p.name)), unmatched };
}
