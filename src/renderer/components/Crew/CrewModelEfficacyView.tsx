/**
 * CrewModelEfficacyView - Top-level Model Efficacy tab shell inside Crew HQ.
 *
 * Implements:
 * - Top toolbar: 5-way sub-view SegmentedControl, Work Domain / Task Shape Lens toggle,
 *   1W / 1M / 1Q / All Horizon selector, Grouped / Split Versions toggle, and persistent
 *   Tuning (N) button opening the Harness Profile Diff Drawer.
 * - Collapsible Quick Pick bar (work-domain / task-shape filter chips + Quality / Fastest / Value
 *   goal toggle -> compact Top Pick pill when collapsed, full verdict row when expanded).
 * - All 5 finished UI states: loading, error, empty, partial (sparse coverage), and populated.
 * - Right-side slide-over drawer (`lg:col-span-4`, `role="complementary"`, closes via Esc):
 *   - Cell Evidence Drawer (3-way outcome bar, Verified Pass % + Wilson 95% CI, Efficacy Index,
 *     Retry Tax, Cost / Verified Pass with priced/total, Median Speed & VVU, Run Receipts).
 *   - Harness Profile Diff Drawer (line-by-line JSON diff against `model-profiles.json`, evidence
 *     citation + confidence pill, Copy Patch, desktop-only Apply Patch + Undo restore, and
 *     read-only guard when viewing a remote Federation peer mirror).
 *
 * Hard invariants:
 * - Zero hardcoded hex colors (theme.colors.* + colorContrast.ts + crewTheme.tsx only).
 * - Zero raw HTML injection (strictly declarative React JSX).
 * - WCAG AA >= 4.5:1 text contrast + distinct provider SVG shapes + border-style confidence grammar.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
	AlertTriangle,
	Check,
	ChevronDown,
	ChevronRight,
	Copy,
	Eye,
	FileJson,
	Layers,
	RefreshCw,
	RotateCcw,
	ShieldAlert,
	SlidersHorizontal,
	Sparkles,
	X,
} from 'lucide-react';
import type { Theme } from '../../types';
import { SegmentedControl } from '../ui/SegmentedControl';
import { SkeletonBox } from '../ui/SkeletonBox';
import { useEventListener } from '../../hooks/utils/useEventListener';
import {
	buildModelEfficacyFilterKey,
	getModelEfficacyReportFilterKey,
	useCrewStore,
	type CrewModelEfficacyDrawerState,
} from '../../stores/crewStore';
import { notifyToast } from '../../stores/notificationStore';
import { safeClipboardWrite } from '../../utils/clipboard';
import { useCrewWorkspaceHash } from '../../utils/crewWorkspaceHash';
import { useCopiedFeedback } from '../../hooks/ui/useCopiedFeedback';
import { AA_CONTRAST, readableTextOn, transparentize } from '../../../shared/colorContrast';
import { formatCost, formatCount } from '../../../shared/formatters';
import { formatDurationHuman } from '../../../shared/duration';
import { CREW_MODEL_PROMPT_WEIGHTS } from '../../../shared/crew/constants';
import type {
	CrewAnalyticsHorizon,
	CrewModelEfficacyGoal,
	CrewModelEfficacyLens,
	CrewModelEfficacyReport,
	CrewModelEfficacySubView,
	CrewModelProfileConfig,
	CrewModelPromptWeight,
	CrewModelRunRecord,
	CrewModelSummary,
	CrewModelTuningRecommendation,
	CrewModelWorkCell,
} from '../../../shared/crew/types';
import {
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	sanitizeBoardDisplayText,
} from './crewTheme';
import {
	CrewModelProviderGlyph,
	formatConfidenceLabel,
	formatModelCost,
	formatModelSpeed,
	getConfidenceBorderStyle,
	getCrewProviderVisual,
	type CrewModelProviderShape,
	type CrewModelProviderVisual,
} from './crewModelVisuals';
import { CrewModelCapabilityRadar } from './CrewModelCapabilityRadar';
import { CrewModelWorkTypeTracks } from './CrewModelWorkTypeTracks';
import { CrewModelEfficacyMatrix } from './CrewModelEfficacyMatrix';
import { CrewModelParetoScatter } from './CrewModelParetoScatter';
import {
	CrewModelOrchestrationView,
	resolveTopologyCohortCell,
} from './CrewModelOrchestrationView';

export {
	CrewModelProviderGlyph,
	formatConfidenceLabel,
	formatModelCost,
	formatModelSpeed,
	getConfidenceBorderStyle,
	getCrewProviderVisual,
	type CrewModelProviderShape,
	type CrewModelProviderVisual,
};

const VERBATIM_ALL_WORKSPACES_ENCLAVE_NOTICE =
	'All Workspaces (commercial compartment only; regulated enclaves excluded)';

type CrewModelHorizonChoice = '1w' | '1m' | '1q' | 'all';

export interface CrewPromptWeightMeta {
	readonly label: string;
	readonly description: string;
}

export const CREW_PROMPT_WEIGHT_META: Readonly<
	Record<CrewModelPromptWeight, CrewPromptWeightMeta>
> = {
	auto: {
		label: 'Auto',
		description: 'Adaptive prompt weight selected from task complexity',
	},
	lean: {
		label: 'Lean',
		description: 'Minimal ceremony and concise instructions',
	},
	guided: {
		label: 'Guided',
		description: 'Structured guidance with explicit verification checkpoints',
	},
	strict: {
		label: 'Strict',
		description: 'Full ceremony, strict guardrails, single-slice threshold <= 1',
	},
};

export function formatPromptWeightLabel(weight: string | null | undefined): string {
	if (!weight) return CREW_PROMPT_WEIGHT_META.auto.label;
	const normalized = weight.trim().toLowerCase() as CrewModelPromptWeight;
	if (normalized in CREW_PROMPT_WEIGHT_META) {
		return CREW_PROMPT_WEIGHT_META[normalized].label;
	}
	return sanitizeBoardDisplayText(weight);
}

export function getPromptWeightDescription(weight: string | null | undefined): string | null {
	if (!weight) return null;
	const normalized = weight.trim().toLowerCase() as CrewModelPromptWeight;
	return normalized in CREW_PROMPT_WEIGHT_META
		? CREW_PROMPT_WEIGHT_META[normalized].description
		: null;
}

export interface ResolvedModelProfile {
	effectiveProfile: CrewModelProfileConfig;
	directProfile: CrewModelProfileConfig | null;
	defaultProfile: CrewModelProfileConfig | null;
	hasDirectOverride: boolean;
	hasInheritedDefault: boolean;
	inheritedKeys: string[];
}

export function resolveEffectiveModelProfile(
	userProfiles: Readonly<Record<string, CrewModelProfileConfig>> | null | undefined,
	modelId: string,
	modelFamily?: string
): ResolvedModelProfile {
	const profiles = userProfiles ?? {};
	const defaultProfile = profiles.default ?? null;
	const familyProfile =
		modelFamily && modelFamily !== 'default' && modelFamily !== modelId
			? (profiles[modelFamily] ?? null)
			: null;
	const directProfile = modelId === 'default' ? defaultProfile : (profiles[modelId] ?? null);

	const defaultFields = defaultProfile ? stripProfileUpdatedAt(defaultProfile) : {};
	const familyFields = familyProfile ? stripProfileUpdatedAt(familyProfile) : {};
	const directFields = directProfile ? stripProfileUpdatedAt(directProfile) : {};

	const effectiveProfile: CrewModelProfileConfig = {
		...defaultFields,
		...familyFields,
		...directFields,
		...(directProfile?.updatedAt ? { updatedAt: directProfile.updatedAt } : {}),
	};

	const inheritedKeys =
		modelId === 'default'
			? []
			: Object.keys(defaultFields).filter(
					(key) =>
						defaultFields[key as keyof typeof defaultFields] !== undefined &&
						directFields[key as keyof typeof directFields] === undefined &&
						familyFields[key as keyof typeof familyFields] === undefined
				);

	const hasDirectOverride = Object.keys(directFields).length > 0;
	const hasInheritedDefault = modelId !== 'default' && inheritedKeys.length > 0;

	return {
		effectiveProfile,
		directProfile,
		defaultProfile,
		hasDirectOverride,
		hasInheritedDefault,
		inheritedKeys,
	};
}

export interface CrewQuickPickVerdict {
	winner: CrewModelSummary;
	winnerCell: CrewModelWorkCell;
	runnerUp: { model: CrewModelSummary; cell: CrewModelWorkCell } | null;
	verifierLabel: string;
	topology: string;
	promptWeight?: string;
	inheritedDefault?: boolean;
}

/**
 * Pure deterministic Quick Pick recommender over a `CrewModelEfficacyReport`.
 * Never recommends a 0%-pass model; prefers `n >= 3` when available.
 */
export function computeQuickPickRecommendation(
	report: CrewModelEfficacyReport,
	selectedBucketId: string,
	goal: CrewModelEfficacyGoal
): CrewQuickPickVerdict | null {
	const candidates: Array<{ model: CrewModelSummary; cell: CrewModelWorkCell }> = [];

	for (const model of report.byModel) {
		const cell =
			selectedBucketId === 'all'
				? model.overall
				: (report.cells[`${model.key}||${selectedBucketId}`] ?? null);
		if (cell && cell.passes > 0) {
			candidates.push({ model, cell });
		}
	}

	if (candidates.length === 0) return null;

	const reliable = candidates.filter((c) => c.cell.n >= 3);
	const pool = reliable.length > 0 ? [...reliable] : [...candidates];

	pool.sort((a, b) => {
		if (goal === 'speed') {
			const aMs = a.cell.medianMs > 0 ? a.cell.medianMs : Number.MAX_SAFE_INTEGER;
			const bMs = b.cell.medianMs > 0 ? b.cell.medianMs : Number.MAX_SAFE_INTEGER;
			return (
				aMs - bMs ||
				b.cell.passRate - a.cell.passRate ||
				b.cell.composite - a.cell.composite ||
				a.model.key.localeCompare(b.model.key)
			);
		}
		if (goal === 'value') {
			const aVvu = a.cell.vvuPerDollar ?? -1;
			const bVvu = b.cell.vvuPerDollar ?? -1;
			if (aVvu !== bVvu) return bVvu - aVvu;
			const aCost = a.cell.costPerPass ?? Number.MAX_SAFE_INTEGER;
			const bCost = b.cell.costPerPass ?? Number.MAX_SAFE_INTEGER;
			if (aCost !== bCost) return aCost - bCost;
			return b.cell.composite - a.cell.composite || a.model.key.localeCompare(b.model.key);
		}
		return (
			b.cell.composite - a.cell.composite ||
			b.cell.passRate - a.cell.passRate ||
			b.cell.n - a.cell.n ||
			a.model.key.localeCompare(b.model.key)
		);
	});

	const top = pool[0];
	const runnerUp = pool[1] ?? null;

	// Choose cross-family verifier from empirical verifierPairs first, else another provider in byModel.
	let verifierLabel = '';
	const matchingPairs = report.verifierPairs
		.filter(
			(pair) =>
				!pair.isSameFamily &&
				!pair.rubberStamp &&
				pair.slices > 0 &&
				(pair.workerFamily.toLowerCase() === top.model.modelFamily.toLowerCase() ||
					pair.workerFamily.toLowerCase() === top.model.provider.toLowerCase())
		)
		.sort((a, b) => b.catchRatePct - a.catchRatePct || b.slices - a.slices);

	if (matchingPairs.length > 0) {
		verifierLabel = `${matchingPairs[0].verifierFamily} (${Math.round(matchingPairs[0].catchRatePct)}% catch)`;
	} else {
		const crossProviderModel = report.byModel.find(
			(m) => m.provider !== top.model.provider && m.overall.passes > 0
		);
		if (crossProviderModel) {
			const providerName = crossProviderModel.provider
				? crossProviderModel.provider.charAt(0).toUpperCase() + crossProviderModel.provider.slice(1)
				: 'Cross-family';
			verifierLabel = `${crossProviderModel.key} (${providerName})`;
		} else {
			verifierLabel =
				top.model.provider === 'anthropic'
					? 'OpenAI / Codex (cross-family)'
					: 'Anthropic / Claude (cross-family)';
		}
	}

	const resolvedProfile = resolveEffectiveModelProfile(
		report.userProfiles,
		top.model.modelId,
		top.model.modelFamily
	);
	const activeWeight = resolvedProfile.effectiveProfile.promptWeight;
	const preferSingleBelow =
		resolvedProfile.effectiveProfile.preferSingleBelowSlices ?? (activeWeight === 'strict' ? 1 : 3);
	const isMultiSliceWork =
		selectedBucketId === 'multi-slice-feature' ||
		selectedBucketId === 'security-audit' ||
		selectedBucketId === 'security';
	const topology =
		activeWeight === 'strict'
			? isMultiSliceWork
				? `flashmob-audit (strict, >= ${Math.max(1, preferSingleBelow)} slices)`
				: `solo-guided (strict, <= ${Math.min(preferSingleBelow, 1)} slice)`
			: isMultiSliceWork
				? `flashmob-lean (>= ${preferSingleBelow} slices)`
				: `single-freehand (< ${preferSingleBelow} slices)`;

	return {
		winner: top.model,
		winnerCell: top.cell,
		runnerUp,
		verifierLabel,
		topology,
		promptWeight: activeWeight,
		inheritedDefault: resolvedProfile.hasInheritedDefault && !resolvedProfile.hasDirectOverride,
	};
}

interface AppliedPatchUndoState {
	recId: string;
	modelKey: string;
	previousProfile: CrewModelProfileConfig | null;
	appliedUpdatedAt: string;
}

function stripProfileUpdatedAt(
	profile: CrewModelProfileConfig
): Partial<Omit<CrewModelProfileConfig, 'updatedAt'>> {
	const { updatedAt: _ignored, ...rest } = profile;
	return rest;
}

export interface CrewModelEfficacyViewProps {
	theme: Theme;
	colorBlindMode: boolean;
	/** Read-only mode when inspecting a remote Federation peer mirror. */
	readOnly?: boolean;
	/** Explicit explanation shown when write actions are disabled. */
	readOnlyReason?: string;
	/** Optional sub-view renderer hooks (populated by ME-03-02 and ME-04 components). */
	renderSubView?: (ctx: {
		subView: CrewModelEfficacySubView;
		report: CrewModelEfficacyReport;
		selectedBucketId: string;
		selectedCell: { modelKey: string; bucketId: string } | null;
		onSelectCell: (modelKey: string, bucketId: string) => void;
		onOpenTuning: (focusModelId?: string) => void;
	}) => ReactNode;
}

export function CrewModelEfficacyView({
	theme,
	colorBlindMode,
	readOnly: readOnlyProp,
	readOnlyReason: readOnlyReasonProp,
	renderSubView,
}: CrewModelEfficacyViewProps) {
	const storeReport = useCrewStore((s) => s.modelEfficacy);
	const storeFilterKey = useCrewStore((s) => s.modelEfficacyFilterKey);
	const loading = useCrewStore((s) => s.modelEfficacyLoading);
	const error = useCrewStore((s) => s.modelEfficacyError);
	const lens = useCrewStore((s) => s.modelEfficacyLens);
	const horizon = useCrewStore((s) => s.modelEfficacyHorizon);
	const groupVersions = useCrewStore((s) => s.modelEfficacyGroupVersions);
	const subView = useCrewStore((s) => s.modelEfficacySubView);
	const selectedBucketId = useCrewStore((s) => s.modelEfficacyBucketFilter);
	const storeDrawer = useCrewStore((s) => s.modelEfficacyDrawer);
	const modelProfileSaving = useCrewStore((s) => s.modelProfileSaving);
	const workspaceScope = useCrewStore((s) => s.workspaceScope);
	const storeWorkspaceHash = useCrewStore((s) => s.workspaceHash);
	const selectedPeerId = useCrewStore((s) => s.selectedPeerId);
	const federationPeers = useCrewStore((s) => s.federationPeers);
	const selectFederationPeer = useCrewStore((s) => s.selectFederationPeer);
	const isViewingHostedPeer = Boolean(selectedPeerId);
	const { hash: resolvedActiveWorkspaceHash, normalizedPath: activeWorkspacePath } =
		useCrewWorkspaceHash({ enabled: !isViewingHostedPeer, syncToStore: true });
	const workspaceHash = activeWorkspacePath ? resolvedActiveWorkspaceHash : storeWorkspaceHash;

	const setLens = useCrewStore((s) => s.setModelEfficacyLens);
	const setHorizon = useCrewStore((s) => s.setModelEfficacyHorizon);
	const setGroupVersions = useCrewStore((s) => s.setModelEfficacyGroupVersions);
	const setSubView = useCrewStore((s) => s.setModelEfficacySubView);
	const setSelectedBucketId = useCrewStore((s) => s.setModelEfficacyBucketFilter);
	const setDrawer = useCrewStore((s) => s.setModelEfficacyDrawer);
	const loadModelEfficacy = useCrewStore((s) => s.loadModelEfficacy);
	const updateModelProfile = useCrewStore((s) => s.updateModelProfile);
	const resetModelProfile = useCrewStore((s) => s.resetModelProfile);

	const [quickPickExpanded, setQuickPickExpanded] = useState(false);
	const [goal, setGoal] = useState<CrewModelEfficacyGoal>('quality');
	const [lastApplied, setLastApplied] = useState<AppliedPatchUndoState | null>(null);
	const [copiedTargetId, setCopiedTargetId] = useState<string | null>(null);
	const { copied: patchCopied, runCopy: runPatchCopy } = useCopiedFeedback();
	const copiedRecId = patchCopied ? copiedTargetId : null;

	// Clear stale report, evidence drawer, and undo state immediately when selected workspace/scope changes
	const workspaceIdentity = `${selectedPeerId ?? 'local'}::${workspaceScope}::${
		workspaceScope === 'all' ? '*' : (workspaceHash ?? '')
	}`;
	const scopeKey = `${selectedPeerId ?? 'local'}::${workspaceScope}::${workspaceHash ?? ''}`;
	const scopeGenRef = useRef(0);
	const lastScopeKeyRef = useRef(scopeKey);
	if (lastScopeKeyRef.current !== scopeKey) {
		lastScopeKeyRef.current = scopeKey;
		scopeGenRef.current += 1;
	}
	const [scopeTracker, setScopeTracker] = useState<{
		identity: string;
		staleReport: CrewModelEfficacyReport | null;
	}>(() => ({
		identity: workspaceIdentity,
		staleReport: null,
	}));
	const lastSeenReportRef = useRef<CrewModelEfficacyReport | null>(storeReport);

	const activeFilterKey = buildModelEfficacyFilterKey({
		horizon,
		lens,
		groupVersions,
		workspaceScope,
		workspaceHash,
	});
	const reportRecordedFilterKey = getModelEfficacyReportFilterKey(storeReport);
	const reportMatchesActiveFilters = Boolean(
		storeReport &&
		storeReport.horizon === horizon &&
		storeReport.lens === lens &&
		storeReport.groupVersions === groupVersions &&
		(reportRecordedFilterKey !== null
			? reportRecordedFilterKey === activeFilterKey
			: storeFilterKey === null || storeFilterKey === activeFilterKey)
	);
	const hasMismatchedReport = Boolean(storeReport && !reportMatchesActiveFilters);

	const workspaceChanged = scopeTracker.identity !== workspaceIdentity;
	const activeStaleReport = workspaceChanged ? lastSeenReportRef.current : scopeTracker.staleReport;
	// Never display local model telemetry under a hosted Federation peer context, and never
	// present a report fetched for a different filter signature under newly selected filters.
	const report =
		isViewingHostedPeer || !reportMatchesActiveFilters
			? null
			: storeReport && activeStaleReport && storeReport === activeStaleReport
				? null
				: storeReport;
	const drawer =
		isViewingHostedPeer || workspaceChanged || hasMismatchedReport ? null : storeDrawer;

	useEffect(() => {
		if (scopeTracker.identity !== workspaceIdentity) {
			const previousReport = lastSeenReportRef.current;
			setScopeTracker({
				identity: workspaceIdentity,
				staleReport: previousReport,
			});
			setLastApplied(null);
			setCopiedTargetId(null);
			setDrawer(null);
			if (previousReport && useCrewStore.getState().modelEfficacy === previousReport) {
				useCrewStore.setState({ modelEfficacy: null, modelEfficacyDrawer: null });
			}
			return;
		}
		if (storeReport && storeReport !== scopeTracker.staleReport) {
			lastSeenReportRef.current = storeReport;
			if (scopeTracker.staleReport !== null) {
				setScopeTracker({ identity: workspaceIdentity, staleReport: null });
			}
		} else if (!storeReport && scopeTracker.staleReport !== null) {
			lastSeenReportRef.current = null;
			setScopeTracker({ identity: workspaceIdentity, staleReport: null });
		}
	}, [workspaceIdentity, storeReport, scopeTracker, setDrawer]);

	// Resolve Federation read-only guard from prop or store fallback.
	const selectedPeer = useMemo(
		() => federationPeers.find((p) => p.peerId === selectedPeerId) ?? null,
		[federationPeers, selectedPeerId]
	);
	const isReadOnly = readOnlyProp ?? Boolean(selectedPeerId);
	const effectiveReadOnlyReason =
		readOnlyReasonProp ??
		(selectedPeer
			? `Hosted on ${selectedPeer.hostLabel} (read-only mirror). Manage model profiles directly on that host.`
			: isReadOnly
				? 'Read-only Federation mirror. Manage model profiles directly on the host machine.'
				: undefined);

	// Standalone Escape key support when rendered outside CrewModal's LayerStack capture handler.
	useEventListener(
		'keydown',
		(event: Event) => {
			const keyEvent = event as KeyboardEvent;
			if (keyEvent.key !== 'Escape' || keyEvent.defaultPrevented) return;
			if (drawer) {
				keyEvent.preventDefault();
				setDrawer(null);
			} else if (selectedBucketId !== 'all') {
				keyEvent.preventDefault();
				setSelectedBucketId('all');
			}
		},
		{ enabled: Boolean(drawer) || selectedBucketId !== 'all' }
	);

	// Theme & WCAG AA semantic color tokens (zero hardcoded hexes).
	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const warningColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const accentColor = getCrewSemanticColor('accent', theme, colorBlindMode);

	const successText = getCrewSemanticTextColor('success', theme, colorBlindMode);
	const warningText = getCrewSemanticTextColor('warning', theme, colorBlindMode);
	const errorText = getCrewSemanticTextColor('error', theme, colorBlindMode);
	const accentText = getCrewSemanticTextColor('accent', theme, colorBlindMode);

	const successTint = transparentize(successColor, theme.colors.bgMain, 0.14);
	const warningTint = transparentize(warningColor, theme.colors.bgMain, 0.14);
	const errorTint = transparentize(errorColor, theme.colors.bgMain, 0.14);
	const accentTint = transparentize(accentColor, theme.colors.bgMain, 0.15);

	const primaryBtnText = readableTextOn(theme.colors.bgMain, [accentColor], AA_CONTRAST);

	const uiState: 'loading' | 'error' | 'empty' | 'partial' | 'populated' = useMemo(() => {
		if (loading && !report) return 'loading';
		if (error && !report) return 'error';
		if (!report || report.totalRuns === 0) return 'empty';
		if (report.isSparseCoverage) return 'partial';
		return 'populated';
	}, [loading, error, report]);

	const bucketRunCounts = useMemo(() => {
		const counts = new Map<string, number>();
		if (!report) return counts;
		for (const track of report.workTracks) {
			counts.set(track.bucketId, track.totalRuns);
		}
		return counts;
	}, [report]);

	const uniqueModelIdCount = useMemo(() => {
		if (!report) return 0;
		const ids = new Set(report.byModel.map((m) => m.modelId));
		return ids.size || report.modelsTracked;
	}, [report]);

	const splitModelCount = report?.byModel.length ?? 0;

	const actionableTuningCount = useMemo(() => {
		if (!report) return 0;
		return report.recommendations.filter((r) => r.hasDiff).length;
	}, [report]);

	const quickPick = useMemo(() => {
		if (!report || report.totalRuns === 0) return null;
		return computeQuickPickRecommendation(report, selectedBucketId, goal);
	}, [report, selectedBucketId, goal]);

	const enclaveNotice = useMemo(() => {
		if (report?.enclaveNotice) return report.enclaveNotice;
		if (workspaceScope === 'all') return VERBATIM_ALL_WORKSPACES_ENCLAVE_NOTICE;
		return null;
	}, [report, workspaceScope]);

	const horizonChoice: CrewModelHorizonChoice =
		horizon === '1w' || horizon === '1m' || horizon === '1q' ? horizon : 'all';

	const handleHorizonChange = useCallback(
		(next: CrewModelHorizonChoice) => {
			setHorizon(next as CrewAnalyticsHorizon);
		},
		[setHorizon]
	);

	const handleOpenCell = useCallback(
		(modelKey: string, bucketId: string) => {
			setDrawer({ kind: 'cell', modelKey, bucketId });
		},
		[setDrawer]
	);

	const handleOpenTuning = useCallback(
		(focusModelId?: string) => {
			setDrawer({ kind: 'tuning', focusModelId });
		},
		[setDrawer]
	);

	const handleToggleTuning = useCallback(() => {
		if (drawer?.kind === 'tuning') {
			setDrawer(null);
		} else {
			setDrawer({ kind: 'tuning' });
		}
	}, [drawer, setDrawer]);

	const handleCopyPatch = useCallback(
		async (rec: CrewModelTuningRecommendation) => {
			const payload = JSON.stringify({ [rec.modelId]: rec.patch }, null, 2);
			const copied = await runPatchCopy(() => safeClipboardWrite(payload));
			if (copied) {
				setCopiedTargetId(rec.id);
				notifyToast({
					type: 'success',
					title: 'Profile Patch Copied',
					message: `Copied model-profiles.json patch for ${rec.modelId} to clipboard.`,
				});
			} else {
				notifyToast({
					type: 'warning',
					title: 'Clipboard Unavailable',
					message: `Could not write patch for ${rec.modelId} to clipboard.`,
				});
			}
		},
		[runPatchCopy]
	);

	const handleApplyPatch = useCallback(
		async (rec: CrewModelTuningRecommendation) => {
			if (isReadOnly || modelProfileSaving || !report) return;
			const startGen = scopeGenRef.current;
			const hasExplicitModelEntry = Boolean(report.userProfiles?.[rec.modelId]);
			const displayedRevision = hasExplicitModelEntry
				? (report.userProfiles?.[rec.modelId]?.updatedAt ?? null)
				: report.userProfiles?.default
					? null
					: (rec.currentProfile?.updatedAt ?? null);
			const receipt = await updateModelProfile({
				modelKey: rec.modelId,
				patch: rec.patch,
				expectedUpdatedAt: displayedRevision,
			});
			if (receipt.ok) {
				if (scopeGenRef.current === startGen) {
					setLastApplied({
						recId: rec.id,
						modelKey: rec.modelId,
						previousProfile: receipt.previousProfile,
						appliedUpdatedAt: receipt.profile?.updatedAt ?? receipt.updatedAt,
					});
				}
				notifyToast({
					type: 'success',
					title: 'Harness Profile Updated',
					message: `Applied tuning patch for ${rec.modelId} to model-profiles.json.`,
				});
			} else {
				if (receipt.error && /modified by another edit/i.test(receipt.error)) {
					void loadModelEfficacy();
				}
				notifyToast({
					type: 'error',
					title: 'Profile Update Failed',
					message: receipt.error ?? `Could not update profile for ${rec.modelId}.`,
				});
			}
		},
		[isReadOnly, loadModelEfficacy, modelProfileSaving, report, updateModelProfile]
	);

	const handleUndoLastPatch = useCallback(async () => {
		if (!lastApplied || isReadOnly) return;
		const { modelKey, previousProfile, appliedUpdatedAt } = lastApplied;

		// Reject Undo if the currently loaded report reflects a different saved profile revision
		const currentSavedUpdatedAt = report?.userProfiles?.[modelKey]?.updatedAt;
		if (
			currentSavedUpdatedAt &&
			appliedUpdatedAt &&
			currentSavedUpdatedAt !== appliedUpdatedAt &&
			currentSavedUpdatedAt !== (previousProfile?.updatedAt ?? null)
		) {
			setLastApplied(null);
			notifyToast({
				type: 'error',
				title: 'Undo Failed',
				message: `Profile for ${modelKey} was modified by another edit.`,
			});
			return;
		}

		const previousPatch = previousProfile !== null ? stripProfileUpdatedAt(previousProfile) : null;
		const hasPreviousFields = previousPatch !== null && Object.keys(previousPatch).length > 0;

		const receipt =
			previousProfile !== null && hasPreviousFields
				? await updateModelProfile({
						modelKey,
						patch: previousPatch,
						replace: true,
						expectedUpdatedAt: appliedUpdatedAt,
					})
				: await resetModelProfile({
						modelKey,
						expectedUpdatedAt: appliedUpdatedAt,
					});

		if (receipt.ok) {
			setLastApplied(null);
			notifyToast({
				type: 'success',
				title: 'Profile Restored',
				message: `Restored previous model-profiles.json entry for ${modelKey}.`,
			});
		} else {
			if (receipt.error && /modified by another edit/i.test(receipt.error)) {
				setLastApplied(null);
			}
			notifyToast({
				type: 'error',
				title: 'Undo Failed',
				message: receipt.error ?? `Could not restore previous profile for ${modelKey}.`,
			});
		}
	}, [lastApplied, isReadOnly, report, updateModelProfile, resetModelProfile]);

	const handleQuickUpdatePromptWeight = useCallback(
		async (modelKey: string, promptWeight: CrewModelPromptWeight) => {
			if (isReadOnly || modelProfileSaving || !report) return;
			const displayedRevision = report.userProfiles?.[modelKey]?.updatedAt ?? null;
			const patch: Partial<Omit<CrewModelProfileConfig, 'updatedAt'>> =
				promptWeight === 'strict'
					? { promptWeight: 'strict', preferSingleBelowSlices: 1, boardCeremony: 'full' }
					: { promptWeight };
			const receipt = await updateModelProfile({
				modelKey,
				patch,
				expectedUpdatedAt: displayedRevision,
			});
			if (receipt.ok) {
				notifyToast({
					type: 'success',
					title: 'Prompt Weight Updated',
					message: `Set ${modelKey} promptWeight to ${promptWeight}.`,
				});
			} else {
				if (receipt.error && /modified by another edit/i.test(receipt.error)) {
					void loadModelEfficacy();
				}
				notifyToast({
					type: 'error',
					title: 'Profile Update Failed',
					message: receipt.error ?? `Could not update promptWeight for ${modelKey}.`,
				});
			}
		},
		[isReadOnly, loadModelEfficacy, modelProfileSaving, report, updateModelProfile]
	);

	const selectedCellCoords =
		drawer?.kind === 'cell' ? { modelKey: drawer.modelKey, bucketId: drawer.bucketId } : null;

	const orderedRecommendations = useMemo(() => {
		const list = report?.recommendations ?? [];
		if (drawer?.kind !== 'tuning' || !drawer.focusModelId) return list;
		const focus = drawer.focusModelId;
		return [...list].sort((a, b) => {
			const aMatch = a.modelId === focus ? 0 : 1;
			const bMatch = b.modelId === focus ? 0 : 1;
			return aMatch - bMatch;
		});
	}, [report?.recommendations, drawer]);

	const drawerOpen = drawer !== null;

	// Model Efficacy telemetry and model-profiles.json tuning are strictly local-only.
	// Never display local metrics under a hosted Federation peer mirror.
	if (isViewingHostedPeer) {
		const hostLabel = selectedPeer?.hostLabel ?? selectedPeerId ?? 'hosted peer';
		return (
			<div
				className="h-full overflow-y-auto p-4 flex flex-col items-center justify-center"
				style={{
					backgroundColor: theme.colors.bgMain,
					color: theme.colors.textMain,
				}}
				data-testid="crew-model-efficacy-view"
				data-ui-state="hosted-unavailable"
			>
				<div
					className="max-w-lg w-full rounded-lg border p-6 text-center flex flex-col items-center gap-3"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
					}}
					data-testid="crew-models-hosted-unavailable"
				>
					<span
						className="min-w-0 max-w-full inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-2xs font-semibold"
						style={{
							backgroundColor: theme.colors.bgActivity,
							borderColor: theme.colors.border,
							color: theme.colors.textDim,
						}}
					>
						<Eye className="w-3 h-3" aria-hidden="true" />
						Read-Only Mirror ·{' '}
						<span className="truncate" title={hostLabel}>
							{hostLabel}
						</span>
					</span>
					<h3 className="text-sm font-bold" style={{ color: theme.colors.textMain }}>
						Model Efficacy is local-only
					</h3>
					<p className="text-xs leading-relaxed" style={{ color: theme.colors.textDim }}>
						{effectiveReadOnlyReason ??
							`Hosted on ${hostLabel} (read-only mirror). Model efficacy telemetry and harness profile tuning are only available on the local host and are not mirrored from remote peers.`}
					</p>
					<button
						type="button"
						onClick={() => void selectFederationPeer(null)}
						className="inline-flex items-center gap-1.5 rounded border px-3 py-1.5 text-xs font-semibold focus-visible:outline-2 focus-visible:outline-offset-2"
						style={{
							backgroundColor: accentColor,
							borderColor: accentColor,
							color: primaryBtnText,
						}}
						data-testid="crew-models-switch-local-btn"
					>
						Switch to Local Host
					</button>
				</div>
			</div>
		);
	}

	return (
		<div
			className="h-full overflow-y-auto p-3 flex flex-col gap-3"
			style={{
				backgroundColor: theme.colors.bgMain,
				color: theme.colors.textMain,
			}}
			data-testid="crew-model-efficacy-view"
			data-ui-state={uiState}
		>
			{/* Top Toolbar */}
			<div
				className="flex flex-wrap items-center justify-between gap-2"
				data-testid="crew-models-toolbar"
			>
				<div className="flex flex-wrap items-center gap-2 min-w-0">
					<SegmentedControl<CrewModelEfficacySubView>
						value={subView}
						onChange={setSubView}
						theme={theme}
						ariaLabel="Model efficacy views"
						testId="crew-models-subview"
						options={[
							{
								value: 'profiles',
								label: 'Strengths & Weaknesses',
								shortLabel: 'Strengths',
							},
							{
								value: 'worktypes',
								label: 'By Work Type',
								shortLabel: 'Work Types',
							},
							{
								value: 'matrix',
								label: 'Matrix',
							},
							{
								value: 'efficiency',
								label: 'Efficiency',
							},
							{
								value: 'ops',
								label: 'Orchestration & Pairings',
								shortLabel: 'Pairings',
							},
						]}
					/>

					<SegmentedControl<CrewModelEfficacyLens>
						value={lens}
						onChange={setLens}
						theme={theme}
						ariaLabel="Work grouping lens"
						testId="crew-models-lens"
						options={[
							{
								value: 'domain',
								label: 'Work Domain',
								title:
									'Group by human work discipline: Software Dev, UI/UX, Security, Marketing...',
							},
							{
								value: 'taskShape',
								label: 'Task Shape',
								title: 'Group by granular CrewFlashMob task_type shapes',
							},
						]}
					/>
				</div>

				<div className="flex flex-wrap items-center gap-2">
					<SegmentedControl<CrewModelHorizonChoice>
						value={horizonChoice}
						onChange={handleHorizonChange}
						theme={theme}
						ariaLabel="Model efficacy time horizon"
						testId="crew-models-horizon"
						options={[
							{ value: '1w', label: '1W' },
							{ value: '1m', label: '1M' },
							{ value: '1q', label: '1Q' },
							{ value: 'all', label: 'All' },
						]}
					/>

					<button
						type="button"
						onClick={() => setGroupVersions(!groupVersions)}
						aria-pressed={!groupVersions}
						className="inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-xs font-medium motion-safe:transition-colors tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2"
						style={{
							backgroundColor: theme.colors.bgActivity,
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
						title="Toggle grouping inconsistent version tags under one model row"
						data-testid="crew-models-versions-toggle"
					>
						<Layers
							className="w-3.5 h-3.5"
							style={{ color: theme.colors.textDim }}
							aria-hidden="true"
						/>
						{groupVersions
							? `Versions: Grouped (${uniqueModelIdCount})`
							: `Versions: Split (${splitModelCount})`}
					</button>

					{(report?.liveRunCount ?? 0) > 0 && (
						<span
							className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-2xs font-semibold tabular-nums"
							style={{
								backgroundColor: accentTint,
								borderColor: accentColor,
								color: accentText,
							}}
							title="Live interactive FlashMob / session telemetry included alongside benchmarks (in-progress runs excluded from pass-rate denominators until settled)"
							data-testid="crew-models-live-telemetry-pill"
						>
							<span>{report?.liveRunCount} live</span>
							{(report?.inProgressRunCount ?? 0) > 0 && (
								<span>· {report?.inProgressRunCount} active</span>
							)}
						</span>
					)}

					<button
						type="button"
						onClick={handleToggleTuning}
						disabled={hasMismatchedReport}
						aria-pressed={drawer?.kind === 'tuning'}
						className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold motion-safe:transition-colors tabular-nums disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2"
						style={{
							backgroundColor:
								actionableTuningCount > 0 || drawer?.kind === 'tuning'
									? accentTint
									: theme.colors.bgActivity,
							borderColor:
								actionableTuningCount > 0 || drawer?.kind === 'tuning'
									? accentColor
									: theme.colors.border,
							color:
								actionableTuningCount > 0 || drawer?.kind === 'tuning'
									? accentText
									: theme.colors.textMain,
						}}
						title="Open Harness Profile Diff Drawer (model-profiles.json)"
						data-testid="crew-models-tuning-btn"
					>
						<SlidersHorizontal className="w-3.5 h-3.5" aria-hidden="true" />
						<span>Tuning ({actionableTuningCount})</span>
					</button>
				</div>
			</div>

			{/* Verbatim Enclave Isolation Notice whenever workspaceScope === 'all' */}
			{enclaveNotice && (
				<div
					className="flex items-center gap-2 rounded border px-3 py-1.5 text-2xs"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
						color: theme.colors.textDim,
					}}
					data-testid="crew-models-enclave-notice"
				>
					<ShieldAlert
						className="w-3.5 h-3.5 shrink-0"
						style={{ color: accentColor }}
						aria-hidden="true"
					/>
					<span>{enclaveNotice}</span>
				</div>
			)}

			{/* Inline error banner if refresh failed while stale report is already displayed */}
			{error && report && (
				<div
					className="flex flex-wrap items-center justify-between gap-2 rounded border px-3 py-2 text-xs"
					style={{
						backgroundColor: errorTint,
						borderColor: errorColor,
						color: errorText,
					}}
					role="alert"
					data-testid="crew-models-inline-error"
				>
					<div className="flex items-center gap-2 min-w-0">
						<AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
						<span className="truncate">
							Could not refresh telemetry: {sanitizeBoardDisplayText(error)}
						</span>
					</div>
					<button
						type="button"
						onClick={() => void loadModelEfficacy()}
						className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-2xs font-semibold focus-visible:outline-2 focus-visible:outline-offset-2"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: errorColor,
							color: errorText,
						}}
					>
						<RefreshCw className="w-3 h-3" aria-hidden="true" />
						Retry
					</button>
				</div>
			)}

			{/* STATE 1: Loading */}
			{uiState === 'loading' && (
				<div
					className="flex flex-col gap-3 motion-safe:animate-pulse"
					role="status"
					aria-label="Loading model efficacy telemetry"
					data-testid="crew-models-state-loading"
				>
					<SkeletonBox theme={theme} style={{ width: '100%', height: 48 }} />
					<div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
						<SkeletonBox theme={theme} style={{ width: '100%', height: 300 }} />
						<SkeletonBox theme={theme} style={{ width: '100%', height: 300 }} />
					</div>
					<div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
						<SkeletonBox theme={theme} style={{ width: '100%', height: 132 }} />
						<SkeletonBox theme={theme} style={{ width: '100%', height: 132 }} />
						<SkeletonBox theme={theme} style={{ width: '100%', height: 132 }} />
						<SkeletonBox theme={theme} style={{ width: '100%', height: 132 }} />
					</div>
				</div>
			)}

			{/* STATE 2: Error */}
			{uiState === 'error' && (
				<div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-start">
					<div
						className={`${drawerOpen ? 'lg:col-span-8' : 'lg:col-span-12'} rounded-lg border p-6 text-center flex flex-col items-center gap-3`}
						style={{
							backgroundColor: theme.colors.bgSidebar,
							borderColor: theme.colors.border,
						}}
						role="alert"
						data-testid="crew-models-state-error"
					>
						<span
							className="inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-2xs font-semibold"
							style={{
								backgroundColor: errorTint,
								borderColor: errorColor,
								color: errorText,
							}}
						>
							<AlertTriangle className="w-3 h-3" aria-hidden="true" />
							Telemetry Read Error
						</span>
						<h3 className="text-sm font-bold" style={{ color: theme.colors.textMain }}>
							Could not load local Crew model telemetry
						</h3>
						<p className="text-xs max-w-lg" style={{ color: theme.colors.textDim }}>
							{sanitizeBoardDisplayText(error ?? '') ||
								'The local Crew telemetry store is locked or unreadable. Retry in a moment or inspect active model profiles.'}
						</p>
						<div className="flex flex-wrap items-center justify-center gap-2 pt-1">
							<button
								type="button"
								onClick={() => void loadModelEfficacy()}
								className="inline-flex items-center gap-1.5 rounded border px-3 py-1.5 text-xs font-semibold focus-visible:outline-2 focus-visible:outline-offset-2"
								style={{
									backgroundColor: accentColor,
									borderColor: accentColor,
									color: primaryBtnText,
								}}
								data-testid="crew-models-retry-btn"
							>
								<RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
								Retry
							</button>
							<button
								type="button"
								onClick={() => handleOpenTuning()}
								className="inline-flex items-center gap-1.5 rounded border px-3 py-1.5 text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
								data-testid="crew-models-error-inspect-profiles-btn"
							>
								<FileJson className="w-3.5 h-3.5" aria-hidden="true" />
								Inspect Active Profiles
							</button>
						</div>
					</div>

					{drawerOpen && (
						<ModelEfficacyDrawer
							drawer={drawer}
							report={report}
							theme={theme}
							colorBlindMode={colorBlindMode}
							orderedRecommendations={orderedRecommendations}
							isReadOnly={isReadOnly}
							readOnlyReason={effectiveReadOnlyReason}
							saving={modelProfileSaving}
							lastApplied={lastApplied}
							copiedRecId={copiedRecId}
							onClose={() => setDrawer(null)}
							onApplyPatch={handleApplyPatch}
							onCopyPatch={handleCopyPatch}
							onUndoPatch={handleUndoLastPatch}
							onQuickUpdatePromptWeight={handleQuickUpdatePromptWeight}
						/>
					)}
				</div>
			)}

			{/* STATE 3: Empty */}
			{uiState === 'empty' && (
				<div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-start">
					<div
						className={`${drawerOpen ? 'lg:col-span-8' : 'lg:col-span-12'} rounded-lg border p-6 text-center flex flex-col items-center gap-3`}
						style={{
							backgroundColor: theme.colors.bgSidebar,
							borderColor: theme.colors.border,
						}}
						data-testid="crew-models-state-empty"
					>
						<span
							className="inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-2xs font-semibold"
							style={{
								backgroundColor: accentTint,
								borderColor: accentColor,
								color: accentText,
							}}
						>
							<Sparkles className="w-3 h-3" aria-hidden="true" />
							No Model Runs Yet
						</span>
						<h3 className="text-sm font-bold" style={{ color: theme.colors.textMain }}>
							Run a Crew FlashMob wave or benchmark to record model efficacy
						</h3>
						<p className="text-xs max-w-lg" style={{ color: theme.colors.textDim }}>
							Once Crew runs finish in your local telemetry store, Maestro maps each model's
							strengths, weaknesses, speed, cost per verified pass, and best verifier pairings
							across work domains.
						</p>
						<div className="flex flex-wrap items-center justify-center gap-2 pt-1">
							<button
								type="button"
								onClick={() => handleOpenTuning()}
								className="inline-flex items-center gap-1.5 rounded border px-3 py-1.5 text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
								data-testid="crew-models-empty-inspect-profiles-btn"
							>
								<FileJson className="w-3.5 h-3.5" aria-hidden="true" />
								Inspect model-profiles.json
							</button>
							<button
								type="button"
								onClick={() => void loadModelEfficacy()}
								className="inline-flex items-center gap-1.5 rounded border px-3 py-1.5 text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
									color: theme.colors.textDim,
								}}
								data-testid="crew-models-empty-refresh-btn"
							>
								<RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
								Refresh
							</button>
						</div>
					</div>

					{drawerOpen && (
						<ModelEfficacyDrawer
							drawer={drawer}
							report={report}
							theme={theme}
							colorBlindMode={colorBlindMode}
							orderedRecommendations={orderedRecommendations}
							isReadOnly={isReadOnly}
							readOnlyReason={effectiveReadOnlyReason}
							saving={modelProfileSaving}
							lastApplied={lastApplied}
							copiedRecId={copiedRecId}
							onClose={() => setDrawer(null)}
							onApplyPatch={handleApplyPatch}
							onCopyPatch={handleCopyPatch}
							onUndoPatch={handleUndoLastPatch}
							onQuickUpdatePromptWeight={handleQuickUpdatePromptWeight}
						/>
					)}
				</div>
			)}

			{/* STATES 4 & 5: Partial (Sparse Coverage) & Populated */}
			{(uiState === 'partial' || uiState === 'populated') && report && (
				<>
					{/* STATE 4 Banner: Calm sparse-coverage guidance */}
					{uiState === 'partial' && (
						<div
							className="flex flex-wrap items-start justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
							style={{
								backgroundColor: warningTint,
								borderColor: warningColor,
								color: theme.colors.textMain,
							}}
							role="status"
							data-testid="crew-models-state-partial"
						>
							<div className="flex items-start gap-2 min-w-0">
								<AlertTriangle
									className="w-4 h-4 shrink-0 mt-0.5"
									style={{ color: warningText }}
									aria-hidden="true"
								/>
								<div>
									<span className="font-semibold" style={{ color: warningText }}>
										Sparse coverage ({formatCount(report.totalRuns)} runs):
									</span>{' '}
									{Math.round(report.untaggedSharePct)}% untagged/custom across{' '}
									{report.populatedBucketCount} populated{' '}
									{lens === 'domain' ? 'work domains' : 'task shapes'}. Early small-sample cells use
									dashed or dotted borders until n &gt;= 5.
								</div>
							</div>
						</div>
					)}

					{/* Collapsible Quick Pick Bar */}
					<section
						aria-label="Quick Model Picker"
						className="rounded-lg border p-2.5 flex flex-col gap-2.5"
						style={{
							backgroundColor: theme.colors.bgSidebar,
							borderColor: theme.colors.border,
						}}
						data-testid="crew-models-quickpick"
					>
						<div className="flex flex-wrap items-center justify-between gap-2">
							<div className="flex flex-wrap items-center gap-2 min-w-0">
								<button
									type="button"
									onClick={() => setQuickPickExpanded((v) => !v)}
									aria-expanded={quickPickExpanded}
									aria-label={
										quickPickExpanded ? 'Collapse Quick Pick details' : 'Expand Quick Pick details'
									}
									className="inline-flex items-center justify-center w-6 h-6 rounded border text-xs motion-safe:transition-colors focus-visible:outline-2 focus-visible:outline-offset-2"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
									data-testid="crew-models-quickpick-toggle"
								>
									{quickPickExpanded ? (
										<ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
									) : (
										<ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
									)}
								</button>

								<span className="text-xs font-bold" style={{ color: theme.colors.textMain }}>
									Quick Pick
								</span>

								{/* Work Domain / Task Shape filter chips */}
								<div
									className="flex flex-wrap items-center gap-1.5"
									role="group"
									aria-label="Filter by work type"
									data-testid="crew-models-bucket-chips"
								>
									<button
										type="button"
										onClick={() => setSelectedBucketId('all')}
										aria-pressed={selectedBucketId === 'all'}
										className="inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-2xs font-medium motion-safe:transition-colors tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2"
										style={{
											backgroundColor:
												selectedBucketId === 'all' ? accentTint : theme.colors.bgMain,
											borderColor: selectedBucketId === 'all' ? accentColor : theme.colors.border,
											color: selectedBucketId === 'all' ? accentText : theme.colors.textDim,
										}}
										data-testid="crew-models-bucket-chip-all"
									>
										<span>All Work</span>
										<span className="opacity-75">{report.totalRuns}</span>
									</button>

									{report.buckets.map((bucket) => {
										const count = bucketRunCounts.get(bucket.id) ?? 0;
										if (count === 0 && report.isSparseCoverage) return null;
										const isActive = selectedBucketId === bucket.id;
										return (
											<button
												key={bucket.id}
												type="button"
												onClick={() => setSelectedBucketId(bucket.id)}
												aria-pressed={isActive}
												className="inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-2xs font-medium motion-safe:transition-colors tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2"
												style={{
													backgroundColor: isActive ? accentTint : theme.colors.bgMain,
													borderColor: isActive ? accentColor : theme.colors.border,
													color: isActive ? accentText : theme.colors.textDim,
												}}
												data-testid={`crew-models-bucket-chip-${bucket.id}`}
											>
												<span>{sanitizeBoardDisplayText(bucket.short)}</span>
												<span className="opacity-75">{count}</span>
											</button>
										);
									})}
								</div>

								{/* Collapsed Top Pick pill */}
								{!quickPickExpanded && quickPick && (
									<button
										type="button"
										onClick={() => setQuickPickExpanded(true)}
										className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-2xs font-semibold tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2"
										style={{
											backgroundColor: successTint,
											borderColor: successColor,
											color: successText,
										}}
										data-testid="crew-models-quickpick-pill"
									>
										<CrewModelProviderGlyph
											provider={quickPick.winner.provider}
											theme={theme}
											colorBlindMode={colorBlindMode}
											size={10}
										/>
										<span>
											Top Pick: {sanitizeBoardDisplayText(quickPick.winner.key)} (
											{Math.round(quickPick.winnerCell.passRate)}% pass ·{' '}
											{formatModelSpeed(quickPick.winnerCell.medianMs)})
										</span>
									</button>
								)}
							</div>

							<SegmentedControl<CrewModelEfficacyGoal>
								value={goal}
								onChange={setGoal}
								theme={theme}
								ariaLabel="Quick Pick optimization goal"
								testId="crew-models-goal"
								options={[
									{ value: 'quality', label: 'Quality' },
									{ value: 'speed', label: 'Fastest' },
									{ value: 'value', label: 'Value' },
								]}
							/>
						</div>

						{/* Expanded Quick Pick Verdict Row */}
						{quickPickExpanded && (
							<div
								className="pt-2.5 border-t grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 items-center"
								style={{ borderColor: theme.colors.border }}
								data-testid="crew-models-quickpick-verdict"
							>
								{quickPick ? (
									<>
										<div className="flex flex-col gap-0.5 min-w-0">
											<span
												className="text-2xs font-semibold uppercase tracking-wide"
												style={{ color: theme.colors.textDim }}
											>
												Recommended Worker
											</span>
											<div className="flex flex-wrap items-center gap-1.5 text-xs font-bold">
												<CrewModelProviderGlyph
													provider={quickPick.winner.provider}
													theme={theme}
													colorBlindMode={colorBlindMode}
													size={13}
												/>
												<span className="truncate">
													{sanitizeBoardDisplayText(quickPick.winner.key)}
												</span>
												<span
													className="inline-flex items-center rounded-full border px-1.5 py-0.5 text-2xs font-semibold tabular-nums"
													style={{
														backgroundColor: successTint,
														borderColor: successColor,
														borderStyle: getConfidenceBorderStyle(
															quickPick.winnerCell.confidenceTier
														),
														color: successText,
													}}
												>
													{formatConfidenceLabel(quickPick.winnerCell.n)}
												</span>
											</div>
											<span
												className="text-2xs tabular-nums"
												style={{ color: theme.colors.textDim }}
											>
												{Math.round(quickPick.winnerCell.passRate)}% pass ·{' '}
												{formatModelSpeed(quickPick.winnerCell.medianMs)} ·{' '}
												{quickPick.winnerCell.costPerPass !== null
													? `${formatModelCost(quickPick.winnerCell.costPerPass)}/pass`
													: 'unpriced'}
											</span>
										</div>

										<div className="flex flex-col gap-0.5 min-w-0">
											<span
												className="text-2xs font-semibold uppercase tracking-wide"
												style={{ color: theme.colors.textDim }}
											>
												Cross-Family Verifier
											</span>
											<span className="text-xs font-semibold truncate">
												{sanitizeBoardDisplayText(quickPick.verifierLabel)}
											</span>
											<span
												className="text-2xs truncate tabular-nums"
												style={{ color: theme.colors.textDim }}
											>
												{quickPick.runnerUp
													? `Runner-up: ${sanitizeBoardDisplayText(quickPick.runnerUp.model.key)} (${Math.round(quickPick.runnerUp.cell.passRate)}%)`
													: 'Top verified model'}
											</span>
										</div>

										<div className="flex flex-col gap-0.5 min-w-0">
											<span
												className="text-2xs font-semibold uppercase tracking-wide"
												style={{ color: theme.colors.textDim }}
											>
												Suggested Topology
											</span>
											<span className="text-xs font-semibold font-mono truncate">
												{quickPick.topology}
											</span>
											<span className="text-2xs" style={{ color: theme.colors.textDim }}>
												{quickPick.inheritedDefault
													? `Inherited from default profile (${formatPromptWeightLabel(quickPick.promptWeight)})`
													: quickPick.promptWeight
														? `Matched to active profile (${formatPromptWeightLabel(quickPick.promptWeight)})`
														: 'Matched to active profile'}
											</span>
										</div>

										<div className="flex flex-wrap items-center justify-start lg:justify-end gap-1.5">
											<button
												type="button"
												onClick={() =>
													handleOpenCell(
														quickPick.winner.key,
														selectedBucketId === 'all' ? 'ALL' : selectedBucketId
													)
												}
												className="inline-flex items-center gap-1 rounded border px-2.5 py-1 text-xs font-semibold focus-visible:outline-2 focus-visible:outline-offset-2"
												style={{
													backgroundColor: accentColor,
													borderColor: accentColor,
													color: primaryBtnText,
												}}
												data-testid="crew-models-quickpick-inspect-btn"
											>
												Inspect Runs
											</button>
											<button
												type="button"
												onClick={() => handleOpenTuning(quickPick.winner.modelId)}
												className="inline-flex items-center gap-1 rounded border px-2.5 py-1 text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2"
												style={{
													backgroundColor: theme.colors.bgActivity,
													borderColor: theme.colors.border,
													color: theme.colors.textMain,
												}}
												data-testid="crew-models-quickpick-diff-btn"
											>
												Diff Profile
											</button>
										</div>
									</>
								) : (
									<div
										className="sm:col-span-2 lg:col-span-4 text-xs"
										style={{ color: theme.colors.textDim }}
									>
										No verified passing runs recorded for this work filter yet.
									</div>
								)}
							</div>
						)}
					</section>

					{/* Main Interactive Canvas + Right-Side Slide-Over Drawer */}
					<div
						className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-start"
						data-testid={
							uiState === 'populated' ? 'crew-models-state-populated' : 'crew-models-partial-canvas'
						}
					>
						<div className={`${drawerOpen ? 'lg:col-span-8' : 'lg:col-span-12'} min-w-0`}>
							{renderSubView ? (
								renderSubView({
									subView,
									report,
									selectedBucketId,
									selectedCell: selectedCellCoords,
									onSelectCell: handleOpenCell,
									onOpenTuning: handleOpenTuning,
								})
							) : subView === 'profiles' ? (
								<CrewModelCapabilityRadar
									report={report}
									theme={theme}
									colorBlindMode={colorBlindMode}
									selectedBucketId={selectedBucketId}
									selectedCell={selectedCellCoords}
									onSelectCell={handleOpenCell}
								/>
							) : subView === 'worktypes' ? (
								<CrewModelWorkTypeTracks
									report={report}
									theme={theme}
									colorBlindMode={colorBlindMode}
									selectedBucketId={selectedBucketId}
									selectedCell={selectedCellCoords}
									onSelectCell={handleOpenCell}
								/>
							) : subView === 'matrix' ? (
								<CrewModelEfficacyMatrix
									report={report}
									theme={theme}
									colorBlindMode={colorBlindMode}
									selectedBucketId={selectedBucketId}
									selectedCell={selectedCellCoords}
									onSelectCell={handleOpenCell}
								/>
							) : subView === 'efficiency' ? (
								<CrewModelParetoScatter
									report={report}
									theme={theme}
									colorBlindMode={colorBlindMode}
									selectedBucketId={selectedBucketId}
									selectedCell={selectedCellCoords}
									onSelectCell={handleOpenCell}
								/>
							) : (
								<CrewModelOrchestrationView
									report={report}
									theme={theme}
									colorBlindMode={colorBlindMode}
									onSelectCell={handleOpenCell}
									onOpenTuning={handleOpenTuning}
								/>
							)}
						</div>

						{drawerOpen && (
							<ModelEfficacyDrawer
								drawer={drawer}
								report={report}
								theme={theme}
								colorBlindMode={colorBlindMode}
								orderedRecommendations={orderedRecommendations}
								isReadOnly={isReadOnly}
								readOnlyReason={effectiveReadOnlyReason}
								saving={modelProfileSaving}
								lastApplied={lastApplied}
								copiedRecId={copiedRecId}
								onClose={() => setDrawer(null)}
								onApplyPatch={handleApplyPatch}
								onCopyPatch={handleCopyPatch}
								onUndoPatch={handleUndoLastPatch}
								onQuickUpdatePromptWeight={handleQuickUpdatePromptWeight}
							/>
						)}
					</div>

					{/* Footer Legend */}
					<footer
						className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t text-2xs"
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textDim,
						}}
						data-testid="crew-models-footer-legend"
					>
						<div className="flex flex-wrap items-center gap-3">
							<span className="inline-flex items-center gap-1">
								<span
									className="inline-block w-3 h-2.5 rounded-sm border"
									style={{ borderColor: theme.colors.textDim, borderStyle: 'dashed' }}
									aria-hidden="true"
								/>
								Early (n=1..2)
							</span>
							<span className="inline-flex items-center gap-1">
								<span
									className="inline-block w-3 h-2.5 rounded-sm border"
									style={{ borderColor: theme.colors.textDim, borderStyle: 'dotted' }}
									aria-hidden="true"
								/>
								Developing (n=3..4)
							</span>
							<span className="inline-flex items-center gap-1">
								<span
									className="inline-block w-3 h-2.5 rounded-sm border"
									style={{ borderColor: theme.colors.textDim, borderStyle: 'solid' }}
									aria-hidden="true"
								/>
								Ranked (n&gt;=5)
							</span>
						</div>

						<div className="flex flex-wrap items-center gap-3">
							{(['anthropic', 'openai', 'google', 'xai', 'local'] as const).map((prov) => {
								const v = getCrewProviderVisual(prov, theme, colorBlindMode);
								return (
									<span key={prov} className="inline-flex items-center gap-1">
										<CrewModelProviderGlyph
											provider={prov}
											theme={theme}
											colorBlindMode={colorBlindMode}
											size={10}
										/>
										<span>{v.label}</span>
									</span>
								);
							})}
						</div>
					</footer>
				</>
			)}
		</div>
	);
}

// ---------------------------------------------------------------------------
// Slide-Over Right Drawer (Cell Evidence & Harness Profile Diff)
// ---------------------------------------------------------------------------

interface ModelEfficacyDrawerProps {
	drawer: CrewModelEfficacyDrawerState;
	report: CrewModelEfficacyReport | null;
	theme: Theme;
	colorBlindMode: boolean;
	orderedRecommendations: CrewModelTuningRecommendation[];
	isReadOnly: boolean;
	readOnlyReason?: string;
	saving: boolean;
	lastApplied: AppliedPatchUndoState | null;
	copiedRecId: string | null;
	onClose: () => void;
	onApplyPatch: (rec: CrewModelTuningRecommendation) => Promise<void>;
	onCopyPatch: (rec: CrewModelTuningRecommendation) => Promise<void>;
	onUndoPatch: () => Promise<void>;
	onQuickUpdatePromptWeight: (
		modelKey: string,
		promptWeight: CrewModelPromptWeight
	) => Promise<void>;
}

function ModelEfficacyDrawer({
	drawer,
	report,
	theme,
	colorBlindMode,
	orderedRecommendations,
	isReadOnly,
	readOnlyReason,
	saving,
	lastApplied,
	copiedRecId,
	onClose,
	onApplyPatch,
	onCopyPatch,
	onUndoPatch,
	onQuickUpdatePromptWeight,
}: ModelEfficacyDrawerProps) {
	if (drawer.kind === 'tuning') {
		return (
			<HarnessProfileDiffDrawer
				report={report}
				theme={theme}
				colorBlindMode={colorBlindMode}
				recommendations={orderedRecommendations}
				focusModelId={drawer.focusModelId}
				isReadOnly={isReadOnly}
				readOnlyReason={readOnlyReason}
				saving={saving}
				lastApplied={lastApplied}
				copiedRecId={copiedRecId}
				onClose={onClose}
				onApplyPatch={onApplyPatch}
				onCopyPatch={onCopyPatch}
				onUndoPatch={onUndoPatch}
				onQuickUpdatePromptWeight={onQuickUpdatePromptWeight}
			/>
		);
	}

	return (
		<CellEvidenceDrawer
			modelKey={drawer.modelKey}
			bucketId={drawer.bucketId}
			report={report}
			theme={theme}
			colorBlindMode={colorBlindMode}
			onClose={onClose}
		/>
	);
}

function CellEvidenceDrawer({
	modelKey,
	bucketId,
	report,
	theme,
	colorBlindMode,
	onClose,
}: {
	modelKey: string;
	bucketId: string;
	report: CrewModelEfficacyReport | null;
	theme: Theme;
	colorBlindMode: boolean;
	onClose: () => void;
}) {
	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const warningColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const infoColor = getCrewSemanticColor('accent', theme, colorBlindMode);

	const successText = getCrewSemanticTextColor('success', theme, colorBlindMode);
	const warningText = getCrewSemanticTextColor('warning', theme, colorBlindMode);
	const errorText = getCrewSemanticTextColor('error', theme, colorBlindMode);
	const infoText = getCrewSemanticTextColor('accent', theme, colorBlindMode);

	const successTint = transparentize(successColor, theme.colors.bgMain, 0.14);
	const warningTint = transparentize(warningColor, theme.colors.bgMain, 0.14);
	const errorTint = transparentize(errorColor, theme.colors.bgMain, 0.14);
	const infoTint = transparentize(infoColor, theme.colors.bgMain, 0.14);

	const modelSummary = report?.byModel.find((m) => m.key === modelKey) ?? null;
	const resolvedProfile = resolveEffectiveModelProfile(
		report?.userProfiles,
		modelSummary?.modelId ?? modelKey,
		modelSummary?.modelFamily
	);
	const effectivePromptWeight = resolvedProfile.effectiveProfile.promptWeight;
	const effectiveSingleLimit =
		resolvedProfile.effectiveProfile.preferSingleBelowSlices ??
		(effectivePromptWeight === 'strict' ? 1 : undefined);
	const cohortFallback =
		bucketId !== 'ALL' ? resolveTopologyCohortCell(report, modelKey, bucketId) : null;
	const cell: CrewModelWorkCell | null =
		bucketId === 'ALL'
			? (modelSummary?.overall ?? null)
			: (report?.cells[`${modelKey}||${bucketId}`] ?? cohortFallback?.cell ?? null);
	const bucketMeta = report?.buckets.find((b) => b.id === bucketId) ?? null;
	const bucketLabel =
		bucketId === 'ALL'
			? 'All Work Types'
			: (bucketMeta?.label ?? cohortFallback?.label ?? bucketId);

	const activeCount = cell?.inProgressCount ?? 0;
	const isInProgressOnly = cell !== null && cell.n === 0 && activeCount > 0;
	const firstPassPct = cell && cell.n > 0 ? Math.round((cell.firstPasses / cell.n) * 100) : 0;
	const retriedPct = cell && cell.n > 0 ? Math.round((cell.passedWithRetries / cell.n) * 100) : 0;
	const failedPct = cell && cell.n > 0 ? Math.max(0, 100 - firstPassPct - retriedPct) : 0;

	return (
		<aside
			role="complementary"
			aria-label="Cell Evidence Drawer"
			className="lg:col-span-4 rounded-lg border p-3 flex flex-col gap-3 max-h-[75vh] overflow-y-auto"
			style={{
				backgroundColor: theme.colors.bgSidebar,
				borderColor: theme.colors.border,
			}}
			data-testid="crew-models-evidence-drawer"
		>
			{/* Header */}
			<div className="flex items-start justify-between gap-2">
				<div className="min-w-0">
					<div className="flex items-center gap-1.5 text-xs font-bold">
						{modelSummary && (
							<CrewModelProviderGlyph
								provider={modelSummary.provider}
								theme={theme}
								colorBlindMode={colorBlindMode}
								size={13}
							/>
						)}
						<span className="truncate">{sanitizeBoardDisplayText(modelKey)}</span>
					</div>
					<div className="text-2xs mt-0.5" style={{ color: theme.colors.textDim }}>
						{sanitizeBoardDisplayText(bucketLabel)}
						{cell
							? isInProgressOnly
								? ` · In progress (${activeCount} active)`
								: ` · ${formatConfidenceLabel(cell.n)}${activeCount > 0 ? ` · ${activeCount} active` : ''}`
							: ''}
					</div>
					{(resolvedProfile.hasDirectOverride || resolvedProfile.hasInheritedDefault) && (
						<div
							className="flex flex-wrap items-center gap-1 mt-1"
							data-testid="crew-models-evidence-profile-badge"
						>
							{effectivePromptWeight && (
								<span
									className="inline-flex items-center rounded-full border px-1.5 py-0.5 text-2xs font-semibold"
									style={{
										backgroundColor: effectivePromptWeight === 'strict' ? warningTint : infoTint,
										borderColor: effectivePromptWeight === 'strict' ? warningColor : infoColor,
										color: effectivePromptWeight === 'strict' ? warningText : infoText,
									}}
									title={getPromptWeightDescription(effectivePromptWeight) ?? undefined}
								>
									Prompt: {formatPromptWeightLabel(effectivePromptWeight)}
								</span>
							)}
							{effectiveSingleLimit !== undefined && (
								<span
									className="inline-flex items-center rounded-full border px-1.5 py-0.5 text-2xs font-mono"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
										color: theme.colors.textDim,
									}}
								>
									single-slice &lt;= {effectiveSingleLimit}
								</span>
							)}
							{resolvedProfile.hasInheritedDefault && (
								<span
									className="inline-flex items-center rounded-full border px-1.5 py-0.5 text-2xs font-medium"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
										color: theme.colors.textDim,
									}}
								>
									Inherited from default
								</span>
							)}
						</div>
					)}
				</div>

				<button
					type="button"
					onClick={onClose}
					aria-label="Close evidence drawer"
					className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-2xs font-medium shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2"
					style={{
						backgroundColor: theme.colors.bgActivity,
						borderColor: theme.colors.border,
						color: theme.colors.textDim,
					}}
					data-testid="crew-models-drawer-close"
				>
					<X className="w-3 h-3" aria-hidden="true" />
					<span>Esc</span>
				</button>
			</div>

			{!cell ? (
				<div className="text-xs py-4 text-center" style={{ color: theme.colors.textDim }}>
					No runs recorded for this cell.
				</div>
			) : (
				<>
					{/* 3-Way Stacked Outcome Bar */}
					{isInProgressOnly ? (
						<div className="flex flex-col gap-1.5" data-testid="crew-models-outcome-bar">
							<div className="flex flex-wrap items-center justify-between gap-1 text-2xs tabular-nums">
								<span style={{ color: infoText }}>In progress ({activeCount} active)</span>
								<span style={{ color: theme.colors.textDim }}>Pending verification</span>
							</div>
							<div
								className="h-2.5 w-full rounded-full overflow-hidden flex border border-dashed"
								style={{
									backgroundColor: infoTint,
									borderColor: infoColor,
								}}
								aria-label={`Outcomes: ${activeCount} active in-progress runs, pending verification`}
							/>
						</div>
					) : (
						<div className="flex flex-col gap-1.5" data-testid="crew-models-outcome-bar">
							<div className="flex flex-wrap items-center justify-between gap-1 text-2xs tabular-nums">
								<span style={{ color: successText }}>1st-Pass: {cell.firstPasses}</span>
								<span style={{ color: warningText }}>Retried Pass: {cell.passedWithRetries}</span>
								<span style={{ color: errorText }}>Fail / TO: {cell.failedOrTimeout}</span>
							</div>
							<div
								className="h-2.5 w-full rounded-full overflow-hidden flex border"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: theme.colors.border,
								}}
								aria-label={`Outcomes: ${cell.firstPasses} first pass, ${cell.passedWithRetries} retried pass, ${cell.failedOrTimeout} failed or timed out`}
							>
								{firstPassPct > 0 && (
									<div
										style={{ width: `${firstPassPct}%`, backgroundColor: successColor }}
										data-testid="crew-models-outcome-firstpass"
									/>
								)}
								{retriedPct > 0 && (
									<div
										style={{ width: `${retriedPct}%`, backgroundColor: warningColor }}
										data-testid="crew-models-outcome-retried"
									/>
								)}
								{failedPct > 0 && (
									<div
										style={{ width: `${failedPct}%`, backgroundColor: errorColor }}
										data-testid="crew-models-outcome-failed"
									/>
								)}
							</div>
						</div>
					)}

					{/* KPI Grid */}
					<div className="grid grid-cols-2 gap-2 tabular-nums">
						<div
							className="rounded border p-2"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
							}}
						>
							<div
								className="text-2xs uppercase tracking-wide"
								style={{ color: theme.colors.textDim }}
							>
								Verified Pass (95% CI)
							</div>
							{isInProgressOnly ? (
								<div className="mt-0.5">
									<div className="text-sm font-bold" style={{ color: infoText }}>
										In progress ({activeCount} active)
									</div>
									<div className="text-2xs" style={{ color: theme.colors.textDim }}>
										Pending verification
									</div>
								</div>
							) : (
								<div className="text-sm font-bold mt-0.5">
									{Math.round(cell.passRate)}%{' '}
									<span className="text-2xs font-normal" style={{ color: theme.colors.textDim }}>
										[{cell.wilson95Ci[0]}..{cell.wilson95Ci[1]}%]
									</span>
								</div>
							)}
						</div>

						<div
							className="rounded border p-2"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
							}}
						>
							<div
								className="text-2xs uppercase tracking-wide"
								style={{ color: theme.colors.textDim }}
							>
								Efficacy Index
							</div>
							{isInProgressOnly ? (
								<div className="text-sm font-bold mt-0.5" style={{ color: infoText }}>
									Pending verification
								</div>
							) : (
								<div className="text-sm font-bold mt-0.5">
									{cell.composite}{' '}
									<span className="text-2xs font-normal" style={{ color: theme.colors.textDim }}>
										/ 100
									</span>
								</div>
							)}
						</div>

						<div
							className="rounded border p-2"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
							}}
							data-testid="crew-models-retry-tax"
						>
							<div
								className="text-2xs uppercase tracking-wide"
								style={{ color: theme.colors.textDim }}
							>
								Retry Tax
							</div>
							<div className="text-sm font-bold mt-0.5">
								{isInProgressOnly
									? 'Pending'
									: cell.retryTaxMs !== null
										? `${cell.retryTaxMs >= 0 ? '+' : '-'}${formatDurationHuman(Math.abs(cell.retryTaxMs))}`
										: 'No retry tax'}
							</div>
							<div className="text-2xs" style={{ color: theme.colors.textDim }}>
								{isInProgressOnly
									? 'Pending verification'
									: `${cell.avgRetries.toFixed(2)} avg retries/run`}
							</div>
						</div>

						<div
							className="rounded border p-2"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
							}}
							data-testid="crew-models-cost-per-pass"
						>
							<div
								className="text-2xs uppercase tracking-wide"
								style={{ color: theme.colors.textDim }}
							>
								Cost / Verified Pass
							</div>
							<div className="text-sm font-bold mt-0.5">
								{isInProgressOnly ? 'Pending' : formatModelCost(cell.costPerPass)}
							</div>
							<div className="text-2xs" style={{ color: theme.colors.textDim }}>
								{cell.n === 0
									? cell.pricedCount > 0
										? `${cell.pricedCount} active priced`
										: 'N/A'
									: `${cell.pricedCount}/${cell.n} priced`}
							</div>
						</div>

						<div
							className="col-span-2 rounded border p-2 flex items-center justify-between gap-2"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
							}}
						>
							<div>
								<div
									className="text-2xs uppercase tracking-wide"
									style={{ color: theme.colors.textDim }}
								>
									Median Speed &amp; VVU
								</div>
								<div className="text-sm font-bold mt-0.5">
									{isInProgressOnly
										? `${formatModelSpeed(cell.medianMs)} · Pending verification`
										: `${formatModelSpeed(cell.medianMs)} · ${cell.totalVvu.toFixed(1)} VV`}
								</div>
							</div>
							<div className="text-right text-2xs" style={{ color: theme.colors.textDim }}>
								{isInProgressOnly ? (
									<div>In progress ({activeCount} active)</div>
								) : (
									<>
										<div>Avg {cell.avgVvu.toFixed(1)} VV/run</div>
										<div>Avg score {Math.round(cell.avgScore)}%</div>
									</>
								)}
							</div>
						</div>
					</div>

					{/* Run Receipts */}
					<div className="flex flex-col gap-2" data-testid="crew-models-receipts-list">
						<div className="text-2xs font-bold uppercase tracking-wide">
							Run Receipts ({cell.runs.length})
						</div>
						{cell.runs.slice(0, 15).map((run: CrewModelRunRecord) => {
							const isInProgress = run.outcome === 'in_progress';
							const isFirstPass = run.firstPass && run.outcome === 'passed' && !run.timedOut;
							const isPass = run.outcome === 'passed' && !run.timedOut;
							const badgeLabel = isInProgress
								? 'IN PROGRESS'
								: isFirstPass
									? '1st-Pass'
									: isPass
										? 'Retried Pass'
										: run.timedOut || run.outcome === 'timeout'
											? 'TIMEOUT'
											: run.outcome === 'error'
												? 'Error'
												: 'Failed';
							const badgeTint = isInProgress
								? infoTint
								: isFirstPass
									? successTint
									: isPass
										? warningTint
										: errorTint;
							const badgeBorder = isInProgress
								? infoColor
								: isFirstPass
									? successColor
									: isPass
										? warningColor
										: errorColor;
							const badgeText = isInProgress
								? infoText
								: isFirstPass
									? successText
									: isPass
										? warningText
										: errorText;
							const sourceLabel =
								run.runSource === 'live_flashmob'
									? 'Live FlashMob'
									: run.runSource === 'live_session'
										? 'Live Session'
										: run.runSource === 'manual'
											? 'Manual'
											: 'Benchmark';
							const safeNotes = run.notes ? sanitizeBoardDisplayText(run.notes) : '';

							return (
								<div
									key={run.runId}
									className="rounded border p-2 flex flex-col gap-1 text-2xs tabular-nums"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
									}}
								>
									<div className="flex flex-wrap items-center justify-between gap-1.5">
										<div className="flex flex-wrap items-center gap-1">
											<span
												className="inline-flex items-center rounded-full border px-1.5 py-0.5 font-semibold"
												style={{
													backgroundColor: badgeTint,
													borderColor: badgeBorder,
													color: badgeText,
												}}
											>
												{badgeLabel}
											</span>
											<span
												className="inline-flex items-center rounded-full border px-1.5 py-0.5 font-medium"
												style={{
													backgroundColor: theme.colors.bgActivity,
													borderColor: theme.colors.border,
													color: theme.colors.textDim,
												}}
											>
												{sourceLabel}
											</span>
										</div>
										<span
											className="inline-flex items-center gap-1 font-mono truncate"
											style={{ color: theme.colors.textMain }}
											title={getPromptWeightDescription(run.promptWeight) ?? undefined}
										>
											<span>
												{sanitizeBoardDisplayText(run.topology)} /{' '}
												{sanitizeBoardDisplayText(run.promptWeight)}
											</span>
											{run.promptWeight === 'strict' && (
												<span
													className="inline-flex items-center rounded-full border px-1 py-0 text-2xs font-sans font-semibold"
													style={{
														backgroundColor: warningTint,
														borderColor: warningColor,
														color: warningText,
													}}
												>
													Strict
												</span>
											)}
										</span>
										<span style={{ color: theme.colors.textDim }}>
											{String(run.recordedAt).slice(0, 10)}
										</span>
									</div>

									<div
										className="flex flex-wrap items-center gap-2.5"
										style={{ color: theme.colors.textDim }}
									>
										{isInProgress ? (
											<span style={{ color: infoText }}>In progress</span>
										) : (
											<span>
												Score:{' '}
												<strong style={{ color: theme.colors.textMain }}>
													{Math.round(run.score)}%
												</strong>
											</span>
										)}
										{run.checksTotal > 0 && (
											<span>
												Checks: {run.checksPassed}/{run.checksTotal}
											</span>
										)}
										<span>{formatModelSpeed(run.wallClockMs)}</span>
										<span>
											{run.pricingKnown && run.costUsd > 0
												? formatCost(run.costUsd)
												: '$0 unpriced'}
										</span>
									</div>

									{safeNotes && (
										<div
											className="rounded border px-2 py-1 font-mono break-words"
											style={{
												backgroundColor: theme.colors.bgSidebar,
												borderColor: theme.colors.border,
												color: theme.colors.textDim,
											}}
										>
											{safeNotes}
										</div>
									)}
								</div>
							);
						})}
					</div>
				</>
			)}
		</aside>
	);
}

function HarnessProfileDiffDrawer({
	report,
	theme,
	colorBlindMode,
	recommendations,
	focusModelId,
	isReadOnly,
	readOnlyReason,
	saving,
	lastApplied,
	copiedRecId,
	onClose,
	onApplyPatch,
	onCopyPatch,
	onUndoPatch,
	onQuickUpdatePromptWeight,
}: {
	report: CrewModelEfficacyReport | null;
	theme: Theme;
	colorBlindMode: boolean;
	recommendations: CrewModelTuningRecommendation[];
	focusModelId?: string;
	isReadOnly: boolean;
	readOnlyReason?: string;
	saving: boolean;
	lastApplied: AppliedPatchUndoState | null;
	copiedRecId: string | null;
	onClose: () => void;
	onApplyPatch: (rec: CrewModelTuningRecommendation) => Promise<void>;
	onCopyPatch: (rec: CrewModelTuningRecommendation) => Promise<void>;
	onUndoPatch: () => Promise<void>;
	onQuickUpdatePromptWeight: (
		modelKey: string,
		promptWeight: CrewModelPromptWeight
	) => Promise<void>;
}) {
	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const warningColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const accentColor = getCrewSemanticColor('accent', theme, colorBlindMode);

	const successText = getCrewSemanticTextColor('success', theme, colorBlindMode);
	const warningText = getCrewSemanticTextColor('warning', theme, colorBlindMode);
	const errorText = getCrewSemanticTextColor('error', theme, colorBlindMode);
	const accentText = getCrewSemanticTextColor('accent', theme, colorBlindMode);

	const successTint = transparentize(successColor, theme.colors.bgMain, 0.14);
	const warningTint = transparentize(warningColor, theme.colors.bgMain, 0.14);
	const errorTint = transparentize(errorColor, theme.colors.bgMain, 0.14);
	const accentTint = transparentize(accentColor, theme.colors.bgMain, 0.15);
	const primaryBtnText = readableTextOn(theme.colors.bgMain, [accentColor], AA_CONTRAST);

	const userProfiles = useMemo(() => report?.userProfiles ?? {}, [report?.userProfiles]);
	const defaultProfile = userProfiles.default ?? null;
	const profileKeys = useMemo(() => Object.keys(userProfiles).sort(), [userProfiles]);
	const modelOverrideKeys = useMemo(
		() => profileKeys.filter((k) => k !== 'default'),
		[profileKeys]
	);

	const editableTargets = useMemo(() => {
		const seen = new Set<string>();
		const ordered: string[] = ['default'];
		seen.add('default');
		if (focusModelId && !seen.has(focusModelId)) {
			ordered.push(focusModelId);
			seen.add(focusModelId);
		}
		for (const m of report?.byModel ?? []) {
			if (m.modelId && !seen.has(m.modelId)) {
				ordered.push(m.modelId);
				seen.add(m.modelId);
			}
		}
		for (const key of modelOverrideKeys) {
			if (!seen.has(key)) {
				ordered.push(key);
				seen.add(key);
			}
		}
		return ordered;
	}, [focusModelId, modelOverrideKeys, report?.byModel]);

	const [selectedTarget, setSelectedTarget] = useState<string>(
		() => focusModelId || editableTargets[0] || 'default'
	);
	useEffect(() => {
		if (focusModelId && editableTargets.includes(focusModelId)) {
			setSelectedTarget(focusModelId);
		} else if (!editableTargets.includes(selectedTarget)) {
			setSelectedTarget(editableTargets[0] ?? 'default');
		}
	}, [editableTargets, focusModelId, selectedTarget]);

	const selectedResolved = useMemo(
		() => resolveEffectiveModelProfile(userProfiles, selectedTarget),
		[selectedTarget, userProfiles]
	);
	const [selectedWeight, setSelectedWeight] = useState<CrewModelPromptWeight>(
		() => selectedResolved.effectiveProfile.promptWeight ?? 'auto'
	);
	useEffect(() => {
		setSelectedWeight(selectedResolved.effectiveProfile.promptWeight ?? 'auto');
	}, [selectedTarget, selectedResolved.effectiveProfile.promptWeight]);

	return (
		<aside
			role="complementary"
			aria-label="Harness Profile Diff Drawer"
			className="lg:col-span-4 rounded-lg border p-3 flex flex-col gap-3 max-h-[75vh] overflow-y-auto"
			style={{
				backgroundColor: theme.colors.bgSidebar,
				borderColor: theme.colors.border,
			}}
			data-testid="crew-models-tuning-drawer"
		>
			{/* Header */}
			<div className="flex items-start justify-between gap-2">
				<div className="min-w-0">
					<h3 className="text-xs font-bold" style={{ color: theme.colors.textMain }}>
						Harness Profile Tuning
					</h3>
					<p className="text-2xs mt-0.5" style={{ color: theme.colors.textDim }}>
						Diffs against <code className="font-mono">model-profiles.json</code>
					</p>
				</div>

				<button
					type="button"
					onClick={onClose}
					aria-label="Close tuning drawer"
					className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-2xs font-medium shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2"
					style={{
						backgroundColor: theme.colors.bgActivity,
						borderColor: theme.colors.border,
						color: theme.colors.textDim,
					}}
					data-testid="crew-models-drawer-close"
				>
					<X className="w-3 h-3" aria-hidden="true" />
					<span>Esc</span>
				</button>
			</div>

			{/* Read-only Federation Mirror Notice */}
			{isReadOnly && (
				<div
					className="rounded border px-2.5 py-2 text-2xs flex items-start gap-2"
					style={{
						backgroundColor: warningTint,
						borderColor: warningColor,
						color: theme.colors.textMain,
					}}
					data-testid="crew-models-tuning-readonly-notice"
				>
					<ShieldAlert
						className="w-3.5 h-3.5 shrink-0 mt-0.5"
						style={{ color: warningText }}
						aria-hidden="true"
					/>
					<span>
						{readOnlyReason ??
							'Read-only Federation mirror. Apply model-profiles.json patches directly on the host machine.'}
					</span>
				</div>
			)}

			{/* Undo Banner for Most Recent Applied Patch */}
			{lastApplied && (
				<div
					className="rounded border px-2.5 py-2 text-2xs flex items-center justify-between gap-2"
					style={{
						backgroundColor: successTint,
						borderColor: successColor,
						color: successText,
					}}
					data-testid="crew-models-undo-banner"
				>
					<span className="truncate">
						Updated <strong className="font-mono">{lastApplied.modelKey}</strong>
					</span>
					<button
						type="button"
						disabled={isReadOnly || saving}
						onClick={() => void onUndoPatch()}
						className="inline-flex items-center gap-1 rounded border px-2 py-0.5 font-semibold shrink-0 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: successColor,
							color: successText,
						}}
						data-testid="crew-models-undo-patch-btn"
					>
						<RotateCcw className="w-3 h-3" aria-hidden="true" />
						Undo
					</button>
				</div>
			)}

			{/* Actionable & Historical Recommendations */}
			{recommendations.length === 0 ? (
				<div
					className="rounded border p-3 text-xs"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: theme.colors.border,
						color: theme.colors.textDim,
					}}
				>
					No actionable tuning diffs detected yet. Run comparative topologies to generate verified
					profile suggestions.
				</div>
			) : (
				<div className="flex flex-col gap-2.5">
					{recommendations.map((rec) => {
						const defaultFields: Record<string, unknown> = defaultProfile
							? stripProfileUpdatedAt(defaultProfile)
							: {};
						const explicitModelProfile: Record<string, unknown> = {
							...(userProfiles[rec.modelId] ?? {}),
						};
						const activeProfile: Record<string, unknown> = {
							...defaultFields,
							...(rec.currentProfile ?? {}),
							...explicitModelProfile,
						};
						const patchEntries = Object.entries(rec.patch);
						const patchMatchesActive =
							patchEntries.length > 0 &&
							patchEntries.every(([key, value]) => activeProfile[key] === value);
						const isJustApplied = lastApplied?.recId === rec.id;
						const applyDisabled = isReadOnly || saving || !rec.hasDiff || patchMatchesActive;

						return (
							<div
								key={rec.id}
								className="rounded-lg border p-2.5 flex flex-col gap-2"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
								}}
								data-testid={`crew-models-rec-${rec.id}`}
							>
								<div className="flex flex-wrap items-center justify-between gap-1.5">
									<strong className="text-xs font-mono">
										{sanitizeBoardDisplayText(rec.modelId)}
									</strong>
									<div className="flex flex-wrap items-center gap-1">
										<span
											className="inline-flex items-center rounded-full border px-1.5 py-0.5 text-2xs font-semibold"
											style={{
												backgroundColor: accentTint,
												borderColor: accentColor,
												color: accentText,
											}}
										>
											{sanitizeBoardDisplayText(rec.taskType)}
										</span>
										{rec.patch.promptWeight && (
											<span
												className="inline-flex items-center rounded-full border px-1.5 py-0.5 text-2xs font-semibold"
												style={{
													backgroundColor:
														rec.patch.promptWeight === 'strict'
															? warningTint
															: theme.colors.bgActivity,
													borderColor:
														rec.patch.promptWeight === 'strict'
															? warningColor
															: theme.colors.border,
													color:
														rec.patch.promptWeight === 'strict'
															? warningText
															: theme.colors.textMain,
												}}
												title={getPromptWeightDescription(rec.patch.promptWeight) ?? undefined}
											>
												{formatPromptWeightLabel(rec.patch.promptWeight)}
											</span>
										)}
										<span
											className="inline-flex items-center rounded-full border px-1.5 py-0.5 text-2xs font-medium tabular-nums"
											style={{
												backgroundColor: theme.colors.bgActivity,
												borderColor: theme.colors.border,
												borderStyle: getConfidenceBorderStyle(rec.confidenceTier),
												color: theme.colors.textDim,
											}}
										>
											{formatConfidenceLabel(rec.sampleN)}
										</span>
									</div>
								</div>

								<p className="text-2xs" style={{ color: theme.colors.textDim }}>
									{sanitizeBoardDisplayText(rec.evidence)}
								</p>

								{/* Line-by-line JSON Diff */}
								<pre
									className="rounded border p-2 font-mono text-2xs overflow-x-auto leading-relaxed m-0"
									style={{
										backgroundColor: theme.colors.bgSidebar,
										borderColor: theme.colors.border,
									}}
									data-testid={`crew-models-diff-${rec.id}`}
								>
									<span className="block px-1" style={{ color: theme.colors.textDim }}>
										{`"${rec.modelId}": {`}
									</span>
									{patchEntries.map(([key, nextVal]) => {
										const oldRaw = activeProfile[key];
										const inheritedFromDefault =
											explicitModelProfile[key] === undefined && defaultFields[key] !== undefined;
										const oldJson = oldRaw !== undefined ? JSON.stringify(oldRaw) : 'default';
										const inheritedNote = inheritedFromDefault ? ' /* inherited default */' : '';
										const newJson = JSON.stringify(nextVal);
										if (oldJson === newJson && !inheritedFromDefault) {
											return (
												<span
													key={key}
													className="block px-1"
													style={{ color: theme.colors.textDim }}
												>
													{`  "${key}": ${newJson}`}
												</span>
											);
										}
										return (
											<span key={key} className="block">
												<span
													className="block px-1"
													style={{
														backgroundColor: errorTint,
														color: errorText,
													}}
												>
													{`- "${key}": ${oldJson}${inheritedNote}`}
												</span>
												<span
													className="block px-1"
													style={{
														backgroundColor: successTint,
														color: successText,
													}}
												>
													{`+ "${key}": ${newJson}`}
												</span>
											</span>
										);
									})}
									<span className="block px-1" style={{ color: theme.colors.textDim }}>
										{'}'}
									</span>
								</pre>

								<div className="flex flex-wrap items-center gap-1.5 pt-0.5">
									<button
										type="button"
										disabled={applyDisabled}
										title={
											isReadOnly
												? (readOnlyReason ?? 'Read-only mirror')
												: !rec.hasDiff
													? 'Already matches active model-profiles.json'
													: `Apply patch for ${rec.modelId}`
										}
										onClick={() => void onApplyPatch(rec)}
										className="inline-flex items-center gap-1 rounded border px-2.5 py-1 text-2xs font-semibold disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2"
										style={{
											backgroundColor: applyDisabled ? theme.colors.bgActivity : accentColor,
											borderColor: applyDisabled ? theme.colors.border : accentColor,
											color: applyDisabled ? theme.colors.textDim : primaryBtnText,
										}}
										data-testid={`crew-models-apply-patch-${rec.id}`}
									>
										{isJustApplied || !rec.hasDiff ? (
											<>
												<Check className="w-3 h-3" aria-hidden="true" />
												<span>{rec.hasDiff ? 'Applied' : 'Matches Active'}</span>
											</>
										) : (
											<span>Apply Patch</span>
										)}
									</button>

									<button
										type="button"
										onClick={() => void onCopyPatch(rec)}
										className="inline-flex items-center gap-1 rounded border px-2.5 py-1 text-2xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2"
										style={{
											backgroundColor: theme.colors.bgActivity,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
										data-testid={`crew-models-copy-patch-${rec.id}`}
									>
										{copiedRecId === rec.id ? (
											<Check className="w-3 h-3" aria-hidden="true" />
										) : (
											<Copy className="w-3 h-3" aria-hidden="true" />
										)}
										<span>Copy Patch</span>
									</button>
								</div>
							</div>
						);
					})}
				</div>
			)}

			{/* Quick Prompt Weight Override Editor */}
			{report && (
				<div
					className="rounded-lg border p-2.5 flex flex-col gap-2"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: theme.colors.border,
					}}
					data-testid="crew-models-prompt-weight-editor"
				>
					<div className="flex items-center justify-between gap-2 text-2xs font-bold uppercase tracking-wide">
						<span>Prompt Weight Override</span>
						{selectedResolved.hasInheritedDefault && (
							<span className="font-normal normal-case" style={{ color: theme.colors.textDim }}>
								Inherits default
							</span>
						)}
					</div>
					<div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
						<label className="flex flex-col gap-0.5 text-2xs">
							<span style={{ color: theme.colors.textDim }}>Target Profile</span>
							<select
								value={selectedTarget}
								onChange={(e) => setSelectedTarget(e.target.value)}
								disabled={isReadOnly || saving}
								className="px-2 py-1 rounded border text-2xs font-mono disabled:opacity-50"
								style={{
									backgroundColor: theme.colors.bgSidebar,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
								data-testid="crew-models-prompt-weight-target"
							>
								{editableTargets.map((target) => (
									<option key={target} value={target}>
										{target === 'default' ? 'default (Global fallback)' : target}
									</option>
								))}
							</select>
						</label>

						<label className="flex flex-col gap-0.5 text-2xs">
							<span style={{ color: theme.colors.textDim }}>Prompt Weight</span>
							<select
								value={selectedWeight}
								onChange={(e) => setSelectedWeight(e.target.value as CrewModelPromptWeight)}
								disabled={isReadOnly || saving}
								className="px-2 py-1 rounded border text-2xs disabled:opacity-50"
								style={{
									backgroundColor: theme.colors.bgSidebar,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
								data-testid="crew-models-prompt-weight-select"
							>
								{CREW_MODEL_PROMPT_WEIGHTS.map((weight) => (
									<option key={weight} value={weight}>
										{formatPromptWeightLabel(weight)} ({weight})
									</option>
								))}
							</select>
						</label>
					</div>

					<p className="text-2xs m-0" style={{ color: theme.colors.textDim }}>
						{getPromptWeightDescription(selectedWeight)}
					</p>

					<div className="flex items-center justify-end">
						<button
							type="button"
							disabled={isReadOnly || saving}
							onClick={() => void onQuickUpdatePromptWeight(selectedTarget, selectedWeight)}
							className="inline-flex items-center gap-1 rounded border px-2.5 py-1 text-2xs font-semibold disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2"
							style={{
								backgroundColor: isReadOnly || saving ? theme.colors.bgActivity : accentColor,
								borderColor: isReadOnly || saving ? theme.colors.border : accentColor,
								color: isReadOnly || saving ? theme.colors.textDim : primaryBtnText,
							}}
							data-testid="crew-models-prompt-weight-apply-btn"
						>
							Apply Weight
						</button>
					</div>
				</div>
			)}

			{/* Active model-profiles.json Readout */}
			<div
				className="rounded-lg border p-2.5 flex flex-col gap-1.5"
				style={{
					backgroundColor: theme.colors.bgMain,
					borderColor: theme.colors.border,
				}}
				data-testid="crew-models-active-profiles"
			>
				<div className="flex items-center justify-between gap-2 text-2xs font-bold uppercase tracking-wide">
					<span>Active model-profiles.json</span>
					<span className="tabular-nums font-normal" style={{ color: theme.colors.textDim }}>
						{defaultProfile
							? `Global default · ${modelOverrideKeys.length} ${modelOverrideKeys.length === 1 ? 'model override' : 'model overrides'}`
							: `${profileKeys.length} ${profileKeys.length === 1 ? 'override' : 'overrides'}`}
					</span>
				</div>
				{defaultProfile && (
					<div
						className="rounded border px-2 py-1.5 text-2xs flex flex-wrap items-center justify-between gap-1.5"
						style={{
							backgroundColor: defaultProfile.promptWeight === 'strict' ? warningTint : accentTint,
							borderColor: defaultProfile.promptWeight === 'strict' ? warningColor : accentColor,
							color: defaultProfile.promptWeight === 'strict' ? warningText : accentText,
						}}
						data-testid="crew-models-default-profile-badge"
					>
						<span className="font-semibold">Global default profile active</span>
						<span className="font-mono">
							Prompt: {formatPromptWeightLabel(defaultProfile.promptWeight)}
							{defaultProfile.preferSingleBelowSlices !== undefined
								? ` · single-slice <= ${defaultProfile.preferSingleBelowSlices}`
								: defaultProfile.promptWeight === 'strict'
									? ' · single-slice <= 1'
									: ''}
						</span>
					</div>
				)}
				{profileKeys.length === 0 ? (
					<p className="text-2xs m-0" style={{ color: theme.colors.textDim }}>
						No custom model profile overrides saved yet.
					</p>
				) : (
					<pre
						className="rounded border p-2 font-mono text-2xs overflow-x-auto m-0 leading-relaxed"
						style={{
							backgroundColor: theme.colors.bgSidebar,
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
					>
						{JSON.stringify(userProfiles, null, 2)}
					</pre>
				)}
			</div>
		</aside>
	);
}
