/**
 * CrewDossierView - Browseable Agent Dossier (inline or stacked detail `<Modal>` at
 * `MODAL_PRIORITIES.CREW_DOSSIER_DETAIL = 549`).
 *
 * Reconciled Post #18 / MeasureUp / INV-CREW-FUN-01 invariants:
 * - Audited KPI strip strictly ordered:
 *   1. Audited VV
 *   2. First-Pass Gate Rate (+95% Wilson CI)
 *   3. VV/$ & VV/1M Billable Tokens (gross parity in tooltip)
 *   4. Token Burn & Usage
 * - Sample-size honesty badges (`Early Signal n<5`, `Developing`, `Established`, `No Data`),
 *   `pricedTurnCoveragePct < 80%` disclosure pill, specialty impact counters, and
 *   `INV-LLM-07` churn warning.
 * - Reuses Maestro's `components/widgets` (`StatCardGrid`, `MultiLineChart`,
 *   `AgentActivityBars`, `SuccessFailureWidget`, `Sparkline`, `ChartErrorBoundary`).
 * - Strictly isolated `Manager Kudos & Watercooler Stats (Non-VV)` rail (`INV-CREW-FUN-01`).
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
	AlertTriangle,
	ArrowLeft,
	Award,
	Check,
	ChevronDown,
	ChevronRight,
	Clock,
	Coins,
	Download,
	Edit3,
	Flame,
	FolderKanban,
	Globe,
	HeartHandshake,
	MessageSquare,
	RefreshCw,
	ShieldCheck,
	SlidersHorizontal,
	Sparkles,
	UserMinus,
	UserPlus,
	X,
	Zap,
} from 'lucide-react';
import type { Theme } from '../../types';
import type {
	CrewAutonomyLevel,
	CrewBanterKind,
	CrewContributionHorizon,
	CrewDossier,
	CrewGateLedgerBadge,
	CrewPersonaProfile,
	CrewRosterAction,
	CrewTrophyCase as CrewTrophyCaseData,
	CrewTrophyId,
	CrewWindowMode,
} from '../../../shared/crew/types';
import {
	MAX_NICKNAME_CHARS,
	PRICED_TURN_COVERAGE_WARNING_PCT,
} from '../../../shared/crew/constants';
import { formatDurationDecimal } from '../../../shared/duration';
import {
	formatCost,
	formatNumber,
	formatRelativeTime,
	formatTokensCompact,
} from '../../../shared/formatters';
import { Modal } from '../ui/Modal';
import { EscCloseButton } from '../ui/EscCloseButton';
import { SegmentedControl } from '../ui/SegmentedControl';
import { SkeletonBox } from '../ui/SkeletonBox';
import { SortableTh } from '../ui/SortableTh';
import {
	ChartErrorBoundary,
	MultiLineChart,
	StatCardGrid,
	SuccessFailureWidget,
	type StatCardDatum,
} from '../widgets';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useTableSort } from '../../hooks/ui/useTableSort';
import { CrewHighlightCard } from './CrewHighlightCard';
import { CrewPostureControls } from './CrewPostureControls';
import { CrewTrophyCase } from './CrewTrophyCase';
import { CrewWatchdogBadge } from './CrewWatchdogBadge';
import { useCrewStore } from '../../stores/crewStore';
import { useSyncCrewWorkspaceHash } from '../../utils/crewWorkspaceHash';
import {
	CrewAvatar,
	CrewGateLedgerIcon,
	getCrewPersonaColor,
	getCrewPersonaTokens,
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	getPersonaSubtitle,
	sanitizeBoardDisplayText,
} from './crewTheme';

export interface CrewDossierViewProps {
	theme: Theme;
	colorBlindMode: boolean;
	dossier: CrewDossier | null;
	/** Optional preloaded Trophy Case (fetched automatically via IPC when omitted). */
	trophyCase?: CrewTrophyCaseData | null;
	onInspectTrophyReceipt?: (receiptId: string, trophyId: CrewTrophyId) => void;
	roster?: CrewPersonaProfile[];
	autonomyLevel?: CrewAutonomyLevel;
	banterEnabled?: boolean;
	aiPolishEnabled?: boolean;
	sanitizedShareMode?: boolean;
	horizon: CrewContributionHorizon;
	onHorizonChange: (horizon: CrewContributionHorizon) => void;
	windowMode: CrewWindowMode;
	onWindowModeChange: (mode: CrewWindowMode) => void;
	loading?: boolean;
	error?: string | null;
	onRetry?: () => void;
	onBack?: () => void;
	onRosterAction?: (action: CrewRosterAction) => Promise<unknown> | void;
	onTriggerBanter?: (kind: CrewBanterKind, personaId: string) => Promise<unknown> | void;
	onRefreshHighlight?: (
		personaId: string,
		horizon: CrewContributionHorizon,
		ai: boolean
	) => Promise<void> | void;
	onExportDossier?: (personaId: string, format: 'md' | 'json') => Promise<unknown> | void;
	onSelectTeammate?: (personaId: string) => void;
	/** True when rendered inside CrewDossierModal so empty-state copy reflects modal context. */
	isModal?: boolean;
}

type TeammateSortKey = 'name' | 'handoffs' | 'agreement';

function sampleTierLabel(tier: CrewDossier['auditedMetrics']['sampleTier'], n: number): string {
	switch (tier) {
		case 'early_signal':
			return `Early Signal (n=${n}, <5)`;
		case 'developing':
			return `Developing (n=${n})`;
		case 'established':
			return `Established (n=${n})`;
		case 'no_data':
		default:
			return 'No Verified Data (n=0)';
	}
}

function formatLatencyMs(ms: number | null): string {
	if (ms === null || !Number.isFinite(ms) || ms < 0) return '--';
	return formatDurationDecimal(Math.round(ms));
}

type DossierWithAuditedBadge = CrewDossier & {
	gateLedgerBadge?: CrewGateLedgerBadge;
	audit?: { badge?: CrewGateLedgerBadge };
};

function isValidLedgerBadge(badge: unknown): badge is CrewGateLedgerBadge {
	return badge === 'BULLETPROOF' || badge === 'FAULT' || badge === 'UNVERIFIED';
}

function deriveLedgerBadge(dossier: CrewDossier): CrewGateLedgerBadge {
	const audited = dossier as DossierWithAuditedBadge;
	if (isValidLedgerBadge(audited.gateLedgerBadge)) {
		return audited.gateLedgerBadge;
	}
	if (isValidLedgerBadge(audited.audit?.badge)) {
		return audited.audit.badge;
	}
	const m = dossier.auditedMetrics;
	const unexcusedGateFailures =
		m.firstPassGateEvaluatedCount > 0 &&
		m.firstPassGateEvaluatedCount - m.firstPassGatePassedCount > m.retryChurnRunsCount;
	if (
		m.openCriticalRisks > 0 ||
		unexcusedGateFailures ||
		(m.firstPassGateRatePct !== null && m.firstPassGateRatePct < 50)
	) {
		return 'FAULT';
	}
	if (m.verifiedRunsCount === 0) return 'UNVERIFIED';
	return 'BULLETPROOF';
}

export function CrewDossierView({
	theme,
	colorBlindMode,
	dossier,
	trophyCase: externalTrophyCase,
	onInspectTrophyReceipt,
	roster = [],
	autonomyLevel = 'critical_only',
	banterEnabled = true,
	aiPolishEnabled = false,
	sanitizedShareMode = false,
	horizon,
	onHorizonChange,
	windowMode,
	onWindowModeChange,
	loading = false,
	error = null,
	onRetry,
	onBack,
	onRosterAction,
	onTriggerBanter,
	onRefreshHighlight,
	onExportDossier,
	onSelectTeammate,
	isModal = false,
}: CrewDossierViewProps) {
	const [editingNickname, setEditingNickname] = useState(false);
	const [nicknameDraft, setNicknameDraft] = useState('');
	const [postureOpen, setPostureOpen] = useState(false);
	const [kudosOpen, setKudosOpen] = useState(false);
	const [kudosNote, setKudosNote] = useState('');
	const [kudosTaskId, setKudosTaskId] = useState('');
	const [kudosFeedback, setKudosFeedback] = useState<string | null>(null);
	const [kudosFeedbackIsError, setKudosFeedbackIsError] = useState(false);
	const [kudosSubmitting, setKudosSubmitting] = useState(false);
	const [kudosStamp, setKudosStamp] = useState<'MVP' | 'Needs Coffee' | 'On Watch' | 'Promoted'>(
		'MVP'
	);
	const [showAllEfforts, setShowAllEfforts] = useState(false);
	const [showAllTeammates, setShowAllTeammates] = useState(false);
	const [showAllCommendations, setShowAllCommendations] = useState(false);
	const storeTasks = useCrewStore((s) => s.tasks);
	const meterSnapshot = useCrewStore((s) => s.meterSnapshot);
	const acknowledgeWatchdogAlert = useCrewStore((s) => s.acknowledgeWatchdogAlert);
	const posture = useCrewStore((s) => s.posture);
	const postureSaving = useCrewStore((s) => s.postureSaving);
	const postureError = useCrewStore((s) => s.postureError);
	const setPosture = useCrewStore((s) => s.setPosture);
	const workspaceHash = useSyncCrewWorkspaceHash();
	const workspaceScope = useCrewStore((s) => s.workspaceScope);
	const setWorkspaceScope = useCrewStore((s) => s.setWorkspaceScope);
	const [fetchedTrophyState, setFetchedTrophyState] = useState<{
		key: string;
		data: CrewTrophyCaseData | null;
	} | null>(null);
	const [trophyLoading, setTrophyLoading] = useState(false);

	const personaIdForTrophies = dossier?.profile.id ?? null;
	const kudosFormInstanceRef = useRef(0);
	const activeKudosPersonaRef = useRef<string | null>(personaIdForTrophies);
	activeKudosPersonaRef.current = personaIdForTrophies;

	// Reset persona-scoped kudos and nickname editor state whenever the active persona changes.
	useEffect(() => {
		kudosFormInstanceRef.current += 1;
		setEditingNickname(false);
		setNicknameDraft('');
		setKudosOpen(false);
		setKudosNote('');
		setKudosTaskId('');
		setKudosFeedback(null);
		setKudosFeedbackIsError(false);
		setKudosSubmitting(false);
		setKudosStamp('MVP');
		setShowAllEfforts(false);
		setShowAllTeammates(false);
		setShowAllCommendations(false);
	}, [personaIdForTrophies]);

	const trophyRequestKey = personaIdForTrophies
		? `${personaIdForTrophies}::${workspaceScope}::${workspaceScope === 'all' ? 'all' : (workspaceHash ?? '')}::${sanitizedShareMode ? '1' : '0'}`
		: null;

	useEffect(() => {
		if (externalTrophyCase !== undefined || !personaIdForTrophies || !trophyRequestKey) {
			setTrophyLoading(false);
			return;
		}
		const bridge = typeof window !== 'undefined' ? window.maestro?.crew : null;
		if (!bridge?.getTrophyCase) {
			setTrophyLoading(false);
			return;
		}
		let cancelled = false;
		const requestKey = trophyRequestKey;
		setTrophyLoading(true);
		void bridge
			.getTrophyCase({
				personaId: personaIdForTrophies,
				workspaceHash: workspaceScope === 'all' ? undefined : workspaceHash,
				workspaceScope,
				allWorkspaces: workspaceScope === 'all',
				sanitized: sanitizedShareMode,
			})
			.then((res) => {
				if (!cancelled) setFetchedTrophyState({ key: requestKey, data: res });
			})
			.catch(() => {
				if (!cancelled) setFetchedTrophyState({ key: requestKey, data: null });
			})
			.finally(() => {
				if (!cancelled) setTrophyLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [
		externalTrophyCase,
		personaIdForTrophies,
		trophyRequestKey,
		workspaceHash,
		workspaceScope,
		sanitizedShareMode,
	]);

	const resolvedTrophyCase =
		externalTrophyCase !== undefined
			? externalTrophyCase
			: fetchedTrophyState && fetchedTrophyState.key === trophyRequestKey
				? fetchedTrophyState.data
				: null;

	const { sortKey, direction, isDescending, toggleSort } = useTableSort<TeammateSortKey>(
		'handoffs',
		{
			defaultDirectionFor: (key) => (key === 'name' ? 'asc' : 'desc'),
		}
	);

	// Strictly real collaborator rows from board handoffs, verifier reviews, and shared tasks
	// (zero fabricated handoff math).
	const teammates = useMemo(() => {
		if (!dossier) return [];
		const pid = dossier.profile.id.toLowerCase();
		const rosterById = new Map(roster.map((p) => [p.id.toLowerCase(), p]));
		const rows: Array<{
			personaId: string;
			name: string;
			squad: string;
			avatarDataUrl: string | null;
			handoffs: number;
			verifications: number;
			agreement: number | null;
		}> = [];

		if (Array.isArray(dossier.collaborators)) {
			// Treat even an empty collaborator array as an authoritative scoped result so
			// Current Project dossiers never fall back to tasks from All Projects.
			for (const col of dossier.collaborators) {
				const prof = rosterById.get(col.personaId.toLowerCase());
				rows.push({
					personaId: col.personaId,
					name: prof?.displayName ?? col.displayName,
					squad: prof?.squad ?? col.squad,
					avatarDataUrl: prof?.avatarDataUrl ?? null,
					handoffs: col.handoffs,
					verifications: col.verifications,
					agreement: col.firstPassRatePct,
				});
			}
		} else {
			// Fallback strictly to scope-matching shared FlashMob tasks when collaborators array is absent
			const sharedCounts = new Map<string, number>();
			for (const task of storeTasks) {
				if (workspaceScope !== 'all' && workspaceHash && task.workspaceHash !== workspaceHash) {
					continue;
				}
				const engaged = task.engagedPersonaIds.map((id) => id.toLowerCase());
				if (!engaged.includes(pid)) continue;
				for (const other of engaged) {
					if (other !== pid) {
						sharedCounts.set(other, (sharedCounts.get(other) ?? 0) + 1);
					}
				}
			}
			for (const [otherId, count] of sharedCounts.entries()) {
				const prof = rosterById.get(otherId);
				rows.push({
					personaId: otherId,
					name: prof?.displayName ?? otherId,
					squad: prof?.squad ?? 'build',
					avatarDataUrl: prof?.avatarDataUrl ?? null,
					handoffs: count,
					verifications: 0,
					agreement: null,
				});
			}
		}

		return rows.sort((a, b) => {
			let diff = 0;
			if (sortKey === 'name') {
				diff = a.name.localeCompare(b.name);
			} else if (sortKey === 'handoffs') {
				diff = a.handoffs - b.handoffs;
			} else {
				diff = (a.agreement ?? -1) - (b.agreement ?? -1);
			}
			return isDescending ? -diff : diff;
		});
	}, [dossier, roster, storeTasks, workspaceScope, workspaceHash, sortKey, isDescending]);

	// Loading state (zero CLS skeleton)
	if (loading && !dossier) {
		return (
			<div className="p-4 space-y-4" aria-busy="true" data-testid="crew-dossier-loading">
				<div className="flex items-center gap-3">
					<SkeletonBox theme={theme} style={{ width: 72, height: 72 }} />
					<div className="space-y-2 flex-1">
						<SkeletonBox theme={theme} style={{ width: 220, height: 20 }} />
						<SkeletonBox theme={theme} style={{ width: 320, height: 14 }} />
					</div>
				</div>
				<div className="grid grid-cols-4 gap-3">
					<SkeletonBox theme={theme} style={{ height: 84 }} />
					<SkeletonBox theme={theme} style={{ height: 84 }} />
					<SkeletonBox theme={theme} style={{ height: 84 }} />
					<SkeletonBox theme={theme} style={{ height: 84 }} />
				</div>
				<SkeletonBox theme={theme} style={{ height: 180 }} />
			</div>
		);
	}

	// Error state
	if (error && !dossier) {
		return (
			<div
				className="p-6 flex flex-col items-center justify-center text-center gap-3"
				role="alert"
				data-testid="crew-dossier-error"
			>
				<AlertTriangle
					className="w-6 h-6"
					style={{ color: getCrewSemanticColor('error', theme, colorBlindMode) }}
					aria-hidden="true"
				/>
				<div className="space-y-1 max-w-md">
					<h3 className="text-sm font-semibold" style={{ color: theme.colors.textMain }}>
						Could not load persona dossier
					</h3>
					<p className="text-xs" style={{ color: theme.colors.textDim }}>
						{sanitizeBoardDisplayText(error)}
					</p>
				</div>
				{onRetry && (
					<button
						type="button"
						onClick={onRetry}
						className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium"
						style={{
							backgroundColor: theme.colors.accent,
							color: theme.colors.accentForeground,
						}}
						data-testid="crew-dossier-retry-btn"
					>
						<RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
						Retry Read
					</button>
				)}
			</div>
		);
	}

	// Empty state (no dossier selected or unavailable)
	if (!dossier) {
		return (
			<div
				className="p-6 flex flex-col items-center justify-center text-center gap-3 text-xs"
				style={{ color: theme.colors.textDim }}
				data-testid="crew-dossier-empty"
			>
				<span>
					{isModal
						? 'No audited dossier data is available for this persona in the current scope yet.'
						: 'Select a persona from the Team Roster to view their audited performance dossier and 5-horizon contribution spotlight.'}
				</span>
				{isModal && onRetry && (
					<button
						type="button"
						onClick={onRetry}
						className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium"
						style={{
							backgroundColor: theme.colors.accent,
							color: theme.colors.accentForeground,
						}}
						data-testid="crew-dossier-empty-retry-btn"
					>
						<RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
						Refresh Dossier
					</button>
				)}
			</div>
		);
	}

	const { profile, auditedMetrics: m, socialStats, recentEfforts } = dossier;
	const ledgerBadge = deriveLedgerBadge(dossier);
	const personaTokens = getCrewPersonaTokens(profile.id, theme, colorBlindMode);
	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const warningColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const accentColor = getCrewSemanticColor('accent', theme, colorBlindMode);
	const successText = getCrewSemanticTextColor('success', theme, colorBlindMode);
	const warningText = getCrewSemanticTextColor('warning', theme, colorBlindMode);
	const errorText = getCrewSemanticTextColor('error', theme, colorBlindMode);
	const accentText = getCrewSemanticTextColor('accent', theme, colorBlindMode);

	// Post #18 STRICT KPI strip order:
	// 1. Audited VV -> 2. First-Pass Gate Rate (+95% Wilson CI) -> 3. VV/$ & VV/1M Billable -> 4. Token Burn & Usage
	const wilsonText = m.wilson95Ci
		? (() => {
				const isUnitScale = m.wilson95Ci[0] <= 1 && m.wilson95Ci[1] <= 1;
				const lo = Math.round(isUnitScale ? m.wilson95Ci[0] * 100 : m.wilson95Ci[0]);
				const hi = Math.round(isUnitScale ? m.wilson95Ci[1] * 100 : m.wilson95Ci[1]);
				return `95% CI ${lo}%-${hi}%`;
			})()
		: 'No evaluated gates yet';
	const vvEfficiencyDisplay =
		m.vvPerUsd !== null
			? `${m.vvPerUsd.toFixed(1)} VV/$`
			: m.vvPerMillionBillableTokens !== null
				? `${m.vvPerMillionBillableTokens.toFixed(1)} VV/1M`
				: '--';
	const vvEfficiencyCaptionParts: string[] = [];
	if (m.vvPerMillionBillableTokens !== null) {
		vvEfficiencyCaptionParts.push(`${m.vvPerMillionBillableTokens.toFixed(1)} VV/1M billable`);
	}
	if (m.vvPerMillionGrossTokens !== null) {
		vvEfficiencyCaptionParts.push(`Gross: ${m.vvPerMillionGrossTokens.toFixed(1)} VV/1M`);
	}

	const unverifiedSuffix =
		m.unverifiedRunsCount > 0 ? ` · ${m.unverifiedRunsCount} unverified` : '';
	const auditedVvCaption =
		m.verifiedRunsCount > 0 && m.totalAuditedVv === 0
			? `${m.verifiedRunsCount} board-verified / ${m.runsCount} runs (unscored VV)${unverifiedSuffix}`
			: m.runsCount > 0
				? `${m.verifiedRunsCount} verified / ${m.runsCount} runs${unverifiedSuffix}`
				: m.unverifiedRunsCount > 0
					? `${m.unverifiedRunsCount} unverified run${m.unverifiedRunsCount === 1 ? '' : 's'} (0.0 audited VV)`
					: 'No recorded runs in this scope';

	const kpiCards: StatCardDatum[] = [
		{
			label: 'Audited VV',
			value: m.totalAuditedVv,
			displayValue: m.verifiedRunsCount > 0 ? m.totalAuditedVv.toFixed(1) : '0.0',
			icon: Award,
			color: successColor,
			caption: auditedVvCaption,
			trend:
				recentEfforts.length >= 2 ? recentEfforts.map((e) => e.vvProduced).reverse() : undefined,
		},
		{
			label: 'First-Pass Gate Rate',
			value: m.firstPassGateRatePct ?? 0,
			displayValue:
				m.firstPassGateRatePct !== null ? `${Math.round(m.firstPassGateRatePct)}%` : '--',
			icon: ShieldCheck,
			color: accentColor,
			caption: `${m.firstPassGatePassedCount}/${m.firstPassGateEvaluatedCount} · ${wilsonText}`,
		},
		{
			label: 'VV/$ & VV/1M Billable',
			value: m.vvPerUsd ?? 0,
			displayValue: vvEfficiencyDisplay,
			icon: Zap,
			color: getCrewPersonaColor(2, theme, colorBlindMode),
			caption:
				vvEfficiencyCaptionParts.length > 0
					? vvEfficiencyCaptionParts.join(' · ')
					: m.verifiedRunsCount > 0
						? 'Board-verified without cost tags'
						: 'Unpriced or zero verified VV',
		},
		{
			label: 'Token Burn & Usage',
			value: m.grossTokens,
			displayValue: m.grossTokens > 0 ? `${formatTokensCompact(m.grossTokens)} tok` : '--',
			icon: Coins,
			color: warningColor,
			caption:
				m.grossTokens > 0
					? `${m.totalCostUsd !== null ? formatCost(m.totalCostUsd) : 'Cost --'} · Billable ${formatTokensCompact(m.billableTokens)}${m.cacheHitPct !== null ? ` · Cache ${Math.round(m.cacheHitPct)}%` : ''}`
					: `${m.slicesOwned} slice${m.slicesOwned === 1 ? '' : 's'} · ${m.verificationsPerformed} review${m.verificationsPerformed === 1 ? '' : 's'}${m.cacheHitPct !== null ? ` · Cache ${Math.round(m.cacheHitPct)}%` : ''}`,
		},
	];

	const showLowPricedCoverageWarning =
		m.pricedTurnCoveragePct !== null && m.pricedTurnCoveragePct < PRICED_TURN_COVERAGE_WARNING_PCT;
	const showChurnAlarm =
		(m.retryChurnRatePct !== null && m.retryChurnRatePct >= 25) ||
		(m.avgReviewRounds !== null && m.avgReviewRounds > 2.0);
	const hasUnpricedRuns = m.totalCostUsd === null && (m.grossTokens > 0 || m.totalTurnsCount > 0);

	const chartLabels = recentEfforts
		.slice(0, 10)
		.reverse()
		.map((e) => (e.title.length > 14 ? `${e.title.slice(0, 13)}...` : e.title));
	const vvSeriesValues = recentEfforts
		.slice(0, 10)
		.reverse()
		.map((e) => e.vvProduced);
	const tokenKSeriesValues = recentEfforts
		.slice(0, 10)
		.reverse()
		.map((e) => (e.tokensTotal > 0 ? Number((e.tokensTotal / 1000).toFixed(1)) : null));

	// Hipster Anti-Slop: show ONLY earned non-zero impact counters instead of a noisy row of zeros
	const earnedImpactItems = [
		{ label: 'Slices Verified', value: m.specialtyCounters.slicesVerified },
		{ label: 'Reviews Performed', value: m.verificationsPerformed },
		{ label: 'Efforts Touched', value: m.distinctEfforts },
		{ label: 'Friction Removed', value: m.specialtyCounters.frictionRemoved },
		{ label: 'Vectors Blocked', value: m.specialtyCounters.vectorsBlocked },
		{ label: 'Invariants Locked', value: m.specialtyCounters.invariantsLocked },
		{ label: 'Root Causes Resolved', value: m.specialtyCounters.rootCausesResolved },
		{ label: 'Live Glass Proofs', value: m.specialtyCounters.liveGlassProofs },
		{
			label: 'Bloat Cut',
			value: m.specialtyCounters.bloatCutUsd,
			formatted:
				m.specialtyCounters.bloatCutUsd > 0
					? formatCost(m.specialtyCounters.bloatCutUsd)
					: undefined,
		},
	].filter((item) => item.value > 0);

	const handleSaveNickname = () => {
		const trimmed = nicknameDraft.trim().slice(0, MAX_NICKNAME_CHARS);
		void onRosterAction?.({
			action: 'setNickname',
			personaId: profile.id,
			nickname: trimmed.length > 0 ? trimmed : null,
		});
		setEditingNickname(false);
	};

	const dossierTaskOptions = (() => {
		const seen = new Set<string>();
		const options: Array<{ taskId: string; title: string; label: string; workspaceHash?: string }> =
			[];
		const pid = profile.id.toLowerCase();
		for (const t of storeTasks) {
			if (!t.engagedPersonaIds.some((id) => id.toLowerCase() === pid)) continue;
			if (seen.has(t.taskId)) continue;
			seen.add(t.taskId);
			options.push({
				taskId: t.taskId,
				title: t.title,
				label: `${sanitizeBoardDisplayText(t.title)} (${sanitizeBoardDisplayText(t.workspaceLabel)})`,
				workspaceHash: t.workspaceHash,
			});
		}
		for (const ef of recentEfforts) {
			if (seen.has(ef.effortId)) continue;
			seen.add(ef.effortId);
			options.push({
				taskId: ef.effortId,
				title: ef.title,
				label: `${sanitizeBoardDisplayText(ef.title)} (${sanitizeBoardDisplayText(ef.projectName)})`,
			});
		}
		for (const t of storeTasks) {
			if (seen.has(t.taskId)) continue;
			seen.add(t.taskId);
			options.push({
				taskId: t.taskId,
				title: t.title,
				label: `[Other] ${sanitizeBoardDisplayText(t.title)} (${sanitizeBoardDisplayText(t.workspaceLabel)})`,
				workspaceHash: t.workspaceHash,
			});
		}
		return options;
	})();

	const handleSubmitKudos = async () => {
		const trimmed = kudosNote.trim();
		if (!trimmed || kudosSubmitting || !onRosterAction) return;
		const picked = dossierTaskOptions.find((o) => o.taskId === kudosTaskId) ?? null;
		const submitInstance = kudosFormInstanceRef.current;
		const submitPersonaId = profile.id;
		const isCurrentForm = () =>
			kudosFormInstanceRef.current === submitInstance &&
			activeKudosPersonaRef.current === submitPersonaId;
		setKudosSubmitting(true);
		setKudosFeedback(null);
		setKudosFeedbackIsError(false);
		try {
			const res = await onRosterAction({
				action: 'kudos',
				personaId: submitPersonaId,
				note: trimmed,
				stamp: kudosStamp,
				...(picked
					? {
							taskId: picked.taskId,
							taskTitle: picked.title,
							workspaceHash: picked.workspaceHash,
						}
					: {}),
			});
			if (!isCurrentForm()) return;
			const isExplicitFailure =
				res === null ||
				res === false ||
				(typeof res === 'object' &&
					res !== null &&
					(('ok' in res && (res as { ok?: unknown }).ok === false) ||
						('error' in res && Boolean((res as { error?: unknown }).error))));
			if (isExplicitFailure) {
				const errMsg =
					res && typeof res === 'object' && 'error' in res && typeof res.error === 'string'
						? res.error
						: (useCrewStore.getState().error ?? 'Could not save award. Please try again.');
				setKudosFeedbackIsError(true);
				setKudosFeedback(`Award not saved: ${sanitizeBoardDisplayText(errMsg)}`);
				return;
			}
			const receipt =
				res && typeof res === 'object' && 'lastRewardReinforcement' in res
					? (res as { lastRewardReinforcement?: { detail?: string } | null })
							.lastRewardReinforcement
					: null;
			setKudosFeedbackIsError(false);
			setKudosFeedback(
				receipt?.detail
					? `Award saved${picked ? ` for "${sanitizeBoardDisplayText(picked.title)}"` : ''} - ${receipt.detail}.`
					: `Award saved${picked ? ` for "${sanitizeBoardDisplayText(picked.title)}"` : ''}.`
			);
			setKudosNote('');
			setKudosOpen(false);
		} catch (err) {
			if (!isCurrentForm()) return;
			const errMsg = err instanceof Error ? err.message : 'Could not save award. Please try again.';
			setKudosFeedbackIsError(true);
			setKudosFeedback(`Award not saved: ${sanitizeBoardDisplayText(errMsg)}`);
		} finally {
			if (isCurrentForm()) {
				setKudosSubmitting(false);
			}
		}
	};

	return (
		<div className="p-4 space-y-4 overflow-y-auto h-full" data-testid="crew-dossier-view">
			{meterSnapshot && (
				<CrewWatchdogBadge
					theme={theme}
					colorBlindMode={colorBlindMode}
					meters={meterSnapshot.meters}
					alerts={meterSnapshot.alerts}
					personaId={profile.id}
					onAcknowledge={(alert) => {
						void acknowledgeWatchdogAlert({
							alertId: alert.alertId,
							runOrSliceKey: alert.runOrSliceKey,
							personaId: alert.personaId,
							workspaceId: alert.workspaceId,
						});
					}}
				/>
			)}
			{/* Sleek top utility bar: Back + Project Scope + Export */}
			<div className="flex flex-wrap items-center justify-between gap-2">
				{onBack ? (
					<button
						type="button"
						onClick={onBack}
						className="inline-flex items-center gap-1.5 text-xs font-medium hover:opacity-80"
						style={{ color: theme.colors.textDim }}
						data-testid="crew-dossier-back-btn"
					>
						<ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
						Back to Roster
					</button>
				) : (
					<div />
				)}

				<div className="flex flex-wrap items-center gap-2">
					<SegmentedControl<'current' | 'all'>
						value={workspaceScope}
						onChange={setWorkspaceScope}
						theme={theme}
						ariaLabel="Dossier project scope"
						testId="crew-dossier-scope-toggle"
						options={[
							{
								value: 'current',
								label: 'This Project',
								icon: <FolderKanban className="w-3 h-3" aria-hidden="true" />,
							},
							{
								value: 'all',
								label: 'All Projects',
								icon: <Globe className="w-3 h-3" aria-hidden="true" />,
							},
						]}
					/>
					{sanitizedShareMode && (
						<span
							className="text-2xs px-2 py-0.5 rounded border font-semibold"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.accent,
								color: accentText,
							}}
						>
							Sanitized
						</span>
					)}
					{onExportDossier && (
						<button
							type="button"
							onClick={() => void onExportDossier(profile.id, 'md')}
							className="inline-flex items-center gap-1 px-2.5 py-1 rounded border text-xs font-medium"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							title={
								sanitizedShareMode
									? 'Export Sanitized Share Card (codenames + DLP watermark, Non-VV excluded)'
									: 'Export Audited Executive Dossier (Non-VV excluded)'
							}
							data-testid="crew-dossier-export-btn"
						>
							<Download className="w-3.5 h-3.5" aria-hidden="true" />
							{sanitizedShareMode ? 'Export Sanitized' : 'Export'}
						</button>
					)}
				</div>
			</div>

			{hasUnpricedRuns && (
				<div
					className="flex items-center gap-2 px-3 py-1.5 rounded-md border text-xs"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
						color: theme.colors.textDim,
					}}
					data-testid="crew-dossier-partial-banner"
				>
					<AlertTriangle
						className="w-3.5 h-3.5 shrink-0"
						style={{ color: warningColor }}
						aria-hidden="true"
					/>
					<span>
						Some local runs do not include model pricing metadata, so unpriced cost metrics show
						&quot;--&quot; instead of fabricated zeros.
					</span>
				</div>
			)}

			{/* Sleek Editorial Persona Header */}
			<header
				className="rounded-xl border p-4 space-y-3"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
					borderLeftWidth: 3.5,
					borderLeftColor: personaTokens.solid,
				}}
				data-testid="crew-dossier-header"
			>
				<div className="flex flex-wrap items-start justify-between gap-4">
					<div className="flex items-start gap-3.5 min-w-0 flex-1">
						<CrewAvatar profile={profile} theme={theme} colorBlindMode={colorBlindMode} size={68} />
						<div className="min-w-0 space-y-1.5 flex-1">
							<div className="flex flex-wrap items-center gap-2">
								<h1
									className="text-lg font-bold tracking-tight leading-none"
									style={{ color: theme.colors.textMain }}
								>
									{profile.displayName}
								</h1>
								{!editingNickname ? (
									<button
										type="button"
										onClick={() => {
											setNicknameDraft(profile.nickname ?? '');
											setEditingNickname(true);
										}}
										className="inline-flex items-center gap-1 text-xs px-1.5 py-0.5 rounded hover:opacity-80"
										style={{
											color: theme.colors.textDim,
										}}
										title="Edit persona nickname"
										data-testid="crew-dossier-nickname-edit"
									>
										<span>{getPersonaSubtitle(profile)}</span>
										<Edit3 className="w-3 h-3 opacity-70" aria-hidden="true" />
									</button>
								) : (
									<div className="inline-flex items-center gap-1">
										<input
											type="text"
											value={nicknameDraft}
											maxLength={MAX_NICKNAME_CHARS}
											onChange={(e) => setNicknameDraft(e.target.value)}
											placeholder="Custom nickname..."
											aria-label="Persona nickname"
											className="px-2 py-0.5 rounded border text-xs"
											style={{
												backgroundColor: theme.colors.bgMain,
												borderColor: theme.colors.accent,
												color: theme.colors.textMain,
											}}
											data-testid="crew-dossier-nickname-input"
										/>
										<button
											type="button"
											onClick={handleSaveNickname}
											aria-label="Save nickname"
											className="p-1 rounded"
											style={{
												backgroundColor: theme.colors.accent,
												color: theme.colors.accentForeground,
											}}
										>
											<Check className="w-3 h-3" aria-hidden="true" />
										</button>
										<button
											type="button"
											onClick={() => setEditingNickname(false)}
											aria-label="Cancel nickname edit"
											className="p-1 rounded border"
											style={{
												borderColor: theme.colors.border,
												color: theme.colors.textDim,
											}}
										>
											<X className="w-3 h-3" aria-hidden="true" />
										</button>
									</div>
								)}
								{ledgerBadge === 'FAULT' ? (
									<button
										type="button"
										onClick={() => {
											useCrewStore.getState().setActiveTab('stage');
											useCrewStore.getState().setDossierModalPersonaId(null);
										}}
										className="inline-flex items-center gap-1 text-2xs font-semibold px-2 py-0.5 rounded border cursor-pointer"
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: errorColor,
											color: errorText,
										}}
										title={
											m.openCriticalRisks > 0
												? `${m.openCriticalRisks} open critical risk(s) - click to inspect and resolve on Live Stage`
												: 'Failed verification gate detected - click to inspect on Live Stage'
										}
										data-testid="crew-dossier-ledger-badge"
									>
										<CrewGateLedgerIcon
											badge={ledgerBadge}
											theme={theme}
											colorBlindMode={colorBlindMode}
											className="w-3 h-3"
										/>
										<span>
											{ledgerBadge}
											{m.openCriticalRisks > 0 ? ` (${m.openCriticalRisks} open)` : ''} · Resolve
										</span>
									</button>
								) : (
									<span
										className="inline-flex items-center gap-1 text-2xs font-semibold px-2 py-0.5 rounded border"
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor:
												ledgerBadge === 'BULLETPROOF' ? successColor : theme.colors.border,
											color: ledgerBadge === 'BULLETPROOF' ? successText : theme.colors.textDim,
										}}
										data-testid="crew-dossier-ledger-badge"
									>
										<CrewGateLedgerIcon
											badge={ledgerBadge}
											theme={theme}
											colorBlindMode={colorBlindMode}
											className="w-3 h-3"
										/>
										{ledgerBadge}
									</span>
								)}
							</div>

							<p className="text-xs leading-relaxed" style={{ color: theme.colors.textDim }}>
								{profile.roleSummary}
							</p>

							{/* Quiet metadata strip + collapsible posture editor */}
							<div className="flex flex-wrap items-center gap-2 pt-0.5 text-2xs">
								<span
									className="uppercase tracking-wider font-semibold"
									style={{ color: personaTokens.text }}
								>
									{profile.squad}
								</span>
								<span style={{ color: theme.colors.border }}>·</span>
								<span
									style={{ color: theme.colors.textDim }}
									data-testid="crew-dossier-rigor-badge"
								>
									Rigor:{' '}
									<strong style={{ color: theme.colors.textMain }}>
										{posture?.personaRigorOverrides[profile.id] ??
											posture?.rigor ??
											profile.rigorLevel}
									</strong>
								</span>
								<span style={{ color: theme.colors.border }}>·</span>
								<span
									style={{ color: theme.colors.textDim }}
									data-testid="crew-dossier-autonomy-badge"
								>
									Autonomy:{' '}
									<strong style={{ color: theme.colors.textMain }}>
										{posture?.autonomy ?? autonomyLevel}
									</strong>
								</span>
								<button
									type="button"
									onClick={() => setPostureOpen((prev) => !prev)}
									className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-2xs hover:opacity-80"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
										color: theme.colors.textDim,
									}}
									aria-expanded={postureOpen}
									data-testid="crew-dossier-posture-toggle"
								>
									<SlidersHorizontal className="w-2.5 h-2.5" aria-hidden="true" />
									Tune
									{postureOpen ? (
										<ChevronDown className="w-2.5 h-2.5" aria-hidden="true" />
									) : (
										<ChevronRight className="w-2.5 h-2.5" aria-hidden="true" />
									)}
								</button>
							</div>
						</div>
					</div>

					{/* Right-side Alter-Ego switcher & Quick actions */}
					<div className="flex flex-col items-end gap-2">
						{profile.alterEgos.length > 1 && onRosterAction && (
							<SegmentedControl<string>
								value={profile.activeAlterEgoId ?? profile.alterEgos[0].id}
								onChange={(alterEgoId) =>
									void onRosterAction({
										action: 'setAlterEgo',
										personaId: profile.id,
										alterEgoId,
									})
								}
								theme={theme}
								ariaLabel="Alter-ego selector"
								testId="crew-dossier-alter-ego"
								options={profile.alterEgos.map((ae) => ({
									value: ae.id,
									label: ae.name,
								}))}
							/>
						)}

						<div className="flex flex-wrap items-center gap-1.5">
							{onRosterAction && (
								<button
									type="button"
									onClick={() =>
										void onRosterAction({
											action: profile.hired ? 'bench' : 'hire',
											personaId: profile.id,
										})
									}
									className="inline-flex items-center gap-1 px-2.5 py-1 rounded border text-xs font-medium"
									style={{
										backgroundColor: profile.hired ? theme.colors.bgActivity : theme.colors.accent,
										borderColor: profile.hired ? theme.colors.border : theme.colors.accent,
										color: profile.hired ? theme.colors.textMain : theme.colors.accentForeground,
									}}
									data-testid="crew-dossier-hire-toggle"
								>
									{profile.hired ? (
										<>
											<UserMinus className="w-3.5 h-3.5" aria-hidden="true" />
											Bench
										</>
									) : (
										<>
											<UserPlus className="w-3.5 h-3.5" aria-hidden="true" />
											Hire
										</>
									)}
								</button>
							)}
							{banterEnabled && onTriggerBanter && (
								<>
									<button
										type="button"
										onClick={() => void onTriggerBanter('poke', profile.id)}
										className="inline-flex items-center gap-1 px-2 py-1 rounded border text-xs"
										style={{
											backgroundColor: theme.colors.bgActivity,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
										data-testid="crew-dossier-poke-btn"
									>
										<MessageSquare className="w-3 h-3" aria-hidden="true" />
										Poke
									</button>
									<button
										type="button"
										onClick={() => void onTriggerBanter('roast', profile.id)}
										className="inline-flex items-center gap-1 px-2 py-1 rounded border text-xs"
										style={{
											backgroundColor: theme.colors.bgActivity,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
										data-testid="crew-dossier-roast-btn"
									>
										<Flame className="w-3 h-3" aria-hidden="true" />
										Roast
									</button>
								</>
							)}
						</div>
					</div>
				</div>

				{/* Collapsible Posture & Guardrails Controls */}
				{postureOpen && (
					<div
						className="pt-2.5 border-t"
						style={{ borderColor: theme.colors.border }}
						data-testid="crew-dossier-posture-drawer"
					>
						<CrewPostureControls
							theme={theme}
							colorBlindMode={colorBlindMode}
							posture={posture}
							saving={postureSaving}
							error={postureError}
							variant="compact"
							personaId={profile.id}
							onUpdatePosture={setPosture}
						/>
					</div>
				)}

				{/* Quiet Non-Negotiable Gates line */}
				{profile.gates.length > 0 && (
					<div
						className="flex flex-wrap items-center gap-2 pt-2 border-t text-2xs"
						style={{ borderColor: theme.colors.border }}
					>
						<span
							className="font-semibold uppercase tracking-wide"
							style={{ color: theme.colors.textDim }}
						>
							3 Gates
						</span>
						{profile.gates.map((gate) => (
							<span
								key={gate}
								className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full"
								style={{
									backgroundColor: theme.colors.bgMain,
									color: theme.colors.textMain,
								}}
							>
								<ShieldCheck
									className="w-3 h-3 shrink-0"
									style={{ color: successColor }}
									aria-hidden="true"
								/>
								{gate}
							</span>
						))}
					</div>
				)}
			</header>

			{/* Audited KPI Strip (Post #18 Order + Statistical Honesty Badges) */}
			<section
				aria-label="Audited performance KPIs"
				className="space-y-2.5"
				data-testid="crew-dossier-audited-kpis"
			>
				<div className="flex flex-wrap items-center justify-between gap-2">
					<h2
						className="text-xs font-semibold uppercase tracking-wide"
						style={{ color: theme.colors.textDim }}
					>
						Audited Performance & Verified Value
					</h2>
					<div className="flex flex-wrap items-center gap-1.5">
						<span
							className="text-2xs px-2 py-0.5 rounded border font-medium"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor:
									m.sampleTier === 'established'
										? successColor
										: m.sampleTier === 'early_signal'
											? warningColor
											: theme.colors.border,
								color:
									m.sampleTier === 'established'
										? successText
										: m.sampleTier === 'early_signal'
											? warningText
											: theme.colors.textDim,
							}}
							data-testid="crew-dossier-sample-tier"
						>
							{sampleTierLabel(m.sampleTier, m.verifiedRunsCount)}
						</span>

						{m.unverifiedRunsCount > 0 && (
							<span
								className="text-2xs px-2 py-0.5 rounded border font-medium tabular-nums"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: theme.colors.border,
									color: theme.colors.textDim,
								}}
								title="Unverified runs count toward activity and token burn, but always produce 0.0 audited VV"
								data-testid="crew-dossier-unverified-runs-pill"
							>
								{m.unverifiedRunsCount} Unverified Run{m.unverifiedRunsCount === 1 ? '' : 's'}
							</span>
						)}

						{showLowPricedCoverageWarning && (
							<span
								className="inline-flex items-center gap-1 text-2xs px-2 py-0.5 rounded border font-medium"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: warningColor,
									color: warningText,
								}}
								title="Fewer than 80% of recorded turns have known USD pricing"
								data-testid="crew-dossier-priced-coverage-pill"
							>
								<AlertTriangle className="w-3 h-3" aria-hidden="true" />
								Priced Coverage: {Math.round(m.pricedTurnCoveragePct!)}% (&lt;80%)
							</span>
						)}

						{showChurnAlarm && (
							<span
								className="inline-flex items-center gap-1 text-2xs px-2 py-0.5 rounded border font-medium"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: errorColor,
									color: errorText,
								}}
								title="INV-LLM-07 retry churn warning: elevated rework rounds or wasted retry tokens"
								data-testid="crew-dossier-churn-warning"
							>
								<AlertTriangle className="w-3 h-3" aria-hidden="true" />
								INV-LLM-07 Churn Alert (
								{m.avgReviewRounds !== null ? `${m.avgReviewRounds.toFixed(2)} avg rounds` : ''}
								{m.retryTokenWastePct !== null
									? ` · ${Math.round(m.retryTokenWastePct)}% retry waste`
									: ''}
								)
							</span>
						)}
					</div>
				</div>

				<ChartErrorBoundary theme={theme} chartName="Audited KPI Strip">
					<StatCardGrid theme={theme} cards={kpiCards} minColumnWidth={170} />
				</ChartErrorBoundary>

				{/* Scope Escape Hatch when agent has 0 runs in current workspace */}
				{m.runsCount === 0 && workspaceScope === 'current' && (
					<div
						className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg border text-xs"
						style={{
							backgroundColor: theme.colors.bgSidebar,
							borderColor: theme.colors.border,
							color: theme.colors.textDim,
						}}
						data-testid="crew-dossier-scope-hint"
					>
						<span>No recorded runs for {profile.displayName} in the active project yet.</span>
						<button
							type="button"
							onClick={() => setWorkspaceScope('all')}
							className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-2xs font-semibold"
							style={{
								backgroundColor: theme.colors.accent,
								color: theme.colors.accentForeground,
							}}
							data-testid="crew-dossier-view-all-projects-btn"
						>
							<Globe className="w-3 h-3" aria-hidden="true" />
							View All Projects
						</button>
					</div>
				)}

				{/* High-Signal Earned Impact Strip (zero-value chips hidden to keep 5s scan crisp) */}
				{earnedImpactItems.length > 0 && (
					<div
						className="flex flex-wrap items-center gap-1.5 px-3 py-2 rounded-lg border text-xs"
						style={{
							backgroundColor: theme.colors.bgSidebar,
							borderColor: theme.colors.border,
						}}
						data-testid="crew-dossier-specialty-counters"
					>
						<span
							className="text-2xs font-semibold uppercase tracking-wide mr-1"
							style={{ color: theme.colors.textDim }}
						>
							Verified Impact
						</span>
						{earnedImpactItems.map((item) => (
							<span
								key={item.label}
								className="text-2xs tabular-nums px-2 py-0.5 rounded-full border"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
							>
								<strong>{item.formatted ?? formatNumber(item.value)}</strong> {item.label}
							</span>
						))}
					</div>
				)}
			</section>

			{/* 5-Horizon Most Important Contribution Spotlight */}
			<CrewHighlightCard
				theme={theme}
				colorBlindMode={colorBlindMode}
				personaDisplayName={profile.displayName}
				horizon={horizon}
				onHorizonChange={onHorizonChange}
				windowMode={windowMode}
				onWindowModeChange={onWindowModeChange}
				highlights={dossier.highlights}
				onPinCandidate={
					onRosterAction
						? (h, candidateId) =>
								void onRosterAction({
									action: 'pinHighlight',
									personaId: profile.id,
									horizon: h,
									candidateId,
								})
						: undefined
				}
				onRefreshHighlight={
					onRefreshHighlight ? (h, ai) => onRefreshHighlight(profile.id, h, ai) : undefined
				}
				aiPolishEnabled={aiPolishEnabled}
			/>

			{/* Sleek 2-Column Editorial Breakdown: Work & Value Delivered + Quality & Collaborators */}
			<div className="grid grid-cols-1 lg:grid-cols-12 gap-3.5">
				{/* Left (7 cols): Value Delivered by Project / Effort + optional Trend Chart */}
				<div
					className="lg:col-span-7 rounded-xl border p-4 space-y-3"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
					}}
					data-testid="crew-dossier-work-delivered"
				>
					<div className="flex items-center justify-between gap-2">
						<h3
							className="text-xs font-semibold uppercase tracking-wide"
							style={{ color: theme.colors.textDim }}
						>
							Work &amp; Value Delivered
						</h3>
						<span className="text-2xs tabular-nums" style={{ color: theme.colors.textDim }}>
							{recentEfforts.length} effort{recentEfforts.length === 1 ? '' : 's'}
						</span>
					</div>

					{recentEfforts.length === 0 ? (
						<div className="text-xs py-4" style={{ color: theme.colors.textDim }}>
							No completed or active FlashMob efforts recorded for {profile.displayName} in this
							scope yet.
						</div>
					) : (
						<>
							<ul className="divide-y" style={{ borderColor: theme.colors.border }}>
								{(showAllEfforts ? recentEfforts : recentEfforts.slice(0, 6)).map((effort) => {
									const isVerified = effort.status === 'verified' || effort.status === 'completed';
									return (
										<li
											key={effort.effortId}
											className="py-2 first:pt-0 last:pb-0 flex items-center justify-between gap-3"
											style={{ borderColor: theme.colors.border }}
										>
											<div className="min-w-0 flex-1">
												<div className="flex items-center gap-2 min-w-0">
													<span
														className="text-xs font-semibold truncate"
														style={{ color: theme.colors.textMain }}
														title={sanitizeBoardDisplayText(effort.title)}
													>
														{sanitizeBoardDisplayText(effort.title)}
													</span>
													<span
														className="text-2xs px-1.5 py-0.5 rounded border shrink-0 font-medium"
														style={{
															backgroundColor: theme.colors.bgMain,
															borderColor: isVerified ? successColor : theme.colors.border,
															color: isVerified ? successText : theme.colors.textDim,
														}}
													>
														{isVerified ? 'Verified' : 'In Progress'}
													</span>
												</div>
												<div
													className="text-2xs mt-0.5 flex flex-wrap items-center gap-1.5 tabular-nums"
													style={{ color: theme.colors.textDim }}
												>
													<span>{sanitizeBoardDisplayText(effort.projectName)}</span>
													<span>·</span>
													<span>
														{effort.runs} run{effort.runs === 1 ? '' : 's'}
													</span>
													{effort.tokensTotal > 0 && (
														<>
															<span>·</span>
															<span>{formatTokensCompact(effort.tokensTotal)} tok</span>
														</>
													)}
													{effort.costUsd !== null && (
														<>
															<span>·</span>
															<span>{formatCost(effort.costUsd)}</span>
														</>
													)}
													{effort.lastActiveAtMs > 0 && (
														<>
															<span>·</span>
															<span>{formatRelativeTime(effort.lastActiveAtMs)}</span>
														</>
													)}
												</div>
											</div>
											<div className="text-right shrink-0 tabular-nums">
												<div
													className="text-xs font-semibold"
													style={{
														color:
															effort.vvProduced > 0
																? successText
																: isVerified
																	? theme.colors.textMain
																	: theme.colors.textDim,
													}}
												>
													{effort.vvProduced > 0
														? `${effort.vvProduced.toFixed(1)} VV`
														: isVerified
															? 'Approved'
															: 'Active'}
												</div>
											</div>
										</li>
									);
								})}
							</ul>
							{recentEfforts.length > 6 && (
								<button
									type="button"
									onClick={() => setShowAllEfforts((prev) => !prev)}
									className="text-2xs font-medium hover:underline cursor-pointer"
									style={{ color: accentText }}
									data-testid="crew-dossier-efforts-show-more"
								>
									{showAllEfforts
										? 'Show fewer efforts'
										: `Show all ${recentEfforts.length} efforts (+${recentEfforts.length - 6} more)`}
								</button>
							)}
						</>
					)}

					{chartLabels.length >= 2 && (
						<div
							className="pt-2.5 border-t space-y-1.5"
							style={{ borderColor: theme.colors.border }}
						>
							<div
								className="text-2xs font-semibold uppercase tracking-wide"
								style={{ color: theme.colors.textDim }}
							>
								VV Awarded vs Token Burn (k)
							</div>
							<ChartErrorBoundary theme={theme} chartName="VV vs Token Burn Trend">
								<MultiLineChart
									theme={theme}
									xLabels={chartLabels}
									ariaLabel="VV awarded versus token burn across recent efforts"
									height={130}
									series={[
										{
											key: 'vv',
											label: 'Audited VV',
											color: accentColor,
											values: vvSeriesValues,
										},
										{
											key: 'tokensK',
											label: 'Token Burn (k)',
											color: warningColor,
											values: tokenKSeriesValues,
											dashed: true,
										},
									]}
									testId="crew-dossier-trend-chart"
								/>
							</ChartErrorBoundary>
						</div>
					)}
				</div>

				{/* Right (5 cols): Gate Quality, Turn Speed & Real Collaborators */}
				<div
					className="lg:col-span-5 rounded-xl border p-4 space-y-3.5"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
					}}
				>
					<div className="space-y-2.5">
						<div className="flex items-center justify-between gap-2">
							<h3
								className="text-xs font-semibold uppercase tracking-wide"
								style={{ color: theme.colors.textDim }}
							>
								Gate Quality &amp; Speed
							</h3>
							{m.avgReviewRounds !== null && (
								<span className="text-2xs tabular-nums" style={{ color: theme.colors.textDim }}>
									Avg {m.avgReviewRounds.toFixed(1)} review round
									{m.avgReviewRounds === 1 ? '' : 's'}
								</span>
							)}
						</div>
						<ChartErrorBoundary theme={theme} chartName="First-Pass Gate Split">
							<SuccessFailureWidget
								theme={theme}
								successCount={m.firstPassGatePassedCount}
								failureCount={Math.max(
									0,
									m.firstPassGateEvaluatedCount - m.firstPassGatePassedCount
								)}
								colors={{ success: successColor, failure: errorColor }}
								emptyLabel="No verified gate evaluations yet"
							/>
						</ChartErrorBoundary>

						<div
							className="rounded-lg border px-2.5 py-2 space-y-1 text-xs tabular-nums"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
							}}
							data-testid="crew-dossier-latency"
						>
							<div
								className="flex items-center gap-1.5 text-2xs font-semibold uppercase"
								style={{ color: theme.colors.textDim }}
							>
								<Clock className="w-3 h-3" aria-hidden="true" />
								Turn Latency (n={m.latencyDistribution.sampleCount})
							</div>
							<div className="flex flex-wrap gap-3">
								<span style={{ color: theme.colors.textMain }}>
									p50: <strong>{formatLatencyMs(m.latencyDistribution.p50Ms)}</strong>
								</span>
								<span style={{ color: theme.colors.textMain }}>
									IQR: <strong>{formatLatencyMs(m.latencyDistribution.iqrMs)}</strong>
								</span>
								<span style={{ color: theme.colors.textDim }}>
									p95:{' '}
									<strong>
										{m.latencyDistribution.sampleCount >= 20
											? formatLatencyMs(m.latencyDistribution.p95Ms)
											: 'gated (n<20)'}
									</strong>
								</span>
								{m.cacheHitPct !== null && (
									<span
										style={{ color: theme.colors.textMain }}
										data-testid="crew-dossier-cache-hit"
									>
										Cache Hit: <strong>{Math.round(m.cacheHitPct)}%</strong>
									</span>
								)}
							</div>
						</div>
					</div>

					{/* Real Collaborators (observed from board handoffs & shared runs only) */}
					<div className="pt-2.5 border-t space-y-2" style={{ borderColor: theme.colors.border }}>
						<h3
							className="text-xs font-semibold uppercase tracking-wide"
							style={{ color: theme.colors.textDim }}
						>
							Collaborators
						</h3>
						{teammates.length === 0 ? (
							<div className="text-xs" style={{ color: theme.colors.textDim }}>
								No shared runs or board handoffs recorded in this scope yet.
							</div>
						) : (
							<>
								<table className="w-full text-left border-collapse text-xs">
									<thead>
										<tr className="border-b" style={{ borderColor: theme.colors.border }}>
											<SortableTh
												columnKey="name"
												label="Agent"
												sortKey={sortKey}
												direction={direction}
												onSort={toggleSort}
												theme={theme}
												className="py-1 pr-2"
											/>
											<SortableTh
												columnKey="handoffs"
												label="Shared"
												sortKey={sortKey}
												direction={direction}
												onSort={toggleSort}
												theme={theme}
												align="right"
												className="py-1 px-2"
											/>
											<SortableTh
												columnKey="agreement"
												label="Pass"
												sortKey={sortKey}
												direction={direction}
												onSort={toggleSort}
												theme={theme}
												align="right"
												className="py-1 pl-2"
											/>
										</tr>
									</thead>
									<tbody>
										{(showAllTeammates ? teammates : teammates.slice(0, 5)).map((tm) => (
											<tr
												key={tm.personaId}
												tabIndex={0}
												role="button"
												className="border-b last:border-b-0 cursor-pointer hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
												style={{
													borderColor: theme.colors.border,
													outlineColor: theme.colors.accent,
												}}
												onClick={() => onSelectTeammate?.(tm.personaId)}
												onKeyDown={(e) => {
													if (e.key === 'Enter' || e.key === ' ') {
														e.preventDefault();
														onSelectTeammate?.(tm.personaId);
													}
												}}
											>
												<td
													className="py-1.5 pr-2 font-medium"
													style={{ color: theme.colors.textMain }}
												>
													<span className="inline-flex items-center gap-1.5">
														<CrewAvatar
															profile={{
																id: tm.personaId,
																displayName: tm.name,
																squad: tm.squad,
																avatarDataUrl: tm.avatarDataUrl,
															}}
															theme={theme}
															colorBlindMode={colorBlindMode}
															size={18}
														/>
														<span className="truncate">{tm.name}</span>
													</span>
												</td>
												<td
													className="py-1.5 px-2 text-right tabular-nums"
													style={{ color: theme.colors.textDim }}
												>
													{tm.handoffs}
												</td>
												<td
													className="py-1.5 pl-2 text-right tabular-nums"
													style={{ color: theme.colors.textDim }}
												>
													{tm.agreement !== null ? `${tm.agreement}%` : '--'}
												</td>
											</tr>
										))}
									</tbody>
								</table>
								{teammates.length > 5 && (
									<button
										type="button"
										onClick={() => setShowAllTeammates((prev) => !prev)}
										className="text-2xs font-medium hover:underline cursor-pointer"
										style={{ color: accentText }}
										data-testid="crew-dossier-teammates-show-more"
									>
										{showAllTeammates
											? 'Show fewer collaborators'
											: `Show all ${teammates.length} collaborators (+${teammates.length - 5} more)`}
									</button>
								)}
							</>
						)}
					</div>
				</div>
			</div>

			{/* Evidence-Grounded Trophy Case (strictly audited Tier A receipts; above Non-VV wall) */}
			<CrewTrophyCase
				theme={theme}
				colorBlindMode={colorBlindMode}
				trophyCase={resolvedTrophyCase}
				loading={trophyLoading}
				onInspectReceipt={onInspectTrophyReceipt}
			/>

			{/* INV-CREW-FUN-01 STRICTLY SEPARATED NON-VV SECTION */}
			<section
				aria-label="Manager Kudos and Watercooler Stats (Non-VV)"
				className="rounded-lg border p-3.5 space-y-2.5"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
					borderStyle: 'dashed',
				}}
				data-testid="crew-dossier-social-non-vv"
			>
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex items-center gap-2">
						<HeartHandshake
							className="w-4 h-4 shrink-0"
							style={{ color: theme.colors.accent }}
							aria-hidden="true"
						/>
						<h3
							className="text-xs font-semibold uppercase tracking-wide"
							style={{ color: theme.colors.textMain }}
						>
							Manager Kudos & Watercooler Stats (Non-VV)
						</h3>
						<span
							className="text-2xs px-1.5 py-0.5 rounded border font-medium"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textDim,
							}}
							data-testid="crew-non-vv-firewall-badge"
						>
							Non-VV · Never affects Audited VV or impact rankings
						</span>
					</div>

					{onRosterAction && (
						<button
							type="button"
							onClick={() => setKudosOpen((prev) => !prev)}
							className="inline-flex items-center gap-1 px-2.5 py-1 rounded border text-2xs font-medium"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-dossier-award-kudos-toggle"
						>
							<Sparkles className="w-3 h-3" aria-hidden="true" />
							Award Kudos
						</button>
					)}
				</div>

				<div className="flex flex-wrap items-center gap-3 text-xs tabular-nums">
					<span style={{ color: theme.colors.textMain }}>
						Kudos: <strong>{socialStats.kudosCount}</strong>
					</span>
					<span style={{ color: theme.colors.textMain }}>
						Roasts Survived: <strong>{socialStats.roastsSurvivedCount}</strong>
					</span>
					<span style={{ color: theme.colors.textMain }}>
						Banter Lines: <strong>{socialStats.banterCount}</strong>
					</span>
					{socialStats.managerStamp && (
						<span
							className="px-2 py-0.5 rounded border text-2xs font-semibold"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.accent,
								color: accentText,
							}}
						>
							Stamp: {socialStats.managerStamp.label} (Non-VV)
						</span>
					)}
				</div>

				{kudosOpen && (
					<div
						className="rounded border p-2.5 space-y-2"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.border,
						}}
					>
						<div className="flex flex-wrap items-center gap-2">
							<SegmentedControl<'MVP' | 'Needs Coffee' | 'On Watch' | 'Promoted'>
								value={kudosStamp}
								onChange={setKudosStamp}
								theme={theme}
								ariaLabel="Manager stamp"
								options={[
									{ value: 'MVP', label: 'MVP' },
									{ value: 'Needs Coffee', label: 'Needs Coffee' },
									{ value: 'On Watch', label: 'On Watch' },
									{ value: 'Promoted', label: 'Promoted' },
								]}
							/>
						</div>
						<div className="space-y-1">
							<label
								htmlFor="crew-dossier-kudos-task-select"
								className="block text-2xs"
								style={{ color: theme.colors.textDim }}
							>
								Task / Work Awarded For (reinforces persona memory &amp; reward learning)
							</label>
							<select
								id="crew-dossier-kudos-task-select"
								value={kudosTaskId}
								onChange={(e) => setKudosTaskId(e.target.value)}
								aria-label="Task or work awarded for"
								className="w-full px-2 py-1.5 rounded border text-xs"
								style={{
									backgroundColor: theme.colors.bgSidebar,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
								data-testid="crew-dossier-kudos-task-select"
							>
								<option value="">General feedback (no specific task)</option>
								{dossierTaskOptions.map((opt) => (
									<option key={opt.taskId} value={opt.taskId}>
										{opt.label}
									</option>
								))}
							</select>
						</div>
						<div className="flex items-center gap-2">
							<input
								type="text"
								value={kudosNote}
								onChange={(e) => setKudosNote(e.target.value)}
								placeholder="Short non-VV appreciation note..."
								aria-label="Manager kudos note"
								className="flex-1 px-2.5 py-1.5 rounded border text-xs"
								style={{
									backgroundColor: theme.colors.bgSidebar,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
							/>
							<button
								type="button"
								onClick={() => void handleSubmitKudos()}
								disabled={!kudosNote.trim() || kudosSubmitting}
								className="px-3 py-1.5 rounded text-xs font-medium disabled:opacity-40"
								style={{
									backgroundColor: theme.colors.accent,
									color: theme.colors.accentForeground,
								}}
								data-testid="crew-dossier-kudos-submit-btn"
							>
								{kudosSubmitting ? 'Saving...' : 'Save Kudos'}
							</button>
						</div>
					</div>
				)}

				{kudosFeedback && (
					<div
						className="text-2xs px-2.5 py-1 rounded border"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: kudosFeedbackIsError ? errorColor : theme.colors.border,
							color: kudosFeedbackIsError ? errorText : theme.colors.textDim,
						}}
						role={kudosFeedbackIsError ? 'alert' : 'status'}
						data-testid="crew-dossier-kudos-feedback"
					>
						{kudosFeedback}
					</div>
				)}

				{socialStats.commendations.length > 0 && (
					<>
						<ul className="space-y-1">
							{(showAllCommendations
								? socialStats.commendations
								: socialStats.commendations.slice(0, 5)
							).map((item) => (
								<li
									key={item.commendationId}
									className="flex items-center justify-between gap-2 text-xs px-2.5 py-1.5 rounded border"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
									}}
								>
									<div className="min-w-0 flex-1 space-y-0.5">
										<div style={{ color: theme.colors.textMain }}>
											{sanitizeBoardDisplayText(item.note)}
										</div>
										{(item.taskTitle || item.reinforcement) && (
											<div className="flex flex-wrap items-center gap-1.5 text-2xs">
												{item.taskTitle && (
													<span
														className="px-1.5 py-0.5 rounded border"
														style={{
															backgroundColor: theme.colors.bgSidebar,
															borderColor: theme.colors.border,
															color: theme.colors.textDim,
														}}
													>
														{`Task: ${sanitizeBoardDisplayText(item.taskTitle)}`}
													</span>
												)}
												{item.reinforcement && (
													<span
														className="px-1.5 py-0.5 rounded border font-mono"
														style={{
															backgroundColor: theme.colors.bgSidebar,
															borderColor:
																item.reinforcement.status === 'recorded'
																	? theme.colors.accent
																	: theme.colors.border,
															color:
																item.reinforcement.status === 'recorded'
																	? accentText
																	: theme.colors.textDim,
														}}
													>
														{item.reinforcement.status === 'recorded'
															? item.reinforcement.grpoDelta !== null
																? `Feedback signal ${item.reinforcement.grpoDelta >= 0 ? '+' : ''}${item.reinforcement.grpoDelta.toFixed(2)} -> ${item.reinforcement.bucket ?? 'memory'}`
																: `Crew Memory (${item.reinforcement.bucket ?? 'pinned'})`
															: 'Local only'}
													</span>
												)}
											</div>
										)}
									</div>
									<span
										className="text-2xs tabular-nums shrink-0"
										style={{ color: theme.colors.textDim }}
									>
										{formatRelativeTime(item.createdAtMs)}
									</span>
								</li>
							))}
						</ul>
						{socialStats.commendations.length > 5 && (
							<button
								type="button"
								onClick={() => setShowAllCommendations((prev) => !prev)}
								className="text-2xs font-medium hover:underline cursor-pointer"
								style={{ color: accentText }}
								data-testid="crew-dossier-commendations-show-more"
							>
								{showAllCommendations
									? 'Show fewer commendations'
									: `Show all ${socialStats.commendations.length} commendations (+${socialStats.commendations.length - 5} more)`}
							</button>
						)}
					</>
				)}
			</section>
		</div>
	);
}

/** Stacked detail sub-modal wrapper (`MODAL_PRIORITIES.CREW_DOSSIER_DETAIL = 549`). */
export function CrewDossierModal({
	isOpen,
	onClose,
	...props
}: CrewDossierViewProps & { isOpen: boolean; onClose: () => void }) {
	if (!isOpen) return null;
	return (
		<Modal
			theme={props.theme}
			title={
				props.dossier ? `Agent Dossier: ${props.dossier.profile.displayName}` : 'Agent Dossier'
			}
			priority={MODAL_PRIORITIES.CREW_DOSSIER_DETAIL}
			onClose={onClose}
			showCloseButton={false}
			headerActions={<EscCloseButton theme={props.theme} onClose={onClose} />}
			width={920}
			maxWidthCss="90vw"
			maxHeight="86vh"
			contentClassName="flex-1 min-h-0 overflow-hidden"
			testId="crew-dossier-detail-modal"
			portal
		>
			<CrewDossierView {...props} isModal />
		</Modal>
	);
}
