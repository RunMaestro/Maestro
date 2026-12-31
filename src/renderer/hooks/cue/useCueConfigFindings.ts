/**
 * useCueConfigFindings - what the safety rules say about every SAVED Cue
 * configuration on this computer, for the Safety tab.
 *
 * The check runs once per agent, against that agent's own project folder and id.
 * An override is pinned to both, so one check over the whole fleet would report
 * findings the user has already approved.
 *
 * The Pipeline Graph runs its own check over the unsaved draft, to gate a save.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CueGraphSession, CueSubscription } from '../../../shared/cue/contracts';
import type { CuePolicyViolation } from '../../../shared/cue/policy-contracts';

export interface CueFindingAgent {
	id: string;
	projectRoot?: string;
}

export interface CueConfigFinding {
	key: string;
	sessionId: string;
	sessionName: string;
	projectRoot?: string;
	violation: CuePolicyViolation;
}

export interface CueFindingCheck {
	sessionId: string;
	sessionName: string;
	projectRoot?: string;
	subscriptions: CueSubscription[];
}

/** Worst first: what blocks a save, then what needs consent, then advice. */
const TIER_ORDER: Record<CuePolicyViolation['tier'], number> = { 0: 0, 3: 1, 2: 2, 1: 3 };

/**
 * One check per agent, each subscription in exactly one of them. The graph lists
 * a fan-out under every target and an unowned subscription under every agent
 * that shares the project, so without this one finding would repeat per agent.
 */
export function planCueFindingChecks(
	graphSessions: readonly CueGraphSession[],
	agents: readonly CueFindingAgent[]
): CueFindingCheck[] {
	const rootById = new Map(agents.map((agent) => [agent.id, agent.projectRoot]));
	const reportedIds = new Set(graphSessions.map((session) => session.sessionId));
	const claimedUnowned = new Set<string>();
	const checks: CueFindingCheck[] = [];

	for (const { sessionId, sessionName, subscriptions } of graphSessions) {
		const projectRoot = rootById.get(sessionId);
		const own = subscriptions.filter((sub) => {
			const ownerId = sub.agent_id?.trim();
			if (ownerId) return ownerId === sessionId || !reportedIds.has(ownerId);
			const claim = JSON.stringify([projectRoot ?? sessionId, sub.name]);
			if (claimedUnowned.has(claim)) return false;
			claimedUnowned.add(claim);
			return true;
		});
		if (own.length > 0) checks.push({ sessionId, sessionName, projectRoot, subscriptions: own });
	}
	return checks;
}

async function runCheck(check: CueFindingCheck): Promise<CueConfigFinding[]> {
	const { sessionId, sessionName, projectRoot, subscriptions } = check;
	const result = await window.maestro.cuePolicy.evaluateConfig({
		config: { subscriptions },
		projectRoot,
		sessionId,
		chokePoint: 'config-save',
	});
	return result.violations.map((violation, index) => ({
		key: `${sessionId}:${violation.policyId}:${index}`,
		sessionId,
		sessionName,
		projectRoot,
		violation,
	}));
}

export interface UseCueConfigFindingsParams {
	graphSessions: CueGraphSession[];
	agents: readonly CueFindingAgent[];
	/** False while the graph is still loading: an empty graph is not a clean one. */
	ready?: boolean;
	/** Changes when an override or the preset does, which changes the findings. */
	policyRevision?: unknown;
}

export interface UseCueConfigFindingsReturn {
	findings: CueConfigFinding[];
	/** True until the first check settles. Later checks keep the last list up. */
	loading: boolean;
	error: string | null;
	refresh: () => void;
}

export function useCueConfigFindings({
	graphSessions,
	agents,
	ready = true,
	policyRevision,
}: UseCueConfigFindingsParams): UseCueConfigFindingsReturn {
	const [findings, setFindings] = useState<CueConfigFinding[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [nonce, setNonce] = useState(0);

	// The agent list is a new array on every streamed chunk; only an id or a
	// folder that moved is worth another check.
	const agentsRef = useRef(agents);
	agentsRef.current = agents;
	const agentsKey = useMemo(
		() => JSON.stringify(agents.map((agent) => [agent.id, agent.projectRoot ?? null])),
		[agents]
	);

	useEffect(() => {
		if (!ready) return;
		let cancelled = false;
		Promise.all(planCueFindingChecks(graphSessions, agentsRef.current).map(runCheck))
			.then((perAgent) => {
				if (cancelled) return;
				setFindings(
					perAgent
						.flat()
						.sort((a, b) => TIER_ORDER[a.violation.tier] - TIER_ORDER[b.violation.tier])
				);
				setError(null);
			})
			.catch((err: unknown) => {
				if (cancelled) return;
				// An old list under a failed check would pass for a current one.
				setFindings([]);
				setError(err instanceof Error ? err.message : 'Safety check failed');
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [graphSessions, agentsKey, ready, policyRevision, nonce]);

	const refresh = useCallback(() => setNonce((n) => n + 1), []);

	return { findings, loading, error, refresh };
}
