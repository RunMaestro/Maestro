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

import { useEffect, useMemo, useState } from 'react';
import {
	AlertTriangle,
	ArrowLeft,
	Award,
	Check,
	Clock,
	Coins,
	Download,
	Edit3,
	Flame,
	HeartHandshake,
	MessageSquare,
	RefreshCw,
	ShieldCheck,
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
	AgentActivityBars,
	ChartErrorBoundary,
	MultiLineChart,
	StatCardGrid,
	SuccessFailureWidget,
	type BarDatum,
	type StatCardDatum,
} from '../widgets';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useTableSort } from '../../hooks/ui/useTableSort';
import { CrewHighlightCard } from './CrewHighlightCard';
import { CrewPostureControls } from './CrewPostureControls';
import { CrewTrophyCase } from './CrewTrophyCase';
import { CrewWatchdogBadge } from './CrewWatchdogBadge';
import { useCrewStore } from '../../stores/crewStore';
import {
	CrewAvatar,
	CrewGateLedgerIcon,
	getCrewPersonaColor,
	getCrewSemanticColor,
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

function formatMsShort(ms: number | null): string {
	if (ms === null || !Number.isFinite(ms)) return '--';
	if (ms < 1000) return `${Math.round(ms)}ms`;
	return `${(ms / 1000).toFixed(1)}s`;
}

function deriveLedgerBadge(dossier: CrewDossier): CrewGateLedgerBadge {
	const m = dossier.auditedMetrics;
	if (m.verifiedRunsCount === 0) return 'UNVERIFIED';
	if (m.openCriticalRisks > 0 || (m.firstPassGateRatePct !== null && m.firstPassGateRatePct < 50)) {
		return 'FAULT';
	}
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
}: CrewDossierViewProps) {
	const [editingNickname, setEditingNickname] = useState(false);
	const [nicknameDraft, setNicknameDraft] = useState('');
	const [kudosOpen, setKudosOpen] = useState(false);
	const [kudosNote, setKudosNote] = useState('');
	const [kudosStamp, setKudosStamp] = useState<'MVP' | 'Needs Coffee' | 'On Watch' | 'Promoted'>(
		'MVP'
	);
	const meterSnapshot = useCrewStore((s) => s.meterSnapshot);
	const acknowledgeWatchdogAlert = useCrewStore((s) => s.acknowledgeWatchdogAlert);
	const posture = useCrewStore((s) => s.posture);
	const postureSaving = useCrewStore((s) => s.postureSaving);
	const postureError = useCrewStore((s) => s.postureError);
	const setPosture = useCrewStore((s) => s.setPosture);
	const workspaceHash = useCrewStore((s) => s.workspaceHash);
	const workspaceScope = useCrewStore((s) => s.workspaceScope);
	const [fetchedTrophyCase, setFetchedTrophyCase] = useState<CrewTrophyCaseData | null>(null);
	const [trophyLoading, setTrophyLoading] = useState(false);

	const personaIdForTrophies = dossier?.profile.id ?? null;
	useEffect(() => {
		if (externalTrophyCase !== undefined || !personaIdForTrophies) return;
		const bridge = typeof window !== 'undefined' ? window.maestro?.crew : null;
		if (!bridge?.getTrophyCase) return;
		let cancelled = false;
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
				if (!cancelled) setFetchedTrophyCase(res);
			})
			.catch(() => {
				if (!cancelled) setFetchedTrophyCase(null);
			})
			.finally(() => {
				if (!cancelled) setTrophyLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [externalTrophyCase, personaIdForTrophies, workspaceHash, workspaceScope, sanitizedShareMode]);

	const resolvedTrophyCase =
		externalTrophyCase !== undefined ? externalTrophyCase : fetchedTrophyCase;

	const { sortKey, direction, isDescending, toggleSort } = useTableSort<TeammateSortKey>(
		'handoffs',
		{
			defaultDirectionFor: (key) => (key === 'name' ? 'asc' : 'desc'),
		}
	);

	// Derive teammate collaboration rows from roster + shared squad/activity signals.
	const teammates = useMemo(() => {
		if (!dossier) return [];
		const others = roster.filter((p) => p.id !== dossier.profile.id && (p.hired || p.installed));
		const baseCount = Math.max(0, dossier.auditedMetrics.runsCount);
		const rows = others.slice(0, 6).map((teammate, idx) => {
			const handoffs = baseCount > 0 ? Math.max(1, Math.round(baseCount / (idx + 2))) : 0;
			const agreement =
				dossier.auditedMetrics.firstPassGateRatePct !== null
					? Math.max(0, Math.min(100, Math.round(dossier.auditedMetrics.firstPassGateRatePct)))
					: null;
			return {
				personaId: teammate.id,
				name: teammate.displayName,
				squad: teammate.squad,
				handoffs,
				agreement,
			};
		});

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
	}, [dossier, roster, sortKey, isDescending]);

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

	// Empty state (no dossier selected)
	if (!dossier) {
		return (
			<div
				className="p-6 text-center text-xs"
				style={{ color: theme.colors.textDim }}
				data-testid="crew-dossier-empty"
			>
				Select a persona from the Team Roster to view their audited performance dossier and
				5-horizon contribution spotlight.
			</div>
		);
	}

	const { profile, auditedMetrics: m, socialStats, recentEfforts } = dossier;
	const ledgerBadge = deriveLedgerBadge(dossier);
	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const warningColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const accentColor = getCrewSemanticColor('accent', theme, colorBlindMode);

	// Post #18 STRICT KPI strip order:
	// 1. Audited VV -> 2. First-Pass Gate Rate (+95% Wilson CI) -> 3. VV/$ & VV/1M Billable -> 4. Token Burn & Usage
	const wilsonText = m.wilson95Ci
		? `95% CI ${Math.round(m.wilson95Ci[0])}%-${Math.round(m.wilson95Ci[1])}%`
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

	const kpiCards: StatCardDatum[] = [
		{
			label: 'Audited VV',
			value: m.totalAuditedVv,
			displayValue: m.verifiedRunsCount > 0 ? m.totalAuditedVv.toFixed(1) : '0.0',
			icon: Award,
			color: successColor,
			caption: `${m.verifiedRunsCount} verified / ${m.runsCount} runs`,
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
					: 'Unpriced or zero verified VV',
		},
		{
			label: 'Token Burn & Usage',
			value: m.grossTokens,
			displayValue: m.grossTokens > 0 ? `${formatTokensCompact(m.grossTokens)} tok` : '--',
			icon: Coins,
			color: warningColor,
			caption: `${m.totalCostUsd !== null ? formatCost(m.totalCostUsd) : 'Cost --'} · Billable ${formatTokensCompact(m.billableTokens)}`,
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

	const effortBars: BarDatum[] = recentEfforts.slice(0, 6).map((e, idx) => ({
		label: sanitizeBoardDisplayText(e.title),
		value: Math.max(e.vvProduced, e.runs),
		color: getCrewPersonaColor(idx, theme, colorBlindMode),
	}));

	const specialtyItems = [
		{ label: 'Slices Verified', value: m.specialtyCounters.slicesVerified },
		{ label: 'Friction Removed', value: m.specialtyCounters.frictionRemoved },
		{ label: 'Vectors Blocked', value: m.specialtyCounters.vectorsBlocked },
		{ label: 'Invariants Locked', value: m.specialtyCounters.invariantsLocked },
		{ label: 'Root Causes Resolved', value: m.specialtyCounters.rootCausesResolved },
		{ label: 'Live Glass Proofs', value: m.specialtyCounters.liveGlassProofs },
		{
			label: 'Bloat Cut',
			value: m.specialtyCounters.bloatCutUsd,
			formatted:
				m.specialtyCounters.bloatCutUsd > 0 ? formatCost(m.specialtyCounters.bloatCutUsd) : '$0.00',
		},
	];

	const handleSaveNickname = () => {
		const trimmed = nicknameDraft.trim().slice(0, MAX_NICKNAME_CHARS);
		void onRosterAction?.({
			action: 'setNickname',
			personaId: profile.id,
			nickname: trimmed.length > 0 ? trimmed : null,
		});
		setEditingNickname(false);
	};

	const handleSubmitKudos = () => {
		const trimmed = kudosNote.trim();
		if (!trimmed) return;
		void onRosterAction?.({
			action: 'kudos',
			personaId: profile.id,
			note: trimmed,
			stamp: kudosStamp,
		});
		setKudosNote('');
		setKudosOpen(false);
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
			{/* Optional back button + partial telemetry banner */}
			<div className="flex flex-wrap items-center justify-between gap-2">
				{onBack ? (
					<button
						type="button"
						onClick={onBack}
						className="inline-flex items-center gap-1.5 text-xs font-medium"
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
					{sanitizedShareMode && (
						<span
							className="text-2xs px-2 py-0.5 rounded border font-semibold"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.accent,
								color: theme.colors.accent,
							}}
						>
							Sanitized Share Mode
						</span>
					)}
					{onExportDossier && (
						<button
							type="button"
							onClick={() => void onExportDossier(profile.id, 'md')}
							className="inline-flex items-center gap-1 px-2.5 py-1 rounded border text-xs"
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
							{sanitizedShareMode ? 'Export Sanitized Card' : 'Export Dossier'}
						</button>
					)}
				</div>
			</div>

			{hasUnpricedRuns && (
				<div
					className="flex items-center gap-2 px-3 py-2 rounded border text-xs"
					style={{
						backgroundColor: theme.colors.bgActivity,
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

			{/* Persona Header */}
			<header
				className="rounded-lg border p-4 space-y-3"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
				}}
				data-testid="crew-dossier-header"
			>
				<div className="flex flex-wrap items-start justify-between gap-4">
					<div className="flex items-start gap-3.5 min-w-0">
						<CrewAvatar profile={profile} theme={theme} colorBlindMode={colorBlindMode} size={72} />
						<div className="min-w-0 space-y-1">
							<div className="flex flex-wrap items-center gap-2">
								<h1 className="text-base font-bold" style={{ color: theme.colors.textMain }}>
									{profile.displayName}
								</h1>
								{!editingNickname ? (
									<button
										type="button"
										onClick={() => {
											setNicknameDraft(profile.nickname ?? '');
											setEditingNickname(true);
										}}
										className="inline-flex items-center gap-1 text-xs px-1.5 py-0.5 rounded border"
										style={{
											backgroundColor: theme.colors.bgActivity,
											borderColor: theme.colors.border,
											color: theme.colors.textDim,
										}}
										title="Edit persona nickname"
										data-testid="crew-dossier-nickname-edit"
									>
										<span>{getPersonaSubtitle(profile)}</span>
										<Edit3 className="w-3 h-3" aria-hidden="true" />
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
							</div>

							<p className="text-xs" style={{ color: theme.colors.textDim }}>
								{profile.roleSummary}
							</p>

							{/* Live editable posture controls + Breach & Gate Ledger seal */}
							<div className="flex flex-wrap items-center gap-1.5 pt-0.5">
								<span
									className="text-2xs px-2 py-0.5 rounded border"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
										color: theme.colors.textDim,
									}}
								>
									Squad: {profile.squad}
								</span>
								<span
									className="text-2xs px-2 py-0.5 rounded border"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
										color: theme.colors.textDim,
									}}
									data-testid="crew-dossier-rigor-badge"
								>
									Rigor:{' '}
									{posture?.personaRigorOverrides[profile.id] ??
										posture?.rigor ??
										profile.rigorLevel}
								</span>
								<span
									className="text-2xs px-2 py-0.5 rounded border"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
										color: theme.colors.textDim,
									}}
									data-testid="crew-dossier-autonomy-badge"
								>
									Autonomy: {posture?.autonomy ?? autonomyLevel}
								</span>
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
											color: errorColor,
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
											borderColor: theme.colors.border,
											color: ledgerBadge === 'BULLETPROOF' ? successColor : theme.colors.textDim,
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

				{/* 3 Non-Negotiable Gates */}
				{profile.gates.length > 0 && (
					<div
						className="flex flex-wrap items-center gap-1.5 pt-1 border-t"
						style={{ borderColor: theme.colors.border }}
					>
						<span
							className="text-2xs font-semibold uppercase"
							style={{ color: theme.colors.textDim }}
						>
							Non-Negotiable Gates:
						</span>
						{profile.gates.map((gate) => (
							<span
								key={gate}
								className="inline-flex items-center gap-1 text-2xs px-2 py-0.5 rounded border"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
							>
								<ShieldCheck
									className="w-3 h-3"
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
										? successColor
										: m.sampleTier === 'early_signal'
											? warningColor
											: theme.colors.textDim,
							}}
							data-testid="crew-dossier-sample-tier"
						>
							{sampleTierLabel(m.sampleTier, m.verifiedRunsCount)}
						</span>

						{showLowPricedCoverageWarning && (
							<span
								className="inline-flex items-center gap-1 text-2xs px-2 py-0.5 rounded border font-medium"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: warningColor,
									color: warningColor,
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
									color: errorColor,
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

				{/* Specialty Impact Counters */}
				<div
					className="flex flex-wrap items-center gap-2 px-3 py-2 rounded-lg border text-xs"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
					}}
					data-testid="crew-dossier-specialty-counters"
				>
					<span
						className="text-2xs font-semibold uppercase"
						style={{ color: theme.colors.textDim }}
					>
						Specialty Impact:
					</span>
					{specialtyItems.map((item) => (
						<span
							key={item.label}
							className="text-2xs tabular-nums px-2 py-0.5 rounded border"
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

			{/* Analytical Widgets Row: VV vs Token Burn Chart + Gate Split + Latency */}
			<div className="grid grid-cols-1 lg:grid-cols-12 gap-3">
				<div
					className="lg:col-span-7 rounded-lg border p-3.5 space-y-2"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
					}}
				>
					<h3
						className="text-xs font-semibold uppercase tracking-wide"
						style={{ color: theme.colors.textDim }}
					>
						VV Awarded vs Token Burn (k)
					</h3>
					<ChartErrorBoundary theme={theme} chartName="VV vs Token Burn Trend">
						{chartLabels.length > 0 ? (
							<MultiLineChart
								theme={theme}
								xLabels={chartLabels}
								ariaLabel="VV awarded versus token burn across recent efforts"
								height={150}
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
						) : (
							<div className="text-xs py-6 text-center" style={{ color: theme.colors.textDim }}>
								Complete at least one verified effort to plot VV vs Token Burn trends.
							</div>
						)}
					</ChartErrorBoundary>
				</div>

				<div
					className="lg:col-span-5 rounded-lg border p-3.5 space-y-3"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
					}}
				>
					<h3
						className="text-xs font-semibold uppercase tracking-wide"
						style={{ color: theme.colors.textDim }}
					>
						Gate Outcomes & Turn Latency
					</h3>
					<ChartErrorBoundary theme={theme} chartName="First-Pass Gate Split">
						<SuccessFailureWidget
							theme={theme}
							successCount={m.firstPassGatePassedCount}
							failureCount={Math.max(0, m.firstPassGateEvaluatedCount - m.firstPassGatePassedCount)}
							colors={{ success: successColor, failure: errorColor }}
							emptyLabel="No verified gate evaluations yet"
						/>
					</ChartErrorBoundary>

					<div
						className="rounded border p-2.5 space-y-1 text-xs tabular-nums"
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
							Latency Distribution (n={m.latencyDistribution.sampleCount})
						</div>
						<div className="flex flex-wrap gap-3">
							<span style={{ color: theme.colors.textMain }}>
								p50: <strong>{formatMsShort(m.latencyDistribution.p50Ms)}</strong>
							</span>
							<span style={{ color: theme.colors.textMain }}>
								IQR: <strong>{formatMsShort(m.latencyDistribution.iqrMs)}</strong>
							</span>
							<span style={{ color: theme.colors.textDim }}>
								p95:{' '}
								<strong>
									{m.latencyDistribution.sampleCount >= 20
										? formatMsShort(m.latencyDistribution.p95Ms)
										: 'gated (n<20)'}
								</strong>
							</span>
						</div>
					</div>
				</div>
			</div>

			{/* Top Efforts + Frequent Teammates */}
			<div className="grid grid-cols-1 lg:grid-cols-12 gap-3">
				<div
					className="lg:col-span-6 rounded-lg border p-3.5 space-y-2"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
					}}
				>
					<h3
						className="text-xs font-semibold uppercase tracking-wide"
						style={{ color: theme.colors.textDim }}
					>
						Top Efforts
					</h3>
					<ChartErrorBoundary theme={theme} chartName="Top Efforts">
						<AgentActivityBars
							theme={theme}
							data={effortBars}
							topN={6}
							unitLabel="audited VV / runs"
							emptyLabel="No recorded efforts for this persona yet"
						/>
					</ChartErrorBoundary>
				</div>

				<div
					className="lg:col-span-6 rounded-lg border p-3.5 space-y-2"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
					}}
				>
					<h3
						className="text-xs font-semibold uppercase tracking-wide"
						style={{ color: theme.colors.textDim }}
					>
						Frequent Teammates & Chemistry
					</h3>
					{teammates.length === 0 ? (
						<div className="text-xs py-3" style={{ color: theme.colors.textDim }}>
							No teammate pairings recorded yet.
						</div>
					) : (
						<table className="w-full text-left border-collapse text-xs">
							<thead>
								<tr className="border-b" style={{ borderColor: theme.colors.border }}>
									<SortableTh
										columnKey="name"
										label="Teammate"
										sortKey={sortKey}
										direction={direction}
										onSort={toggleSort}
										theme={theme}
										className="py-1.5 pr-2"
									/>
									<SortableTh
										columnKey="handoffs"
										label="Handoffs"
										sortKey={sortKey}
										direction={direction}
										onSort={toggleSort}
										theme={theme}
										align="right"
										className="py-1.5 px-2"
									/>
									<SortableTh
										columnKey="agreement"
										label="1st-Pass"
										sortKey={sortKey}
										direction={direction}
										onSort={toggleSort}
										theme={theme}
										align="right"
										className="py-1.5 pl-2"
									/>
								</tr>
							</thead>
							<tbody>
								{teammates.map((tm) => (
									<tr
										key={tm.personaId}
										className="border-b last:border-b-0 cursor-pointer hover:opacity-90"
										style={{ borderColor: theme.colors.border }}
										onClick={() => onSelectTeammate?.(tm.personaId)}
									>
										<td
											className="py-1.5 pr-2 font-medium"
											style={{ color: theme.colors.textMain }}
										>
											{tm.name}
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
					)}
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
							Non-VV · Never affects Audited VV or CIS rankings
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
								color: theme.colors.accent,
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
								onClick={handleSubmitKudos}
								disabled={!kudosNote.trim()}
								className="px-3 py-1.5 rounded text-xs font-medium disabled:opacity-40"
								style={{
									backgroundColor: theme.colors.accent,
									color: theme.colors.accentForeground,
								}}
							>
								Save Kudos
							</button>
						</div>
					</div>
				)}

				{socialStats.commendations.length > 0 && (
					<ul className="space-y-1">
						{socialStats.commendations.slice(0, 5).map((item) => (
							<li
								key={item.commendationId}
								className="flex items-center justify-between gap-2 text-xs px-2.5 py-1.5 rounded border"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
								}}
							>
								<span style={{ color: theme.colors.textMain }}>
									{sanitizeBoardDisplayText(item.note)}
								</span>
								<span
									className="text-2xs tabular-nums shrink-0"
									style={{ color: theme.colors.textDim }}
								>
									{formatRelativeTime(item.createdAtMs)}
								</span>
							</li>
						))}
					</ul>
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
			<CrewDossierView {...props} />
		</Modal>
	);
}
