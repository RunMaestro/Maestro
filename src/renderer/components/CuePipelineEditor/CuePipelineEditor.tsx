/**
 * CuePipelineEditor - React Flow-based visual pipeline editor for Maestro Cue.
 *
 * Thin shell that composes domain hooks:
 *   - usePipelineSelection       → selection state (owns selected*Id + setters)
 *   - usePipelineState           → pipeline data + CRUD + mutations + save/discard
 *   - usePipelineViewport        → stableYOffsets + initial/selection-change fit
 *   - usePipelineCanvasCallbacks → ReactFlow drag/connect/drop callbacks
 *   - usePipelineKeyboard        → Delete/Escape/Cmd+S shortcuts
 *   - usePipelineContextMenu     → right-click Configure/Delete/Duplicate
 *
 * The historical `useSelectionRef` bridge was removed in Phase 10: selection
 * IDs flow cleanly as params from usePipelineSelection → usePipelineState.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { ReactFlowProvider, useReactFlow, useStore, type Node, type Edge } from 'reactflow';
import type { Theme } from '../../types';
import type {
	AgentNodeData,
	CommandNodeData,
	CueGraphSession,
	CuePipeline,
	TriggerNodeData,
} from '../../../shared/cue-pipeline-types';
import type { CueSubscription } from '../../../shared/cue/contracts';
import type { CuePermissionMode, CuePolicyViolation } from '../../../shared/cue/policy-contracts';
import { canonicalJson } from '../../../shared/canonicalJson';
import { flushAllPendingEdits } from '../../hooks/cue/pendingEditsRegistry';
import {
	convertToReactFlowNodes,
	convertToReactFlowEdges,
	computePipelineYOffsets,
} from './utils/pipelineGraph';
import { pipelineToYamlSubscriptions, type SubscriptionOwner } from './utils/pipelineToYaml';
import { CuePolicyRiskModal } from '../CueModal/policy/CuePolicyRiskModal';
import { CuePolicyCriticalModal } from '../CueModal/policy/CuePolicyCriticalModal';
import {
	pipelineAgentScopes,
	resolvePipelineHomes,
	type PipelineAgentScope,
} from './utils/pipelineMembership';
import { usePipelineState } from '../../hooks/cue/usePipelineState';
import type { SessionInfo, ActiveRunInfo } from '../../hooks/cue/usePipelineState';
import { usePipelineSelection } from '../../hooks/cue/usePipelineSelection';
import { usePipelineViewport } from '../../hooks/cue/usePipelineViewport';
import { usePipelineCanvasCallbacks } from '../../hooks/cue/usePipelineCanvasCallbacks';
import { usePipelineKeyboard } from '../../hooks/cue/usePipelineKeyboard';
import { usePipelineContextMenu } from '../../hooks/cue/usePipelineContextMenu';
import { PipelineToolbar } from './PipelineToolbar';
import { PipelineCanvas, type CanvasInteractionMode } from './PipelineCanvas';
import { PipelineContextMenu } from './PipelineContextMenu';
import {
	arrangePipelineNodes,
	untanglePipelineNodes,
	arrangePipelineGroups,
	beautifyPipelineLayouts,
	separateOverlappingNodes,
} from './utils/pipelineAutoArrange';
import { ConfirmModal } from '../ConfirmModal';
import { LayoutGrid } from 'lucide-react';

export { validatePipelines, DEFAULT_TRIGGER_LABELS } from '../../hooks/cue/usePipelineState';
export type { SessionInfo, ActiveRunInfo } from '../../hooks/cue/usePipelineState';

/**
 * Restricts the All Pipelines view to one agent's pipelines. Set by the graph's
 * Agents picker, or when the user clicks "View in Graph" on an agent that owns
 * several - selecting just one of them would be arbitrary, and showing every
 * pipeline on the machine answers a question nobody asked.
 */
export type CueGraphScope = PipelineAgentScope;

/** Navigation token produced by "View in Graph". */
export interface CueGraphTarget {
	/** Pipeline to select, or null for the All Pipelines view. */
	id: string | null;
	nonce: string;
	/** Only meaningful when `id` is null. */
	scope?: CueGraphScope;
}

export interface CuePipelineEditorProps {
	sessions: SessionInfo[];
	groups?: { id: string; name: string; emoji: string }[];
	graphSessions: CueGraphSession[];
	onSwitchToSession: (id: string) => void;
	onClose: () => void;
	theme: Theme;
	activeRuns?: ActiveRunInfo[];
	/** Callback to manually trigger a pipeline by name */
	onTriggerPipeline?: (pipelineName: string) => void;
	/** Callback fired after a successful save. Used by CueModal to refresh
	 *  dashboard graph data so saved state is visible immediately (Fix #3). */
	onSaveSuccess?: () => void;
	/** Where "View in Graph" wants the editor to land. Nonce ensures repeated
	 *  clicks on the same target re-trigger the navigation. */
	initialGraphTarget?: CueGraphTarget;
	/** True while the initial graph-data fetch is in flight. Combined with the
	 *  hook's own pipeline-restore state to render a loading spinner instead of
	 *  flashing the "Create your first pipeline" CTA before pipelines arrive. */
	graphLoading?: boolean;
}

function CuePipelineEditorInner({
	sessions,
	groups,
	graphSessions,
	onSwitchToSession,
	theme,
	activeRuns: activeRunsProp,
	onTriggerPipeline,
	onSaveSuccess,
	initialGraphTarget,
	graphLoading = false,
}: CuePipelineEditorProps) {
	const reactFlowInstance = useReactFlow();

	// Root element of the editor - used by usePipelineKeyboard to distinguish
	// inputs inside the editor (where typing should pass through) from inputs
	// behind the modal (where the modal must claim the keystroke).
	const containerRef = useRef<HTMLDivElement>(null);

	// Local drawer state - consumed by multiple hooks and children
	const [triggerDrawerOpen, setTriggerDrawerOpen] = useState(false);
	const [agentDrawerOpen, setAgentDrawerOpen] = useState(false);

	// Canvas interaction mode: hand (pan on drag) vs pointer (box-select on drag).
	const [interactionMode, setInteractionMode] = useState<CanvasInteractionMode>('hand');

	// Canvas lock - when true, drag / select / connect are disabled (pan + zoom
	// still work). Lifted here so the L keyboard shortcut can toggle it.
	const [isLocked, setIsLocked] = useState(false);

	// Layout confirmation gate. The Tidy/Arrange buttons open this; confirming
	// runs handleArrange with the chosen mode. Kept here (not in PipelineCanvas)
	// so the layout mutation has access to setPipelineState / persistLayout /
	// offsets. 'tidy' aligns without reshuffling; 'untangle' reorders to minimize
	// edge crossings; null = closed.
	const [arrangeConfirmMode, setArrangeConfirmMode] = useState<'tidy' | 'untangle' | null>(null);

	// Selection bridge: usePipelineState needs selection IDs for its mutation
	// callbacks, but usePipelineSelection needs pipelineState. We resolve the
	// circular dep via a stable ref that's mutated in the render body AFTER
	// both hooks have returned. The ref object identity is stable across
	// renders, so usePipelineState's memoized callbacks can read
	// `selectionRef.current.xxx` without contributing to their dep arrays.
	//
	// Note: on the FIRST render, selectionRef.current holds placeholder nulls;
	// stateHook's mutation callbacks close over them, but since nothing can
	// invoke a mutation before the first render's JSX has mounted, this is
	// safe. Every subsequent render sees the latest selection IDs via the ref.
	const selectionRef = useRef<{
		selectedNodePipelineId: string | null;
		selectedEdgePipelineId: string | null;
		setSelectedNodeId: (id: string | null) => void;
		setSelectedEdgeId: (id: string | null) => void;
	}>({
		selectedNodePipelineId: null,
		selectedEdgePipelineId: null,
		setSelectedNodeId: () => {},
		setSelectedEdgeId: () => {},
	});

	// Stable adapter setters that always call the current selection hook's setters.
	// These are useCallback with EMPTY deps, so usePipelineState's memoized
	// callbacks that capture them stay stable across selection changes.
	const setSelectedNodeIdStable = useCallback((id: string | null) => {
		selectionRef.current.setSelectedNodeId(id);
	}, []);
	const setSelectedEdgeIdStable = useCallback((id: string | null) => {
		selectionRef.current.setSelectedEdgeId(id);
	}, []);

	const stateHook = usePipelineState({
		sessions,
		graphSessions,
		activeRuns: activeRunsProp,
		reactFlowInstance,
		selectedNodePipelineId: selectionRef.current.selectedNodePipelineId,
		selectedEdgePipelineId: selectionRef.current.selectedEdgePipelineId,
		setSelectedNodeId: setSelectedNodeIdStable,
		setSelectedEdgeId: setSelectedEdgeIdStable,
		setTriggerDrawerOpen,
		setAgentDrawerOpen,
		onSaveSuccess,
	});

	const selectionHook = usePipelineSelection({
		pipelineState: stateHook.pipelineState,
	});

	// Agent scope for the All Pipelines view (see CueGraphScope). Survives a
	// drill-down into one of its own pipelines, so the toolbar can lead back to
	// it; cleared by choosing All Pipelines or a pipeline outside the scope.
	const [graphScope, setGraphScope] = useState<CueGraphScope | null>(null);

	// When opened via "View in Graph", apply the resolved target once the
	// pipeline list has loaded. appliedNonce prevents pipelines.length changes
	// (e.g. a pipeline being added) from overriding a subsequent user selection.
	const appliedNonce = useRef<string | null>(null);
	useEffect(() => {
		const nonce = initialGraphTarget?.nonce;
		if (!nonce || stateHook.pipelineState.pipelines.length === 0) return;
		if (nonce === appliedNonce.current) return;
		appliedNonce.current = nonce;
		setGraphScope(initialGraphTarget!.scope ?? null);
		stateHook.selectPipeline(initialGraphTarget!.id);
	}, [initialGraphTarget?.nonce, stateHook.pipelineState.pipelines.length]);

	// Update ref in render body so next render (and any post-render callback
	// invocation) reads the latest selection values.
	selectionRef.current = {
		selectedNodePipelineId: selectionHook.selectedNodePipelineId,
		selectedEdgePipelineId: selectionHook.selectedEdgePipelineId,
		setSelectedNodeId: selectionHook.setSelectedNodeId,
		setSelectedEdgeId: selectionHook.setSelectedEdgeId,
	};

	const {
		pipelineState,
		setPipelineState,
		isAllPipelinesView,
		isDirty,
		savedStateRef,
		saveStatus,
		validationErrors,
		runningPipelineIds,
		runningAgentsByPipeline,
		runningSubscriptionsByPipeline,
		optimisticTriggeredPipelineIds,
		markPipelineTriggered,
		persistLayout,
		pendingSavedViewportRef,
		pipelinesLoaded,
		handleSave,
		handleDiscard,
		createPipeline,
		deletePipeline,
		renamePipeline,
		selectPipeline,
		changePipelineColor,
		onUpdateNode,
		onUpdateEdgePrompt,
		onDeleteNode,
		onUpdateEdge,
		onDeleteEdge,
	} = stateHook;

	const {
		selectedNodeId,
		setSelectedNodeId,
		selectedEdgeId,
		setSelectedEdgeId,
		selectedNode,
		selectedNodePipelineId,
		selectedNodeHasOutgoingEdge,
		hasIncomingAgentEdges,
		incomingAgentEdgeCount,
		incomingAgentEdges,
		incomingTriggerEdges,
		selectedEdge,
		selectedEdgePipelineId,
		selectedEdgePipelineColor,
		edgeSourceNode,
		edgeTargetNode,
		onCanvasSessionIds,
		onNodeClick,
		onEdgeClick,
		onPaneClick,
		handleConfigureNode,
	} = selectionHook;

	// ─── Agent clusters ────────────────────────────────────────────────────
	// Every pipeline is filed under ONE home agent. All Pipelines draws a
	// labeled box per agent and Arrange packs each agent's cards together, so
	// an agent filter is a view of one region of a map that stays consistent.
	const pipelineHomes = useMemo(
		() => resolvePipelineHomes(pipelineState.pipelines, graphSessions),
		[pipelineState.pipelines, graphSessions]
	);

	// Agents the graph can be narrowed to, for the selector's Agents section.
	const agentScopes = useMemo(
		() => pipelineAgentScopes(sessions, pipelineState.pipelines, graphSessions),
		[sessions, pipelineState.pipelines, graphSessions]
	);

	// ─── Agent scope (All Pipelines view only) ─────────────────────────────
	// The scope narrows what the CANVAS renders; it never touches canonical
	// state. Selecting a single pipeline supersedes it, and every mutation is
	// already blocked in the All Pipelines view, so a scoped canvas cannot
	// write a partial layout back to disk.
	const scopedPipelineIds = useMemo(() => {
		if (!graphScope || pipelineState.selectedPipelineId !== null) return null;
		const live = new Set(
			graphScope.pipelineIds.filter((id) => pipelineState.pipelines.some((p) => p.id === id))
		);
		// A scope that resolves to nothing (pipelines renamed or deleted since the
		// click) falls back to the unfiltered view rather than an empty canvas.
		return live.size > 0 ? live : null;
	}, [graphScope, pipelineState.pipelines, pipelineState.selectedPipelineId]);

	// A scoped view packs ITS pipelines afresh, with the same clustered packing
	// All Pipelines uses, so the agent's pipelines sit together in the same
	// order instead of floating at their All Pipelines coordinates with holes
	// where the filtered-out pipelines were. The packed offsets exist only on
	// these display copies: nothing scoped is ever written back to canonical
	// state, so a filtered view cannot move anything in All Pipelines.
	const visiblePipelines = useMemo(() => {
		if (!scopedPipelineIds) return pipelineState.pipelines;
		const subset = pipelineState.pipelines.filter((p) => scopedPipelineIds.has(p.id));
		// Read order from the FULL board's auto-stack, so never-dragged
		// pipelines sort exactly as they do in All Pipelines.
		const offsets = arrangePipelineGroups(
			subset,
			computePipelineYOffsets(pipelineState.pipelines, null),
			undefined,
			pipelineHomes
		);
		return subset.map((p) => {
			const viewOffset = offsets.get(p.id);
			return viewOffset ? { ...p, viewOffset } : p;
		});
	}, [pipelineState.pipelines, scopedPipelineIds, pipelineHomes]);

	// The scope as DRAWN: only the pipelines that still exist. The toolbar names
	// and counts this, so its label always matches the canvas.
	const activeScope = useMemo<PipelineAgentScope | null>(
		() =>
			graphScope && scopedPipelineIds
				? { ...graphScope, pipelineIds: [...scopedPipelineIds] }
				: null,
		[graphScope, scopedPipelineIds]
	);

	// The scope a single-pipeline view was drilled into from, if any: what the
	// toolbar's back crumb returns to.
	const selectedId = pipelineState.selectedPipelineId;
	const parentScope =
		graphScope && selectedId !== null && graphScope.pipelineIds.includes(selectedId)
			? graphScope
			: null;

	// Opening one of the scope's own pipelines keeps the scope as a breadcrumb;
	// anywhere else (All Pipelines, a pipeline outside it) drops it.
	const handleSelectPipeline = useCallback(
		(id: string | null) => {
			setGraphScope((scope) =>
				scope && id !== null && scope.pipelineIds.includes(id) ? scope : null
			);
			selectPipeline(id);
		},
		[selectPipeline]
	);

	const handleSelectAgentScope = useCallback(
		(scope: CueGraphScope) => {
			setGraphScope(scope);
			selectPipeline(null);
		},
		[selectPipeline]
	);

	const handleClearScope = useCallback(() => setGraphScope(null), []);

	const handleReturnToScope = useCallback(() => selectPipeline(null), [selectPipeline]);

	// Wrap the manual-trigger handler so the click produces immediate UI feedback:
	// mark the owning pipeline as optimistically triggered so the trigger
	// spinner flips synchronously and every edge in the pipeline animates for
	// a brief window - covers fast shell-only triggers that would otherwise
	// complete before activeRuns polling caught the run. Success/failure toast
	// comes from useCue.triggerSubscription downstream.
	const handleTriggerPipeline = useCallback(
		(subscriptionName: string) => {
			let owningPipelineId: string | null = null;
			for (const pipeline of pipelineState.pipelines) {
				for (const node of pipeline.nodes) {
					if (node.type !== 'trigger') continue;
					const tData = node.data as TriggerNodeData;
					// Trigger nodes carry the EXACT sub name they own (incl. -chain-N).
					// Fall back to pipeline name match for legacy trigger nodes that
					// were never saved (no `subscriptionName` stamped).
					if (tData.subscriptionName === subscriptionName || pipeline.name === subscriptionName) {
						owningPipelineId = pipeline.id;
						break;
					}
				}
				if (owningPipelineId) break;
			}
			if (owningPipelineId) {
				markPipelineTriggered(owningPipelineId, subscriptionName);
			}
			onTriggerPipeline?.(subscriptionName);
		},
		[pipelineState.pipelines, markPipelineTriggered, onTriggerPipeline]
	);

	// The per-node "Configure" icon calls this directly via node data, bypassing
	// onNodeClick. In All Pipelines view everything is read-only, so we refuse
	// to open the edit panel. Declared here (before computedNodes) so the memo
	// embeds the stable guarded callback.
	const handleConfigureNodeGuarded = useCallback(
		(compositeId: string) => {
			if (isAllPipelinesView) return;
			handleConfigureNode(compositeId);
		},
		[isAllPipelinesView, handleConfigureNode]
	);

	// ─── Viewport (stableYOffsets, initial fit, re-fit on selection change) ─
	// Must be called BEFORE computedNodes (which depends on stableYOffsets).
	// usePipelineViewport does not need computedNodes - it only needs the count
	// for the fitView gating - so the computedNodeCount is known from
	// pipelineState alone (sum of nodes across visible pipelines).
	const totalNodeCount = useMemo(() => {
		if (pipelineState.selectedPipelineId === null) {
			return visiblePipelines.reduce((acc, p) => acc + p.nodes.length, 0);
		}
		const pipeline = visiblePipelines.find((p) => p.id === pipelineState.selectedPipelineId);
		return pipeline?.nodes.length ?? 0;
	}, [visiblePipelines, pipelineState.selectedPipelineId]);

	// The viewport hook stacks pipelines vertically and fits the result, so it
	// must see the same set the canvas draws - otherwise a scoped view is fitted
	// around the empty bands of the pipelines it filtered out.
	const viewportPipelineState = useMemo(
		() => ({ pipelines: visiblePipelines, selectedPipelineId: pipelineState.selectedPipelineId }),
		[visiblePipelines, pipelineState.selectedPipelineId]
	);

	const { stableYOffsets, stableYOffsetsRef } = usePipelineViewport({
		pipelineState: viewportPipelineState,
		computedNodeCount: totalNodeCount,
		pendingSavedViewportRef,
		reactFlowInstance,
		scopeKey: activeScope?.sessionId ?? null,
	});

	// ─── Policy evaluation & save gate ──────────────────────────────────────
	const [policyViolations, setPolicyViolations] = useState<CuePolicyViolation[]>([]);
	const [policyChecking, setPolicyChecking] = useState(false);
	const [policyError, setPolicyError] = useState<string | null>(null);
	const [policyCheckNonce, setPolicyCheckNonce] = useState(0);
	const [pendingPolicyReview, setPendingPolicyReview] = useState<{
		violations: CuePolicyViolation[];
		saveAfterGrant: boolean;
		snapshot?: string;
	} | null>(null);

	const policyEvalTargets = useMemo(() => {
		if (pipelineState.selectedPipelineId !== null) {
			const selected = pipelineState.pipelines.find(
				(p) => p.id === pipelineState.selectedPipelineId
			);
			return selected ? [selected] : [];
		}
		return visiblePipelines;
	}, [pipelineState.pipelines, pipelineState.selectedPipelineId, visiblePipelines]);

	const policyEvalTargetsRef = useRef(policyEvalTargets);
	policyEvalTargetsRef.current = policyEvalTargets;
	const sessionsRef = useRef(sessions);
	sessionsRef.current = sessions;
	const policyCheckNonceRef = useRef(policyCheckNonce);
	policyCheckNonceRef.current = policyCheckNonce;
	const activeScopeSessionId = activeScope?.sessionId;
	const activeScopeSessionIdRef = useRef(activeScopeSessionId);
	activeScopeSessionIdRef.current = activeScopeSessionId;
	const policyMountedRef = useRef(true);
	const policyEvalSeqRef = useRef(0);
	const policyEvalTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const lastEvaluatedPolicyRef = useRef<{
		snapshot: string;
		violations: CuePolicyViolation[];
		error: string | null;
	} | null>(null);

	useEffect(() => {
		policyMountedRef.current = true;
		return () => {
			policyMountedRef.current = false;
			if (policyEvalTimerRef.current !== null) {
				clearTimeout(policyEvalTimerRef.current);
				policyEvalTimerRef.current = null;
			}
		};
	}, []);

	const buildPolicySnapshot = useCallback(
		(
			targets: readonly CuePipeline[],
			currentSessions: readonly SessionInfo[],
			nonce: number,
			scopeSessionId?: string
		) => {
			const subscriptions = targets.flatMap((pipeline) => {
				const owners = new Map<CueSubscription, SubscriptionOwner>();
				const subs = pipelineToYamlSubscriptions(pipeline, owners);
				return subs.map((sub) => {
					const owner = owners.get(sub);
					const resolvedOwnerId =
						owner?.id?.trim() ||
						(owner?.name ? currentSessions.find((s) => s.name === owner.name)?.id : undefined);
					return {
						...sub,
						...(resolvedOwnerId && !sub.agent_id ? { agent_id: resolvedOwnerId } : {}),
						...(pipeline.name && !sub.pipeline_name ? { pipeline_name: pipeline.name } : {}),
					};
				});
			});
			const ownerIds = Array.from(
				new Set(
					subscriptions.map((sub) => sub.agent_id?.trim()).filter((id): id is string => Boolean(id))
				)
			);
			const owningSessionId =
				scopeSessionId ??
				(ownerIds.length === 1
					? ownerIds[0]
					: ownerIds.length === 0
						? currentSessions[0]?.id
						: undefined);
			const owningSession = owningSessionId
				? currentSessions.find((s) => s.id === owningSessionId)
				: undefined;
			const firstSessionRoot =
				owningSession?.projectRoot ?? currentSessions.find((s) => s.projectRoot)?.projectRoot;
			const normalized = JSON.parse(
				JSON.stringify({
					projectRoot: firstSessionRoot ?? null,
					sessionId: owningSessionId ?? null,
					nonce,
					subscriptions,
				})
			);
			return {
				subscriptions,
				firstSessionRoot,
				owningSessionId,
				snapshot: canonicalJson(normalized),
			};
		},
		[]
	);

	const runPolicyEvaluationNow = useCallback(
		async (
			targets: readonly CuePipeline[],
			currentSessions: readonly SessionInfo[],
			nonce: number,
			scopeSessionId?: string
		): Promise<{
			snapshot: string;
			violations: CuePolicyViolation[];
			error: string | null;
		} | null> => {
			if (policyEvalTimerRef.current !== null) {
				clearTimeout(policyEvalTimerRef.current);
				policyEvalTimerRef.current = null;
			}
			const seq = ++policyEvalSeqRef.current;
			const { subscriptions, firstSessionRoot, owningSessionId, snapshot } = buildPolicySnapshot(
				targets,
				currentSessions,
				nonce,
				scopeSessionId
			);
			const evaluateConfig =
				typeof window !== 'undefined' ? window.maestro?.cuePolicy?.evaluateConfig : undefined;
			if (!evaluateConfig || subscriptions.length === 0) {
				const clean = { snapshot, violations: [] as CuePolicyViolation[], error: null };
				lastEvaluatedPolicyRef.current = clean;
				if (policyMountedRef.current) {
					setPolicyViolations([]);
					setPolicyError(null);
					setPolicyChecking(false);
				}
				return clean;
			}
			if (policyMountedRef.current) {
				setPolicyChecking(true);
			}
			try {
				const result = await evaluateConfig({
					config: { subscriptions },
					projectRoot: firstSessionRoot,
					...(owningSessionId ? { sessionId: owningSessionId } : {}),
					chokePoint: 'config-save',
				});
				if (!policyMountedRef.current || seq !== policyEvalSeqRef.current) {
					return null;
				}
				const violations = Array.isArray(result?.violations) ? result.violations : [];
				const evaluated = { snapshot, violations, error: null };
				lastEvaluatedPolicyRef.current = evaluated;
				setPolicyViolations(violations);
				setPolicyError(null);
				setPolicyChecking(false);
				return evaluated;
			} catch (err: unknown) {
				if (!policyMountedRef.current || seq !== policyEvalSeqRef.current) {
					return null;
				}
				const message = err instanceof Error ? err.message : 'Policy evaluation failed';
				const failed = { snapshot, violations: [] as CuePolicyViolation[], error: message };
				lastEvaluatedPolicyRef.current = failed;
				setPolicyViolations([]);
				setPolicyError(message);
				setPolicyChecking(false);
				return failed;
			}
		},
		[buildPolicySnapshot]
	);

	useEffect(() => {
		const evaluateConfig =
			typeof window !== 'undefined' ? window.maestro?.cuePolicy?.evaluateConfig : undefined;
		if (!evaluateConfig || policyEvalTargets.length === 0) {
			const { snapshot } = buildPolicySnapshot(
				policyEvalTargets,
				sessions,
				policyCheckNonce,
				activeScopeSessionId
			);
			lastEvaluatedPolicyRef.current = { snapshot, violations: [], error: null };
			setPolicyViolations([]);
			setPolicyError(null);
			setPolicyChecking(false);
			return;
		}
		setPolicyChecking(true);
		const timer = setTimeout(() => {
			policyEvalTimerRef.current = null;
			void runPolicyEvaluationNow(
				policyEvalTargets,
				sessions,
				policyCheckNonce,
				activeScopeSessionId
			);
		}, 500);
		policyEvalTimerRef.current = timer;
		return () => {
			clearTimeout(timer);
			if (policyEvalTimerRef.current === timer) {
				policyEvalTimerRef.current = null;
			}
			policyEvalSeqRef.current += 1;
		};
	}, [
		policyEvalTargets,
		sessions,
		policyCheckNonce,
		activeScopeSessionId,
		buildPolicySnapshot,
		runPolicyEvaluationNow,
	]);

	// Map each policy violation to matching canvas node compositeIds (`pipelineId:nodeId`)
	const nodePolicyViolations = useMemo(() => {
		const map = new Map<string, CuePolicyViolation[]>();
		if (policyViolations.length === 0) return map;

		const addToNode = (compositeId: string, violation: CuePolicyViolation) => {
			const existing = map.get(compositeId);
			if (existing) existing.push(violation);
			else map.set(compositeId, [violation]);
		};

		for (const violation of policyViolations) {
			const targetSubs = new Set(violation.blastRadius?.affectedSubscriptions ?? []);
			const targetKey = violation.nodeKey;
			for (const pipeline of policyEvalTargets) {
				for (const node of pipeline.nodes) {
					const compositeId = `${pipeline.id}:${node.id}`;
					if (node.type === 'agent') {
						const data = node.data as AgentNodeData;
						if (
							(targetKey && (data.nodeKey === targetKey || node.id === targetKey)) ||
							(violation.policyId === 'cue.critical.unattended-full-access' &&
								data.permissionMode === 'full')
						) {
							addToNode(compositeId, violation);
						}
					} else if (node.type === 'command') {
						const data = node.data as CommandNodeData;
						if (
							(targetKey && node.id === targetKey) ||
							(data.name && targetSubs.has(data.name)) ||
							(violation.policyId === 'cue.floor.shell-arg-safety' && data.mode === 'shell')
						) {
							addToNode(compositeId, violation);
						}
					} else if (node.type === 'trigger') {
						const data = node.data as TriggerNodeData;
						if (
							(targetKey && node.id === targetKey) ||
							(data.subscriptionName && targetSubs.has(data.subscriptionName)) ||
							(targetSubs.has(pipeline.name) &&
								(violation.policyId === 'cue.guard.heartbeat-interval' ||
									violation.policyId === 'cue.risk.file-watcher-broad-glob' ||
									violation.policyId === 'cue.risk.cost-or-rate-cap-bypass'))
						) {
							addToNode(compositeId, violation);
						}
					}
				}
			}
		}
		return map;
	}, [policyViolations, policyEvalTargets]);

	const handleSelectPolicyNode = useCallback(
		(nodeKey: string) => {
			for (const pipeline of policyEvalTargets) {
				const found = pipeline.nodes.find((n) => {
					if (n.id === nodeKey) return true;
					if (n.type === 'agent' && (n.data as AgentNodeData).nodeKey === nodeKey) return true;
					return false;
				});
				if (found) {
					if (pipelineState.selectedPipelineId !== pipeline.id) {
						handleSelectPipeline(pipeline.id);
					}
					setSelectedNodeId(`${pipeline.id}:${found.id}`);
					return;
				}
			}
		},
		[policyEvalTargets, pipelineState.selectedPipelineId, handleSelectPipeline, setSelectedNodeId]
	);

	const handleApplyPolicySafeFix = useCallback(
		(violation: CuePolicyViolation) => {
			const patch = violation.safeFix?.patch;
			if (!patch) return;
			const targetSubs = new Set(violation.blastRadius?.affectedSubscriptions ?? []);
			for (const pipeline of policyEvalTargets) {
				for (const node of pipeline.nodes) {
					if (node.type === 'command' && typeof patch.shell === 'string') {
						const data = node.data as CommandNodeData;
						if (data.mode === 'shell' && (!targetSubs.size || targetSubs.has(data.name))) {
							onUpdateNode(node.id, { shell: patch.shell });
							return;
						}
					} else if (node.type === 'agent' && typeof patch.permission_mode === 'string') {
						const data = node.data as AgentNodeData;
						if (
							(violation.nodeKey && data.nodeKey === violation.nodeKey) ||
							data.permissionMode === 'full'
						) {
							onUpdateNode(node.id, {
								permissionMode: patch.permission_mode as CuePermissionMode,
							});
							return;
						}
					} else if (node.type === 'trigger') {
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
						if (changed) {
							onUpdateNode(node.id, { config: nextConfig });
							return;
						}
					}
				}
			}
		},
		[policyEvalTargets, onUpdateNode]
	);

	const elevatedViolations = useMemo(
		() => policyViolations.filter((v) => v.tier >= 2),
		[policyViolations]
	);

	const pendingPolicyModalContext = useMemo(() => {
		if (!pendingPolicyReview) return undefined;
		const violationSessionIds = Array.from(
			new Set(
				pendingPolicyReview.violations
					.map((v) => v.sessionId?.trim())
					.filter((id): id is string => Boolean(id))
			)
		);
		const { owningSessionId, firstSessionRoot } = buildPolicySnapshot(
			policyEvalTargets,
			sessions,
			policyCheckNonce,
			activeScopeSessionId
		);
		const resolvedSessionId =
			violationSessionIds.length === 1
				? violationSessionIds[0]
				: violationSessionIds.length > 1
					? undefined
					: owningSessionId;
		const resolvedSession = resolvedSessionId
			? sessions.find((s) => s.id === resolvedSessionId)
			: undefined;
		const resolvedProjectRoot = resolvedSession?.projectRoot ?? firstSessionRoot;
		const pipelineName = policyEvalTargets.length === 1 ? policyEvalTargets[0].name : undefined;
		return {
			projectRoot: resolvedProjectRoot,
			sessionId: resolvedSessionId,
			pipelineName,
		};
	}, [
		pendingPolicyReview,
		buildPolicySnapshot,
		policyEvalTargets,
		sessions,
		policyCheckNonce,
		activeScopeSessionId,
	]);

	const handleSaveWithPolicyCheck = useCallback(async () => {
		let draftsValid = true;
		flushSync(() => {
			draftsValid = flushAllPendingEdits();
		});
		if (!draftsValid) {
			await handleSave();
			return;
		}

		const targets = policyEvalTargetsRef.current;
		const currentSessions = sessionsRef.current;
		const nonce = policyCheckNonceRef.current;
		const scopeSessionId = activeScopeSessionIdRef.current;
		const { snapshot: currentSnapshot } = buildPolicySnapshot(
			targets,
			currentSessions,
			nonce,
			scopeSessionId
		);

		const evaluated =
			lastEvaluatedPolicyRef.current?.snapshot === currentSnapshot
				? lastEvaluatedPolicyRef.current
				: await runPolicyEvaluationNow(targets, currentSessions, nonce, scopeSessionId);

		if (!evaluated) return;

		// Ensure the draft did not change again while the policy check was in flight.
		const { snapshot: latestSnapshot } = buildPolicySnapshot(
			policyEvalTargetsRef.current,
			sessionsRef.current,
			policyCheckNonceRef.current,
			activeScopeSessionIdRef.current
		);
		if (latestSnapshot !== currentSnapshot) return;

		if (evaluated.error || evaluated.violations.some((v) => v.tier === 0)) {
			return;
		}
		const elevated = evaluated.violations.filter((v) => v.tier >= 2);
		if (elevated.length > 0) {
			setPendingPolicyReview({
				violations: elevated,
				saveAfterGrant: true,
				snapshot: currentSnapshot,
			});
			return;
		}
		await handleSave();
	}, [buildPolicySnapshot, runPolicyEvaluationNow, handleSave]);

	// ─── ReactFlow nodes/edges ──────────────────────────────────────────────

	// Compute canonical nodes from pipeline state.
	const computedNodes = useMemo(
		() =>
			convertToReactFlowNodes(
				visiblePipelines,
				pipelineState.selectedPipelineId,
				handleConfigureNodeGuarded,
				{
					onTriggerPipeline: handleTriggerPipeline,
					isSaved: !isDirty,
					runningPipelineIds,
					runningSubscriptionsByPipeline,
					runningAgentsByPipeline,
					nodePolicyViolations,
				},
				theme,
				stableYOffsets,
				// A scoped view is laid out on the fly and never saved, so its
				// cards must not be draggable: a drag would commit an offset
				// computed for the filtered view into the All Pipelines layout.
				// Treating it like the pan tool keeps the cards inert.
				interactionMode === 'hand' || activeScope !== null,
				pipelineHomes
			),
		[
			activeScope,
			pipelineHomes,
			visiblePipelines,
			pipelineState.selectedPipelineId,
			handleConfigureNodeGuarded,
			handleTriggerPipeline,
			isDirty,
			runningPipelineIds,
			runningSubscriptionsByPipeline,
			runningAgentsByPipeline,
			nodePolicyViolations,
			theme,
			stableYOffsets,
			interactionMode,
		]
	);

	// Local display nodes that ReactFlow controls directly. During drag,
	// applyNodeChanges updates this state (cheap setState, no useMemo recompute).
	// On drag end, positions sync back to pipelineState.
	const [displayNodes, setDisplayNodes] = useState<Node[]>(computedNodes);
	// Tracks the `pipelineState.pipelines` reference the resync last observed.
	// A changed reference means a real state MUTATION committed (drag-stop, Tidy/
	// Arrange, discard, node add/delete): take fresh `computedNodes` wholesale.
	// This is load-bearing for discard specifically: discard reverts canonical
	// positions to values that may equal an EARLIER snapshot, which the per-node
	// position comparison below cannot distinguish from a no-op poll refire.
	const lastSyncedPipelinesRef = useRef(visiblePipelines);
	// Tracks the selected pipeline the resync last observed. A selection change
	// (single ↔ All Pipelines, or between pipelines) is USER navigation: it asks
	// for a different set of visible nodes and a different view geometry, so the
	// resync adopts fresh `computedNodes` even while dirty. Distinguishing this
	// from a background recompute is what lets the dirty-freeze below hold the
	// arrangement still WITHOUT stranding nodes when the user switches views.
	const lastSyncedSelectedIdRef = useRef(pipelineState.selectedPipelineId);
	// Same for the agent scope: narrowing All Pipelines to an agent (or
	// widening it back) re-packs the visible cards, which is navigation too.
	const activeScopeId = activeScope?.sessionId ?? null;
	const lastSyncedScopeIdRef = useRef(activeScopeId);
	// Snapshot of the LAST computedNodes positions (by id). In the CLEAN state,
	// when neither the pipelines reference nor the selection changed, the resync
	// compares each fresh computed position against this snapshot to adopt genuine
	// canonical shifts (e.g. a band/offset that lands a render after a view switch)
	// while preserving live positions on pure data-only refires.
	const lastComputedPosRef = useRef<Map<string, { x: number; y: number }>>(
		new Map(computedNodes.map((n) => [n.id, n.position]))
	);
	// One-shot flag: set by an EXPLICIT user-initiated re-layout (Tidy/Arrange).
	// That is the single mutation allowed to move nodes while the pipeline is
	// dirty - the user asked for it by name. Every other committed mutation while
	// dirty (a second drag-stop, an auto-stack offset recompute when a sibling
	// pipeline goes manual, a background poll swapping the pipelines reference)
	// must NOT move anything the user has already arranged. The effect consumes
	// and clears this on the next resync.
	const forceAdoptComputedRef = useRef(false);
	useEffect(() => {
		const pipelinesChanged = lastSyncedPipelinesRef.current !== visiblePipelines;
		const selectionChanged =
			lastSyncedSelectedIdRef.current !== pipelineState.selectedPipelineId ||
			lastSyncedScopeIdRef.current !== activeScopeId;
		lastSyncedPipelinesRef.current = visiblePipelines;
		lastSyncedSelectedIdRef.current = pipelineState.selectedPipelineId;
		lastSyncedScopeIdRef.current = activeScopeId;
		// Capture the PREVIOUS computed positions before overwriting the ref, so
		// the state updater (which runs during reconciliation, after this effect
		// body) closes over the right snapshot.
		const prevComputedPos = lastComputedPosRef.current;
		// Consume the one-shot explicit-relayout flag. Tidy/Arrange is the only
		// mutation permitted to reposition nodes while dirty.
		const forceAdopt = forceAdoptComputedRef.current;
		forceAdoptComputedRef.current = false;
		setDisplayNodes((prev) => {
			// Explicit user-initiated re-layout (Tidy/Arrange): adopt the fresh
			// layout in full, even while dirty - this is the user asking for it.
			if (forceAdopt) return computedNodes;
			// User navigation (selecting a different pipeline, or single vs All):
			// adopt fresh geometry. Not a background refresh; the user asked for it.
			if (selectionChanged) return computedNodes;
			// A CLEAN committed mutation (drag-stop on an otherwise-unchanged
			// pipeline, save, discard): adopt the fresh layout in full. When DIRTY
			// we deliberately fall through to the per-node freeze below so that
			// committing one move never disturbs anything else on the canvas.
			if (pipelinesChanged && !isDirty) return computedNodes;
			// A drag/rearrange is IN FLIGHT (ReactFlow stamps `dragging: true` on
			// the nodes under the cursor). This is the FIRST move of a clean
			// pipeline, before the drag-stop commit has flipped `isDirty`. A
			// poll-driven recompute landing here must NOT touch displayNodes -
			// doing so yanks the node you're holding back to its canonical
			// position. Skip until the gesture ends.
			if (prev.some((n) => n.dragging)) return prev;

			const prevById = new Map(prev.map((n) => [n.id, n]));
			return computedNodes.map((cn) => {
				const existing = prevById.get(cn.id);
				// New node, or a band / content node that appears when switching into
				// All-Pipelines view: surface it. Adding a node is never a "revert".
				if (!existing) return cn;
				// UNSAVED EDITS: freeze every existing node's on-screen position.
				// Once the user has moved something the pipeline is dirty, and NO
				// recompute - background (activeRuns poll, theme change,
				// running-state Sets, a layout re-fit) OR committed (a later
				// drag-stop, an auto-stack offset shift when a sibling pipeline goes
				// manual) - may move anything they've already arranged until they
				// Save or Discard. Non-positional data (isRunning, etc.) still
				// updates - only the position is pinned. This is the hard rule the
				// user asked for: as soon as you move something, the view holds
				// still until you commit or revert. Explicit Tidy/Arrange
				// (`forceAdopt`) and Save/Discard are the only ways out.
				if (isDirty) return { ...cn, position: existing.position };
				// CLEAN state: adopt a genuine canonical position change (band/offset
				// lag on a view switch); otherwise preserve to avoid needless churn.
				const prevPos = prevComputedPos.get(cn.id);
				if (!prevPos || prevPos.x !== cn.position.x || prevPos.y !== cn.position.y) {
					return cn;
				}
				return { ...cn, position: existing.position };
			});
		});
		lastComputedPosRef.current = new Map(computedNodes.map((n) => [n.id, n.position]));
	}, [computedNodes, visiblePipelines, pipelineState.selectedPipelineId, activeScopeId, isDirty]);

	const nodes = displayNodes;

	const edges = useMemo(
		() =>
			convertToReactFlowEdges(
				visiblePipelines,
				pipelineState.selectedPipelineId,
				selectedEdgeId,
				theme,
				runningAgentsByPipeline,
				optimisticTriggeredPipelineIds
			),
		[
			visiblePipelines,
			pipelineState.selectedPipelineId,
			runningAgentsByPipeline,
			optimisticTriggeredPipelineIds,
			selectedEdgeId,
			theme,
		]
	);

	// ─── Auto-arrange ──────────────────────────────────────────────────────
	// In All-Pipelines view, pack the group cards into a grid (viewOffset per
	// pipeline). In a single-pipeline view, lay that pipeline's nodes out in
	// flow-depth columns. Either way: mutate canonical state (flips dirty,
	// undoable via Discard), persist like a drag, then re-fit so the result
	// is centered in view.
	// Snapshot the CURRENTLY rendered node widths before a layout pass.
	// Nodes render at `width: max-content`, so the layout can only space
	// columns correctly if it knows each node's real width - ReactFlow has
	// already measured them. Keyed by canonical node id (strip the
	// `${pipelineId}:` composite prefix). Heights are fixed per type, so
	// only width needs measuring.
	const snapshotMeasuredWidths = useCallback(() => {
		const measuredWidths = new Map<string, number>();
		for (const n of reactFlowInstance.getNodes()) {
			if (typeof n.width !== 'number' || n.width <= 0) continue;
			// A cluster box is keyed by session id, not a canonical node id, and
			// its width is derived from the cards rather than measured content.
			if (n.type === 'agent-cluster') continue;
			const sep = n.id.indexOf(':');
			measuredWidths.set(sep === -1 ? n.id : n.id.slice(sep + 1), n.width);
		}
		return measuredWidths;
	}, [reactFlowInstance]);

	const handleArrange = useCallback(
		(mode: 'tidy' | 'untangle') => {
			const measuredWidths = snapshotMeasuredWidths();

			setPipelineState((prev) => {
				if (prev.selectedPipelineId === null) {
					// All-Pipelines view: no edges between cards to cross, so both
					// modes just pack the group cards, one cluster per home agent.
					const offsets = arrangePipelineGroups(
						prev.pipelines,
						stableYOffsetsRef.current,
						measuredWidths,
						resolvePipelineHomes(prev.pipelines, graphSessions)
					);
					if (offsets.size === 0) return prev;
					// Explicit re-layout that actually moves something: let the next
					// resync adopt the freshly arranged positions despite dirty.
					forceAdoptComputedRef.current = true;
					return {
						...prev,
						pipelines: prev.pipelines.map((p) => {
							const next = offsets.get(p.id);
							return next ? { ...p, viewOffset: next } : p;
						}),
					};
				}
				// Arrange repacks the sub-circuits to best fill the visible canvas, so
				// it needs the editor's current viewport aspect. Tidy keeps the user's
				// columns where they are and ignores it.
				const rect = containerRef.current?.getBoundingClientRect();
				const viewport =
					rect && rect.width > 0 && rect.height > 0
						? { width: rect.width, height: rect.height }
						: undefined;
				// Explicit re-layout: let the next resync adopt the arranged nodes
				// despite this flipping the pipeline dirty.
				forceAdoptComputedRef.current = true;
				return {
					...prev,
					pipelines: prev.pipelines.map((p) =>
						p.id === prev.selectedPipelineId
							? {
									...p,
									nodes:
										mode === 'untangle'
											? untanglePipelineNodes(p, measuredWidths, viewport)
											: arrangePipelineNodes(p, measuredWidths),
								}
							: p
					),
				};
			});
			persistLayout();
			// Wait for React → ReactFlow to re-measure the moved nodes before fitting.
			setTimeout(() => reactFlowInstance.fitView({ padding: 0.2, duration: 300 }), 180);
		},
		[
			setPipelineState,
			persistLayout,
			stableYOffsetsRef,
			reactFlowInstance,
			containerRef,
			snapshotMeasuredWidths,
			graphSessions,
		]
	);

	// ─── Auto-heal: the layout maintains itself ────────────────────────────
	// The canvas is machine-formatted (gofmt for pipelines): whenever a
	// pipeline's TOPOLOGY changes - a node dropped, an edge connected, a node
	// or edge deleted, a node duplicated, a discard reloading from YAML - the
	// whole board is re-beautified automatically: crossing-minimized flow
	// columns per pipeline, masonry-packed group cards. Nobody should ever
	// need the Tidy/Arrange buttons to make it presentable; they remain as
	// explicit "re-layout now" verbs.
	//
	// Topology signatures are per-pipeline (sorted node ids + edge pairs), so
	// drags and data edits (renames, prompt/config changes, color changes)
	// never trigger a heal - the untangle order-seed respects drag ordering,
	// and healing on keystrokes would make the config panels unusable.
	//
	// Dirtiness is preserved, not created: when the pre-heal state matched
	// savedStateRef (clean - e.g. right after Discard restores naive YAML
	// positions), the ref is advanced to the healed snapshot so healing alone
	// never raises the unsaved-changes banner. A real user mutation is already
	// dirty before the heal and stays dirty.
	const topologySignaturesRef = useRef<Map<string, string> | null>(null);
	useEffect(() => {
		// Until the initial restore lands, pipelines are empty/partial; the load
		// path (usePipelineLayout) beautifies its own result, so the first
		// observation here just records signatures.
		if (!pipelinesLoaded) return;
		const signatures = new Map(
			pipelineState.pipelines.map((p) => [
				p.id,
				p.nodes
					.map((n) => n.id)
					.sort()
					.join(',') +
					';' +
					p.edges
						.map((e) => `${e.source}>${e.target}`)
						.sort()
						.join(','),
			])
		);
		const prev = topologySignaturesRef.current;
		topologySignaturesRef.current = signatures;
		if (!prev) return;
		let structureChanged = prev.size !== signatures.size;
		if (!structureChanged) {
			for (const [id, sig] of signatures) {
				if (prev.get(id) !== sig) {
					structureChanged = true;
					break;
				}
			}
		}
		if (!structureChanged) return;

		const basePipelines = pipelineState.pipelines;
		const rect = containerRef.current?.getBoundingClientRect();
		const viewport =
			rect && rect.width > 0 && rect.height > 0
				? { width: rect.width, height: rect.height }
				: { width: window.innerWidth, height: window.innerHeight };
		const healed = beautifyPipelineLayouts(
			basePipelines,
			viewport,
			snapshotMeasuredWidths(),
			resolvePipelineHomes(basePipelines, graphSessions)
		);
		const baseJson = JSON.stringify(basePipelines);
		const healedJson = JSON.stringify(healed);
		if (healedJson === baseJson) return;

		// Explicit machine re-layout: let the resync adopt the healed positions
		// even while dirty (same one-shot flag the Tidy/Arrange buttons use).
		forceAdoptComputedRef.current = true;
		setPipelineState((prevState) =>
			prevState.pipelines === basePipelines ? { ...prevState, pipelines: healed } : prevState
		);
		if (savedStateRef.current === baseJson) {
			savedStateRef.current = healedJson;
		}
		persistLayout();
	}, [
		pipelineState.pipelines,
		pipelinesLoaded,
		setPipelineState,
		persistLayout,
		savedStateRef,
		snapshotMeasuredWidths,
		graphSessions,
	]);

	// ─── Collision guard: two nodes may never be drawn on top of each other ──
	// The heal above only fires on TOPOLOGY changes, and every layout pass has
	// to guess a node's width when it runs (nodes are `width: max-content`, and
	// the load heal runs before ReactFlow has measured anything). Two ordinary
	// edits slip through that: renaming a subscription - a DATA edit, no
	// topology change - grows the node under the old column spacing, and a
	// wide UI font renders every label wider than the text estimate predicted.
	// Both end with one node covering its neighbour.
	//
	// So the last word on spacing belongs to the geometry ReactFlow actually
	// measured, not to an estimate: this re-runs whenever a measured width
	// changes and pushes any colliding nodes apart. It is a no-op unless nodes
	// genuinely overlap, which is what lets it watch every measurement without
	// fighting the user's own arrangement.
	const measuredWidthSignature = useStore((s) => {
		let signature = '';
		s.nodeInternals.forEach((n) => {
			signature += `${n.id}:${Math.round(n.width ?? 0)};`;
		});
		return signature;
	});
	useEffect(() => {
		if (!pipelinesLoaded) return;
		// The guard's authority IS the measurement: with nothing measured yet
		// (first mount, headless render) there is no collision to be sure of, and
		// re-deriving positions from the estimate alone would just be the heal
		// again, moving nodes nobody can see overlapping.
		const measuredWidths = snapshotMeasuredWidths();
		if (measuredWidths.size === 0) return;
		const basePipelines = pipelineState.pipelines;
		let changed = false;
		const separated = basePipelines.map((p) => {
			const nodes = separateOverlappingNodes(p, measuredWidths);
			if (nodes === p.nodes) return p;
			changed = true;
			return { ...p, nodes };
		});
		if (!changed) return;

		// Un-overlapping is a machine re-layout, like Tidy: it is allowed to move
		// nodes while dirty (leaving them stacked is never the right answer), and
		// it never CREATES dirt - when the pre-guard state was saved, the saved
		// snapshot advances with it.
		forceAdoptComputedRef.current = true;
		const baseJson = JSON.stringify(basePipelines);
		setPipelineState((prevState) =>
			prevState.pipelines === basePipelines ? { ...prevState, pipelines: separated } : prevState
		);
		if (savedStateRef.current === baseJson) {
			savedStateRef.current = JSON.stringify(separated);
		}
		persistLayout();
	}, [
		measuredWidthSignature,
		pipelineState.pipelines,
		pipelinesLoaded,
		setPipelineState,
		persistLayout,
		savedStateRef,
		snapshotMeasuredWidths,
	]);

	const arrangeConfirmMessage = useMemo(() => {
		if (isAllPipelinesView) {
			const count = pipelineState.pipelines.filter((p) => p.nodes.length > 0).length;
			return `This will group all ${count} pipeline${count === 1 ? '' : 's'} by the agent that owns them and pack each group into a tidy grid. Your current placement is preserved as ordering, just aligned. You can undo with Discard before saving.`;
		}
		const name = pipelineState.pipelines.find(
			(p) => p.id === pipelineState.selectedPipelineId
		)?.name;
		const target = `"${name ?? 'this pipeline'}"`;
		if (arrangeConfirmMode === 'untangle') {
			return `Arrange will reposition the nodes in ${target} into a clean left-to-right layout, reorder them within each column to minimize crossing edges, and pack independent sub-circuits into as many columns as needed to fit the view. You can undo with Discard before saving.`;
		}
		return `Tidy will align the nodes in ${target} into clean left-to-right columns, keeping their current top-to-bottom order and your current column layout. You can undo with Discard before saving.`;
	}, [
		isAllPipelinesView,
		arrangeConfirmMode,
		pipelineState.pipelines,
		pipelineState.selectedPipelineId,
	]);

	// ─── Canvas callbacks ──────────────────────────────────────────────────
	const canvasCallbacks = usePipelineCanvasCallbacks({
		state: { pipelineState, isAllPipelinesView },
		refs: { stableYOffsetsRef },
		display: { nodes, edges, setDisplayNodes },
		actions: { setPipelineState, persistLayout },
		selection: { setSelectedNodeId, setSelectedEdgeId },
		reactFlowInstance,
	});

	// ─── Keyboard shortcuts ────────────────────────────────────────────────
	usePipelineKeyboard({
		isAllPipelinesView,
		selectedNode,
		selectedNodePipelineId,
		selectedEdge,
		selectedEdgePipelineId,
		selectedNodeId,
		selectedEdgeId,
		triggerDrawerOpen,
		agentDrawerOpen,
		onDeleteNode,
		onDeleteEdge,
		setSelectedNodeId,
		setSelectedEdgeId,
		setTriggerDrawerOpen,
		setAgentDrawerOpen,
		setInteractionMode,
		handleSave: handleSaveWithPolicyCheck,
		zoomIn: reactFlowInstance.zoomIn,
		zoomOut: reactFlowInstance.zoomOut,
		fitView: reactFlowInstance.fitView,
		setIsLocked,
		containerRef,
	});

	// ─── Context menu ──────────────────────────────────────────────────────
	const {
		contextMenu,
		setContextMenu,
		onNodeContextMenu,
		handleContextMenuConfigure,
		handleContextMenuDelete,
		handleContextMenuDuplicate,
	} = usePipelineContextMenu({
		isAllPipelinesView,
		setPipelineState,
		setSelectedNodeId,
		setSelectedEdgeId,
	});

	// ─── Read-only click wrappers for All Pipelines view ───────────────────
	// Clicking a node/edge normally sets selection, which opens the node or
	// edge config panel with editable fields. In All Pipelines view nothing
	// is editable, so short-circuit selection at the source. Any pre-existing
	// selection from before the view switch is additionally guarded at panel
	// render time in PipelineCanvas.
	const onNodeClickGuarded = useCallback(
		(event: React.MouseEvent, node: Node) => {
			if (isAllPipelinesView) return;
			onNodeClick(event, node);
		},
		[isAllPipelinesView, onNodeClick]
	);
	const onEdgeClickGuarded = useCallback(
		(event: React.MouseEvent, edge: Edge) => {
			if (isAllPipelinesView) return;
			onEdgeClick(event, edge);
		},
		[isAllPipelinesView, onEdgeClick]
	);

	// ─── Render ──────────────────────────────────────────────────────────────

	return (
		<div
			ref={containerRef}
			className="flex-1 flex flex-col"
			style={{ width: '100%', height: '100%' }}
		>
			<PipelineToolbar
				theme={theme}
				isAllPipelinesView={isAllPipelinesView}
				triggerDrawerOpen={triggerDrawerOpen}
				setTriggerDrawerOpen={setTriggerDrawerOpen}
				agentDrawerOpen={agentDrawerOpen}
				setAgentDrawerOpen={setAgentDrawerOpen}
				pipelines={pipelineState.pipelines}
				selectedPipelineId={pipelineState.selectedPipelineId}
				selectPipeline={handleSelectPipeline}
				agentScopes={agentScopes}
				activeScope={activeScope}
				onSelectAgentScope={handleSelectAgentScope}
				onClearScope={handleClearScope}
				parentScope={parentScope}
				onReturnToScope={handleReturnToScope}
				createPipeline={createPipeline}
				deletePipeline={deletePipeline}
				renamePipeline={renamePipeline}
				changePipelineColor={changePipelineColor}
				isDirty={isDirty}
				saveStatus={saveStatus}
				handleSave={handleSaveWithPolicyCheck}
				handleDiscard={handleDiscard}
				validationErrors={validationErrors}
				policyViolations={policyViolations}
				policyChecking={policyChecking}
				policyError={policyError}
				onRetryPolicyCheck={() => setPolicyCheckNonce((n) => n + 1)}
				onSelectPolicyNode={handleSelectPolicyNode}
				onApplyPolicySafeFix={handleApplyPolicySafeFix}
				onReviewPolicyElevated={
					elevatedViolations.length > 0
						? () =>
								setPendingPolicyReview({
									violations: elevatedViolations,
									saveAfterGrant: false,
								})
						: undefined
				}
			/>

			<PipelineCanvas
				theme={theme}
				nodes={nodes}
				edges={edges}
				isReadOnly={isAllPipelinesView}
				onNodesChange={canvasCallbacks.onNodesChange}
				onEdgesChange={canvasCallbacks.onEdgesChange}
				onConnect={canvasCallbacks.onConnect}
				isValidConnection={canvasCallbacks.isValidConnection}
				onNodeClick={onNodeClickGuarded}
				onEdgeClick={onEdgeClickGuarded}
				onPaneClick={onPaneClick}
				onNodeContextMenu={onNodeContextMenu}
				onNodeDragStart={canvasCallbacks.onNodeDragStart}
				onNodeDrag={canvasCallbacks.onNodeDrag}
				onNodeDragStop={canvasCallbacks.onNodeDragStop}
				onDragOver={canvasCallbacks.onDragOver}
				onDrop={canvasCallbacks.onDrop}
				triggerDrawerOpen={triggerDrawerOpen}
				setTriggerDrawerOpen={setTriggerDrawerOpen}
				agentDrawerOpen={agentDrawerOpen}
				setAgentDrawerOpen={setAgentDrawerOpen}
				sessions={sessions}
				groups={groups}
				onCanvasSessionIds={onCanvasSessionIds}
				pipelineCount={pipelineState.pipelines.length}
				createPipeline={createPipeline}
				selectedPipelineId={pipelineState.selectedPipelineId}
				// The legend lists what is drawn: a scoped view names only its own
				// pipelines. Config panels read this too, but they only render in
				// a single-pipeline view, where no scope applies and this is the
				// full canonical list.
				pipelines={visiblePipelines}
				selectPipeline={handleSelectPipeline}
				selectedNode={selectedNode}
				selectedEdge={selectedEdge}
				selectedNodeHasOutgoingEdge={selectedNodeHasOutgoingEdge}
				hasIncomingAgentEdges={hasIncomingAgentEdges}
				incomingAgentEdgeCount={incomingAgentEdgeCount}
				incomingAgentEdges={incomingAgentEdges}
				incomingTriggerEdges={incomingTriggerEdges}
				onUpdateNode={onUpdateNode}
				onUpdateEdgePrompt={onUpdateEdgePrompt}
				onDeleteNode={onDeleteNode}
				onCloseNodeConfig={() => setSelectedNodeId(null)}
				onSwitchToSession={onSwitchToSession}
				triggerDrawerOpenForConfig={triggerDrawerOpen}
				agentDrawerOpenForConfig={agentDrawerOpen}
				edgeSourceNode={edgeSourceNode}
				edgeTargetNode={edgeTargetNode}
				selectedEdgePipelineColor={selectedEdgePipelineColor}
				onUpdateEdge={onUpdateEdge}
				onDeleteEdge={onDeleteEdge}
				onTriggerPipeline={handleTriggerPipeline}
				isDirty={isDirty}
				runningPipelineIds={runningPipelineIds}
				isLoading={graphLoading || (graphSessions.length > 0 && !pipelinesLoaded)}
				interactionMode={interactionMode}
				setInteractionMode={setInteractionMode}
				isLocked={isLocked}
				setIsLocked={setIsLocked}
				onTidy={() => setArrangeConfirmMode('tidy')}
				// A scoped view is packed on the fly and never saved, so there is
				// nothing for Arrange to do there.
				onArrange={activeScope ? undefined : () => setArrangeConfirmMode('untangle')}
			/>

			{arrangeConfirmMode !== null && (
				<ConfirmModal
					theme={theme}
					title={arrangeConfirmMode === 'untangle' ? 'Arrange layout' : 'Tidy layout'}
					message={arrangeConfirmMessage}
					destructive={false}
					confirmLabel={arrangeConfirmMode === 'untangle' ? 'Arrange' : 'Tidy'}
					headerIcon={<LayoutGrid className="w-4 h-4" style={{ color: theme.colors.accent }} />}
					icon={<LayoutGrid className="w-5 h-5" style={{ color: theme.colors.warning }} />}
					onConfirm={() => handleArrange(arrangeConfirmMode)}
					onClose={() => setArrangeConfirmMode(null)}
				/>
			)}

			{contextMenu && (
				<PipelineContextMenu
					contextMenu={contextMenu}
					theme={theme}
					onConfigure={handleContextMenuConfigure}
					onDelete={handleContextMenuDelete}
					onDuplicate={handleContextMenuDuplicate}
					onDismiss={() => setContextMenu(null)}
				/>
			)}

			{pendingPolicyReview &&
				(pendingPolicyReview.violations.some((v) => v.tier === 3) ? (
					<CuePolicyCriticalModal
						theme={theme}
						violations={pendingPolicyReview.violations}
						targetLabel={
							policyEvalTargets.length === 1 ? policyEvalTargets[0].name : 'Cue Pipelines'
						}
						context={pendingPolicyModalContext}
						onApplySaferAlternative={(violation) => {
							handleApplyPolicySafeFix(violation);
							setPendingPolicyReview(null);
						}}
						onGranted={() => {
							const shouldSave = pendingPolicyReview.saveAfterGrant;
							const reviewedSnapshot = pendingPolicyReview.snapshot;
							setPendingPolicyReview(null);
							setPolicyCheckNonce((n) => n + 1);
							if (shouldSave) {
								const { snapshot: latestSnapshot } = buildPolicySnapshot(
									policyEvalTargetsRef.current,
									sessionsRef.current,
									policyCheckNonceRef.current,
									activeScopeSessionIdRef.current
								);
								if (!reviewedSnapshot || latestSnapshot === reviewedSnapshot) {
									void handleSave();
								}
							}
						}}
						onClose={() => setPendingPolicyReview(null)}
					/>
				) : (
					<CuePolicyRiskModal
						theme={theme}
						violations={pendingPolicyReview.violations}
						targetLabel={
							policyEvalTargets.length === 1 ? policyEvalTargets[0].name : 'Cue Pipelines'
						}
						context={pendingPolicyModalContext}
						onApplySaferAlternative={(violation) => {
							handleApplyPolicySafeFix(violation);
							setPendingPolicyReview(null);
						}}
						onGranted={() => {
							const shouldSave = pendingPolicyReview.saveAfterGrant;
							const reviewedSnapshot = pendingPolicyReview.snapshot;
							setPendingPolicyReview(null);
							setPolicyCheckNonce((n) => n + 1);
							if (shouldSave) {
								const { snapshot: latestSnapshot } = buildPolicySnapshot(
									policyEvalTargetsRef.current,
									sessionsRef.current,
									policyCheckNonceRef.current,
									activeScopeSessionIdRef.current
								);
								if (!reviewedSnapshot || latestSnapshot === reviewedSnapshot) {
									void handleSave();
								}
							}
						}}
						onClose={() => setPendingPolicyReview(null)}
					/>
				))}
		</div>
	);
}

export function CuePipelineEditor(props: CuePipelineEditorProps) {
	return (
		<ReactFlowProvider>
			<CuePipelineEditorInner {...props} />
		</ReactFlowProvider>
	);
}
