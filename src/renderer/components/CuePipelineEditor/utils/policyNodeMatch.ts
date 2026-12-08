/**
 * Shared policy violation -> canvas node matching and safe-fix resolution.
 *
 * Used by nodePolicyViolations (badges), handleSelectPolicyNode (jump to node),
 * and handleApplyPolicySafeFix / PolicyDiagnosticBar (safe-fix buttons) so all
 * three agree on which node a violation points at.
 */

import {
	CUE_PERMISSION_MODES,
	type CuePermissionMode,
	type CuePolicyViolation,
} from '../../../../shared/cue/policy-contracts';
import type {
	AgentNodeData,
	CommandNodeData,
	CuePipeline,
	CuePipelineState,
	PipelineNode,
	TriggerNodeData,
} from '../../../../shared/cue-pipeline-types';
import { isWindows } from '../../../../shared/platformDetection';
import { isSessionRemote, type SessionSshInfo } from '../../../utils/sessionHelpers';
import { rewriteShellTemplateVarsToEnv } from './shellTemplateRewrite';

export const TRIGGER_SAFE_FIX_KEYS = [
	'interval_minutes',
	'poll_minutes',
	'max_notifications',
] as const;

export interface PolicyNodeMatch {
	pipeline: CuePipeline;
	node: PipelineNode;
}

export type PolicySafeFixNodeUpdate = Partial<TriggerNodeData | AgentNodeData | CommandNodeData>;

export interface ResolvedPolicySafeFix {
	pipelineId: string;
	nodeId: string;
	update: PolicySafeFixNodeUpdate;
}

export interface ResolvePolicySafeFixOptions {
	sessions?: readonly (SessionSshInfo & { id: string })[];
}

function isSoleTriggerInPipeline(pipeline: CuePipeline): boolean {
	let count = 0;
	for (const n of pipeline.nodes) {
		if (n.type === 'trigger') {
			count++;
			if (count > 1) return false;
		}
	}
	return count === 1;
}

function dedupeMatches(matches: readonly PolicyNodeMatch[]): PolicyNodeMatch[] {
	const seen = new Set<string>();
	const out: PolicyNodeMatch[] = [];
	for (const m of matches) {
		const key = `${m.pipeline.id}:${m.node.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(m);
	}
	return out;
}

function targetNodeTypeForPatch(
	patch: Record<string, unknown> | undefined
): PipelineNode['type'] | null {
	if (!patch) return null;
	if (typeof patch.shell === 'string' || patch.shell_arg_mode === 'env-only') {
		return 'command';
	}
	if (typeof patch.permission_mode === 'string') {
		return 'agent';
	}
	if (TRIGGER_SAFE_FIX_KEYS.some((key) => typeof patch[key] === 'number')) {
		return 'trigger';
	}
	return null;
}

function nodeMatchesKey(pipeline: CuePipeline, node: PipelineNode, key: string): boolean {
	if (node.id === key) return true;
	if (node.type === 'agent') {
		return (node.data as AgentNodeData).nodeKey === key;
	}
	if (node.type === 'command') {
		const data = node.data as CommandNodeData;
		return data.nodeKey === key || data.name === key;
	}
	if (node.type === 'trigger') {
		const data = node.data as TriggerNodeData;
		if (data.subscriptionName === key) return true;
		if (!data.subscriptionName && pipeline.name === key && isSoleTriggerInPipeline(pipeline)) {
			return true;
		}
	}
	return false;
}

function triggerMatchesSubscriptionSet(
	pipeline: CuePipeline,
	triggerNode: PipelineNode,
	targetSubs: ReadonlySet<string>
): boolean {
	const data = triggerNode.data as TriggerNodeData;
	if (data.subscriptionName && targetSubs.has(data.subscriptionName)) return true;
	if (
		!data.subscriptionName &&
		targetSubs.has(pipeline.name) &&
		isSoleTriggerInPipeline(pipeline)
	) {
		return true;
	}
	return false;
}

function nodeMatchesSubscriptionSet(
	pipeline: CuePipeline,
	node: PipelineNode,
	targetSubs: ReadonlySet<string>
): boolean {
	if (node.type === 'command') {
		const data = node.data as CommandNodeData;
		return Boolean(data.name && targetSubs.has(data.name));
	}
	if (node.type === 'trigger') {
		return triggerMatchesSubscriptionSet(pipeline, node, targetSubs);
	}
	return false;
}

function matchTriggersBySubscriptionSet(
	pipelines: readonly CuePipeline[],
	targetSubs: ReadonlySet<string>
): PolicyNodeMatch[] {
	if (targetSubs.size === 0) return [];
	const matches: PolicyNodeMatch[] = [];
	for (const pipeline of pipelines) {
		const nodeById = new Map(pipeline.nodes.map((n) => [n.id, n]));
		for (const node of pipeline.nodes) {
			if (node.type === 'trigger' && triggerMatchesSubscriptionSet(pipeline, node, targetSubs)) {
				matches.push({ pipeline, node });
			}
		}
		for (const edge of pipeline.edges) {
			if (!edge.subscriptionName || !targetSubs.has(edge.subscriptionName)) continue;
			const sourceNode = nodeById.get(edge.source);
			if (sourceNode && sourceNode.type === 'trigger') {
				matches.push({ pipeline, node: sourceNode });
			}
		}
	}
	return dedupeMatches(matches);
}

function matchTriggerViolationNodes(
	violation: CuePolicyViolation,
	pipelines: readonly CuePipeline[]
): PolicyNodeMatch[] {
	const affectedSubs = violation.blastRadius?.affectedSubscriptions ?? [];
	const targetSubs = new Set(affectedSubs);

	// 1. Trigger node or outgoing edge whose subscriptionName is in affectedSubscriptions
	const bySub = matchTriggersBySubscriptionSet(pipelines, targetSubs);
	if (bySub.length > 0) return bySub;

	if (!violation.nodeKey) return [];

	// 2. Direct trigger match on nodeKey, or trigger(s) with an edge into the node matched by nodeKey
	const directTriggerMatches = matchPolicyNodesByKey(violation.nodeKey, pipelines, 'trigger');
	if (directTriggerMatches.length > 0) return dedupeMatches(directTriggerMatches);

	const targetMatches = matchPolicyNodesByKey(violation.nodeKey, pipelines);
	if (targetMatches.length === 0) return [];

	const feedingTriggers: PolicyNodeMatch[] = [];
	for (const { pipeline, node: targetNode } of targetMatches) {
		const nodeById = new Map(pipeline.nodes.map((n) => [n.id, n]));
		const incomingEdges = pipeline.edges.filter((e) => e.target === targetNode.id);

		// Narrow by affectedSubscriptions when edges carry subscription names
		const subMatchedEdges =
			targetSubs.size > 0
				? incomingEdges.filter((e) => e.subscriptionName && targetSubs.has(e.subscriptionName))
				: [];
		const candidateEdges = subMatchedEdges.length > 0 ? subMatchedEdges : incomingEdges;

		for (const edge of candidateEdges) {
			const sourceNode = nodeById.get(edge.source);
			if (sourceNode && sourceNode.type === 'trigger') {
				feedingTriggers.push({ pipeline, node: sourceNode });
			}
		}
	}

	const deduped = dedupeMatches(feedingTriggers);
	if (deduped.length > 1 && targetSubs.size > 0) {
		const narrowed = deduped.filter((m) =>
			triggerMatchesSubscriptionSet(m.pipeline, m.node, targetSubs)
		);
		if (narrowed.length > 0) return narrowed;
	}
	return deduped;
}

/**
 * Find all canvas nodes matching a `nodeKey` (used by "Jump to Node").
 */
export function matchPolicyNodesByKey(
	nodeKey: string,
	pipelines: readonly CuePipeline[],
	requiredType?: PipelineNode['type'] | null
): PolicyNodeMatch[] {
	if (!nodeKey) return [];
	const matches: PolicyNodeMatch[] = [];
	for (const pipeline of pipelines) {
		for (const node of pipeline.nodes) {
			if (requiredType && node.type !== requiredType) continue;
			if (nodeMatchesKey(pipeline, node, nodeKey)) {
				matches.push({ pipeline, node });
			}
		}
	}
	return matches;
}

/**
 * Find all canvas nodes a policy violation points at:
 * - Trigger-field patches resolve to the owning trigger (via `affectedSubscriptions`,
 *   outgoing edge `subscriptionName`, or incoming edge into the `nodeKey` target).
 * - Other patches narrow to the node type the patch applies to before matching
 *   `nodeKey` first, then `blastRadius.affectedSubscriptions`.
 */
export function matchPolicyViolationNodes(
	violation: CuePolicyViolation,
	pipelines: readonly CuePipeline[]
): PolicyNodeMatch[] {
	const requiredType = targetNodeTypeForPatch(violation.safeFix?.patch);

	if (requiredType === 'trigger') {
		return matchTriggerViolationNodes(violation, pipelines);
	}

	if (violation.nodeKey) {
		const byKey = matchPolicyNodesByKey(violation.nodeKey, pipelines, requiredType);
		if (byKey.length > 0) return byKey;
	}

	const affectedSubs = violation.blastRadius?.affectedSubscriptions ?? [];
	if (affectedSubs.length === 0) return [];
	const targetSubs = new Set(affectedSubs);

	const matches: PolicyNodeMatch[] = [];
	for (const pipeline of pipelines) {
		for (const node of pipeline.nodes) {
			if (requiredType && node.type !== requiredType) continue;
			if (nodeMatchesSubscriptionSet(pipeline, node, targetSubs)) {
				matches.push({ pipeline, node });
			}
		}
	}
	return matches;
}

/**
 * Resolve a violation's `safeFix.patch` to a concrete, unambiguous node update.
 * Returns null if:
 * - there is no `safeFix.patch`,
 * - zero or more than one node matches,
 * - the patch targets settings or subscription fields the editor does not model,
 * - a permission_mode patch is equal to or wider than the node's current mode,
 * - or the matched node cannot apply the patch (e.g. Windows-local shell_arg_mode).
 */
export function resolvePolicySafeFix(
	violation: CuePolicyViolation,
	pipelines: readonly CuePipeline[],
	opts: ResolvePolicySafeFixOptions = {}
): ResolvedPolicySafeFix | null {
	const patch = violation.safeFix?.patch;
	if (!patch || 'settings' in patch) return null;

	const matches = matchPolicyViolationNodes(violation, pipelines);
	if (matches.length !== 1) return null;

	const { pipeline, node } = matches[0];

	if (node.type === 'command') {
		const data = node.data as CommandNodeData;
		if (data.mode !== 'shell') return null;

		if (typeof patch.shell === 'string') {
			return {
				pipelineId: pipeline.id,
				nodeId: node.id,
				update: { shell: patch.shell },
			};
		}

		if (patch.shell_arg_mode === 'env-only') {
			const owningSession = data.owningSessionId
				? opts.sessions?.find((s) => s.id === data.owningSessionId)
				: undefined;
			const isPosixShellTarget = !isWindows() || isSessionRemote(owningSession);
			if (!isPosixShellTarget) return null;

			const currentShell = data.shell ?? '';
			const rewritten = rewriteShellTemplateVarsToEnv(currentShell);
			if (rewritten === null || rewritten === currentShell) return null;

			return {
				pipelineId: pipeline.id,
				nodeId: node.id,
				update: { shell: rewritten },
			};
		}

		return null;
	}

	if (node.type === 'agent') {
		if (typeof patch.permission_mode === 'string') {
			const currentMode = (node.data as AgentNodeData).permissionMode ?? 'standard';
			const currentIdx = CUE_PERMISSION_MODES.indexOf(currentMode);
			const patchIdx = CUE_PERMISSION_MODES.indexOf(patch.permission_mode as CuePermissionMode);
			if (currentIdx === -1 || patchIdx === -1 || patchIdx >= currentIdx) {
				return null;
			}
			return {
				pipelineId: pipeline.id,
				nodeId: node.id,
				update: { permissionMode: patch.permission_mode as CuePermissionMode },
			};
		}
		return null;
	}

	if (node.type === 'trigger') {
		const data = node.data as TriggerNodeData;
		const nextConfig = { ...data.config };
		let changed = false;

		for (const key of TRIGGER_SAFE_FIX_KEYS) {
			if (typeof patch[key] === 'number') {
				nextConfig[key] = patch[key] as number;
				changed = true;
			}
		}

		if (!changed) return null;

		return {
			pipelineId: pipeline.id,
			nodeId: node.id,
			update: { config: nextConfig },
		};
	}

	return null;
}

/**
 * Apply a violation's safe fix to the latest `CuePipelineState` (e.g. inside a
 * `setPipelineState` updater right after `flushAllPendingEdits()`), resolving
 * against the post-flush pipeline state and refusing in the read-only All
 * Pipelines view (`selectedPipelineId === null`).
 */
export function applyPolicySafeFixToState(
	state: CuePipelineState,
	violation: CuePolicyViolation,
	opts: ResolvePolicySafeFixOptions = {}
): CuePipelineState {
	if (state.selectedPipelineId === null) return state;
	const targets = state.pipelines.filter((p) => p.id === state.selectedPipelineId);
	const resolved = resolvePolicySafeFix(violation, targets, opts);
	if (!resolved) return state;
	return {
		...state,
		pipelines: state.pipelines.map((p) => {
			if (p.id !== resolved.pipelineId) return p;
			return {
				...p,
				nodes: p.nodes.map((n) => {
					if (n.id !== resolved.nodeId) return n;
					return { ...n, data: { ...n.data, ...resolved.update } };
				}),
			};
		}),
	};
}
