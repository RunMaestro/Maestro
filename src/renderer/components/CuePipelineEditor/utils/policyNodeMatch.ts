/**
 * Shared policy violation -> canvas node matching and safe-fix resolution.
 *
 * Used by nodePolicyViolations (badges), handleSelectPolicyNode (jump to node),
 * and handleApplyPolicySafeFix / PolicyDiagnosticBar (safe-fix buttons) so all
 * three agree on which node a violation points at.
 */

import type {
	CuePermissionMode,
	CuePolicyViolation,
} from '../../../../shared/cue/policy-contracts';
import type {
	AgentNodeData,
	CommandNodeData,
	CuePipeline,
	PipelineNode,
	TriggerNodeData,
} from '../../../../shared/cue-pipeline-types';
import { isWindows } from '../../../../shared/platformDetection';
import { isSessionRemote, type SessionSshInfo } from '../../../utils/sessionHelpers';
import { rewriteShellTemplateVarsToEnv } from './shellTemplateRewrite';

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
		const data = node.data as TriggerNodeData;
		if (data.subscriptionName && targetSubs.has(data.subscriptionName)) return true;
		if (
			!data.subscriptionName &&
			targetSubs.has(pipeline.name) &&
			isSoleTriggerInPipeline(pipeline)
		) {
			return true;
		}
	}
	return false;
}

/**
 * Find all canvas nodes matching a `nodeKey` (used by "Jump to Node").
 */
export function matchPolicyNodesByKey(
	nodeKey: string,
	pipelines: readonly CuePipeline[]
): PolicyNodeMatch[] {
	if (!nodeKey) return [];
	const matches: PolicyNodeMatch[] = [];
	for (const pipeline of pipelines) {
		for (const node of pipeline.nodes) {
			if (nodeMatchesKey(pipeline, node, nodeKey)) {
				matches.push({ pipeline, node });
			}
		}
	}
	return matches;
}

/**
 * Find all canvas nodes a policy violation points at:
 * 1. Match on `violation.nodeKey` first.
 * 2. Fall back to `violation.blastRadius.affectedSubscriptions` when `nodeKey` is absent or matched nothing.
 * No broad type/mode fallbacks (e.g. `permissionMode === 'full'`).
 */
export function matchPolicyViolationNodes(
	violation: CuePolicyViolation,
	pipelines: readonly CuePipeline[]
): PolicyNodeMatch[] {
	if (violation.nodeKey) {
		const byKey = matchPolicyNodesByKey(violation.nodeKey, pipelines);
		if (byKey.length > 0) return byKey;
	}

	const affectedSubs = violation.blastRadius?.affectedSubscriptions ?? [];
	if (affectedSubs.length === 0) return [];
	const targetSubs = new Set(affectedSubs);

	const matches: PolicyNodeMatch[] = [];
	for (const pipeline of pipelines) {
		for (const node of pipeline.nodes) {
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

		if (typeof patch.interval_minutes === 'number') {
			nextConfig.interval_minutes = patch.interval_minutes;
			changed = true;
		}
		if (typeof patch.poll_minutes === 'number') {
			nextConfig.poll_minutes = patch.poll_minutes;
			changed = true;
		}
		if (typeof patch.max_notifications === 'number') {
			nextConfig.max_notifications = patch.max_notifications;
			changed = true;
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
