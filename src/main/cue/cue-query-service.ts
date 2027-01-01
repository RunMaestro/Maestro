import type { CueFailureStreak } from '../../shared/cue/failure-streak';
import { withoutPerRootCueSettings } from '../../shared/cue/contracts';
import { fanOutTargetIds } from '../../shared/cue/fan-out-targets';
import { isForeignSubscription } from '../../shared/cue/foreign-subscriptions';
import { pipelineKeyForSubscription } from '../../shared/cue/subscription-id';
import {
	DEFAULT_CUE_SETTINGS,
	type CueConfig,
	type CueGraphSession,
	type CueSessionStatus,
	type CueSettings,
	type CueSubscription,
} from './cue-types';
import type { PipelineFirstSeen } from './cue-pipeline-first-seen';
import {
	countActiveSubscriptions,
	isSubscriptionParticipant,
	toSessionStatus,
	type SessionState,
} from './cue-session-state';

export interface CueQueryServiceDeps {
	getAllSessions: () => Array<{
		id: string;
		name: string;
		toolType: string;
		projectRoot: string;
	}>;
	getSessionStates: () => Map<string, SessionState>;
	getActiveRunCount: (sessionId: string) => number;
	/** Current failure streaks for one agent. Optional so older test doubles still build. */
	getFailureStreaks?: (sessionId: string) => CueFailureStreak[];
	loadConfigForProjectRoot: (projectRoot: string) => CueConfig | null;
	/** When each pipeline was first seen. Omit to leave the dates off the graph. */
	loadPipelineFirstSeen?: () => PipelineFirstSeen;
}

export interface CueQueryService {
	getStatus(): CueSessionStatus[];
	getGraphData(): CueGraphSession[];
	getSettings(): CueSettings;
}

export function createCueQueryService(deps: CueQueryServiceDeps): CueQueryService {
	/**
	 * Streaks at or past the alert threshold, limited to subscriptions the agent
	 * still runs: a renamed or deleted subscription must not keep the row red.
	 *
	 * "Still runs" includes a fan-out declared in ANOTHER agent's cue.yaml that
	 * lands on this one: the dispatcher records those runs (and their failures)
	 * under the target's id, so leaving them out shows the target Active while
	 * the fleet Dashboard counts it as failing.
	 */
	function failingSubscriptionsFor(
		sessionId: string,
		sessionName: string,
		state: SessionState,
		allSessions: ReadonlyArray<{ id: string; name: string }>
	): CueFailureStreak[] | undefined {
		const live = new Set(
			state.config.subscriptions
				.filter(
					(sub) => sub.enabled !== false && isSubscriptionParticipant(sub, sessionId, sessionName)
				)
				.map((sub) => sub.name)
		);
		for (const [ownerId, other] of deps.getSessionStates()) {
			if (ownerId === sessionId) continue;
			for (const sub of other.config.subscriptions) {
				if (sub.enabled === false || !sub.fan_out?.length) continue;
				// Only a fan-out that agent actually wires, by the runtime's rule:
				// its own `agent_id`, or an unowned one on the config's owner.
				const wired = sub.agent_id ? sub.agent_id === ownerId : !other.ownershipWarning;
				if (!wired) continue;
				if (fanOutTargetIds(sub, allSessions).includes(sessionId)) live.add(sub.name);
			}
		}
		const failing = (deps.getFailureStreaks?.(sessionId) ?? []).filter(
			(streak) => streak.failing && live.has(streak.subscriptionName)
		);
		return failing.length > 0 ? failing : undefined;
	}

	return {
		getStatus(): CueSessionStatus[] {
			const result: CueSessionStatus[] = [];
			const allSessions = deps.getAllSessions();
			const reportedSessionIds = new Set<string>();

			for (const [sessionId, state] of deps.getSessionStates()) {
				const session = allSessions.find((candidate) => candidate.id === sessionId);
				if (!session) continue;

				reportedSessionIds.add(sessionId);
				result.push(
					toSessionStatus({
						sessionId,
						sessionName: session.name,
						toolType: session.toolType,
						projectRoot: session.projectRoot,
						enabled: true,
						subscriptionCount: countActiveSubscriptions(
							state.config.subscriptions,
							sessionId,
							session.name
						),
						activeRuns: deps.getActiveRunCount(sessionId),
						state,
						failingSubscriptions: failingSubscriptionsFor(
							sessionId,
							session.name,
							state,
							allSessions
						),
					})
				);
			}

			for (const session of allSessions) {
				if (reportedSessionIds.has(session.id)) continue;
				const config = deps.loadConfigForProjectRoot(session.projectRoot);
				if (!config) continue;

				result.push(
					toSessionStatus({
						sessionId: session.id,
						sessionName: session.name,
						toolType: session.toolType,
						projectRoot: session.projectRoot,
						enabled: false,
						subscriptionCount: countActiveSubscriptions(
							config.subscriptions,
							session.id,
							session.name
						),
						activeRuns: 0,
					})
				);
			}

			return result;
		},

		getGraphData(): CueGraphSession[] {
			const result: CueGraphSession[] = [];
			const allSessions = deps.getAllSessions();
			const reportedSessionIds = new Set<string>();
			// A subscription owned by an agent on another install is never part
			// of this install's graph, even when its fan_out names a local agent:
			// the pipeline editor builds editable pipelines from this data, and
			// a foreign subscription must never be edited or re-owned here.
			const knownAgentIds = new Set(allSessions.map((s) => s.id));
			const firstSeen = deps.loadPipelineFirstSeen?.();
			const withFirstSeen = (subscriptions: CueSubscription[]) => {
				if (!firstSeen) return { subscriptions };
				const pipelineFirstSeenAt: Record<string, number> = {};
				for (const sub of subscriptions) {
					const name = pipelineKeyForSubscription(sub);
					const at = firstSeen.get(name);
					if (at !== undefined) pipelineFirstSeenAt[name] = at;
				}
				return { subscriptions, pipelineFirstSeenAt };
			};
			const isLocalParticipant = (
				sub: CueConfig['subscriptions'][number],
				sessionId: string,
				sessionName: string
			) =>
				!isForeignSubscription(sub, knownAgentIds) &&
				isSubscriptionParticipant(sub, sessionId, sessionName);

			for (const [sessionId, state] of deps.getSessionStates()) {
				const session = allSessions.find((candidate) => candidate.id === sessionId);
				if (!session) continue;

				reportedSessionIds.add(sessionId);
				result.push({
					sessionId,
					sessionName: session.name,
					toolType: session.toolType,
					// Report every subscription the session participates in: unbound
					// (legacy / shared), owned (agent_id match), or fan-out target
					// (session name / id appears in the owner's fan_out list). Fan-out
					// targets must appear here so the dashboard can surface each
					// participating agent with Status=Active and a Run Now button -
					// otherwise a 1-trigger → N-agents pipeline shows only the owner.
					...withFirstSeen(
						state.config.subscriptions.filter((sub) =>
							isLocalParticipant(sub, sessionId, session.name)
						)
					),
				});
			}

			for (const session of allSessions) {
				if (reportedSessionIds.has(session.id)) continue;
				const config = deps.loadConfigForProjectRoot(session.projectRoot);
				if (!config) continue;

				result.push({
					sessionId: session.id,
					sessionName: session.name,
					toolType: session.toolType,
					...withFirstSeen(
						config.subscriptions.filter((sub) => isLocalParticipant(sub, session.id, session.name))
					),
				});
			}

			return result;
		},

		getSettings(): CueSettings {
			for (const [, state] of deps.getSessionStates()) {
				// Per-root settings (`owner_agent_id`, `failure_alert_threshold`)
				// are never surfaced as "global": `saveSettings()` would write the
				// first session's value into EVERY cue.yaml.
				return withoutPerRootCueSettings(state.config.settings);
			}
			return { ...DEFAULT_CUE_SETTINGS };
		},
	};
}
