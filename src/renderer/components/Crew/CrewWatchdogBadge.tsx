/**
 * CrewWatchdogBadge - Non-blocking `[crew-meter]` Burn Anomaly & `INV-LLM-07` Watchdog Pill.
 *
 * Mounted on:
 * - Crew HQ Live Stage (`CrewStageView`)
 * - Persona Dossier (`CrewDossierView`)
 * - Ambient Crew Radio footer ticker (`SidebarActions`)
 *
 * Reconciled against `expansion-board.md` Post #18 & `metrics-expansion-spec.md` Section 3:
 * - Strictly non-blocking (never kills or stops a running agent silently).
 * - Renders `estimatedCostUsd === null` cleanly as `Unpriced model` (NEVER `$0.00`).
 * - Includes an `Inspect` action to view full burn telemetry / `INV-LLM-07` details and
 *   acknowledge/snooze repeat alerts.
 * - Zero hardcoded hex colors and zero raw HTML injection.
 */

import { useEffect, useRef, useState } from 'react';
import { Activity, AlertTriangle, Check, Compass, Flame, Search } from 'lucide-react';
import type { Shortcut, Theme } from '../../types';
import type { CrewBurnAnomalyAlert, CrewLiveMeter } from '../../../shared/crew/types';
import { formatTokensCompact } from '../../../shared/formatters';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { useModalStore } from '../../stores/modalStore';
import { useCrewStore } from '../../stores/crewStore';
import { CornerDot } from '../ui/CornerDot';
import {
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	sanitizeBoardDisplayText,
} from './crewTheme';

export interface CrewWatchdogBadgeProps {
	theme: Theme;
	colorBlindMode: boolean;
	meters: CrewLiveMeter[];
	alerts: CrewBurnAnomalyAlert[];
	/** Optional filter to a single persona (used inside CrewDossierView). */
	personaId?: string;
	/** Compact mode for the Ambient Crew Radio footer ticker. */
	compact?: boolean;
	onInspect?: (alert: CrewBurnAnomalyAlert | null) => void;
	onAcknowledge?: (alert: CrewBurnAnomalyAlert) => void;
}

export function formatCrewMeterUsd(estimatedCostUsd: number | null): string {
	if (estimatedCostUsd === null || !Number.isFinite(estimatedCostUsd)) {
		return 'Unpriced model';
	}
	return `~$${estimatedCostUsd.toFixed(2)} (+3T)`;
}

export function CrewWatchdogBadge({
	theme,
	colorBlindMode,
	meters,
	alerts,
	personaId,
	compact = false,
	onInspect,
	onAcknowledge,
}: CrewWatchdogBadgeProps) {
	const [expanded, setExpanded] = useState(false);

	const scopedMeters = personaId ? meters.filter((m) => m.personaId === personaId) : meters;
	const activeAlerts = alerts.filter(
		(a) => !a.acknowledged && (!personaId || a.personaId === personaId)
	);

	// Zero steady-state clutter when neither active meters nor active alerts exist
	if (scopedMeters.length === 0 && activeAlerts.length === 0) {
		return null;
	}

	const topAlert = activeAlerts.find((a) => a.severity === 'critical') ?? activeAlerts[0] ?? null;
	const primaryMeter = topAlert?.meter ?? scopedMeters[0] ?? null;

	const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const warningColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const tone: 'error' | 'warning' | 'accent' =
		topAlert?.severity === 'critical' ? 'error' : topAlert ? 'warning' : 'accent';
	const toneColor =
		tone === 'error' ? errorColor : tone === 'warning' ? warningColor : theme.colors.accent;
	const toneTextColor = getCrewSemanticTextColor(tone, theme, colorBlindMode);

	const costText = primaryMeter
		? formatCrewMeterUsd(primaryMeter.estimatedCostUsd)
		: 'Unpriced model';
	const tokensText = primaryMeter
		? `${formatTokensCompact(primaryMeter.observedBillableTokens)} tok`
		: '0 tok';

	const handleInspectClick = () => {
		if (onInspect) {
			onInspect(topAlert);
		} else {
			setExpanded((prev) => !prev);
		}
	};

	if (compact) {
		return (
			<button
				type="button"
				onClick={handleInspectClick}
				className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-2xs font-mono tabular-nums shrink-0"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: toneColor,
					color: toneTextColor,
				}}
				title={
					topAlert
						? `Crew Watchdog (${topAlert.severity}): ${topAlert.invLlm07Reason ?? topAlert.triggeredRules.join(', ')}`
						: `[crew-meter] ${tokensText} · ${costText}`
				}
				data-testid="crew-watchdog-badge-compact"
			>
				{topAlert ? (
					<Flame className="w-3 h-3 shrink-0" aria-hidden="true" />
				) : (
					<Activity className="w-3 h-3 shrink-0" aria-hidden="true" />
				)}
				<span>{topAlert ? `Watchdog (${activeAlerts.length})` : costText}</span>
			</button>
		);
	}

	return (
		<div className="space-y-1.5" data-testid="crew-watchdog-badge">
			<div
				className="inline-flex flex-wrap items-center gap-2 px-2.5 py-1 rounded-md border text-2xs"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: topAlert ? toneColor : theme.colors.border,
					color: theme.colors.textMain,
				}}
			>
				{topAlert ? (
					<AlertTriangle
						className="w-3.5 h-3.5 shrink-0"
						style={{ color: toneColor }}
						aria-hidden="true"
					/>
				) : (
					<Activity
						className="w-3.5 h-3.5 shrink-0"
						style={{ color: toneColor }}
						aria-hidden="true"
					/>
				)}

				<span className="font-mono font-semibold" style={{ color: toneTextColor }}>
					[crew-meter]
				</span>

				<span className="tabular-nums font-mono" style={{ color: theme.colors.textMain }}>
					{tokensText}
				</span>

				<span
					className="tabular-nums font-mono"
					style={{
						color:
							primaryMeter?.estimatedCostUsd === null
								? theme.colors.textDim
								: theme.colors.textMain,
					}}
					data-testid="crew-meter-cost-label"
				>
					{costText}
				</span>

				{topAlert && (
					<span
						className="font-medium"
						style={{
							color: getCrewSemanticTextColor(
								topAlert.severity === 'critical' ? 'error' : 'warning',
								theme,
								colorBlindMode
							),
						}}
					>
						{topAlert.invLlm07Reason
							? sanitizeBoardDisplayText(topAlert.invLlm07Reason)
							: `${topAlert.personaId}: ${topAlert.triggeredRules.join(', ')}`}
					</span>
				)}

				<button
					type="button"
					onClick={() => {
						setExpanded((prev) => !prev);
						onInspect?.(topAlert);
					}}
					className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border font-medium"
					style={{
						borderColor: theme.colors.border,
						color: getCrewSemanticTextColor('accent', theme, colorBlindMode),
						backgroundColor: theme.colors.bgMain,
					}}
					data-testid="crew-watchdog-inspect-btn"
				>
					<Search className="w-2.5 h-2.5" aria-hidden="true" />
					Inspect
				</button>

				{topAlert && onAcknowledge && (
					<button
						type="button"
						onClick={() => onAcknowledge(topAlert)}
						className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border"
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textDim,
							backgroundColor: theme.colors.bgMain,
						}}
						data-testid="crew-watchdog-ack-btn"
					>
						<Check className="w-2.5 h-2.5" aria-hidden="true" />
						Dismiss
					</button>
				)}
			</div>

			{expanded && primaryMeter && (
				<div
					className="rounded border p-2.5 text-2xs space-y-1"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: theme.colors.border,
						color: theme.colors.textDim,
					}}
					data-testid="crew-watchdog-inspect-panel"
				>
					<div className="font-medium" style={{ color: theme.colors.textMain }}>
						Live Meter Details ({primaryMeter.personaId} · {primaryMeter.runOrSliceKey})
					</div>
					<div className="font-mono tabular-nums">
						Turns: {primaryMeter.kTurns} | Observed:{' '}
						{primaryMeter.observedBillableTokens.toLocaleString()} billable tok | Projected +3T:{' '}
						{primaryMeter.projectedNext3TurnsBillable.toLocaleString()} tok | Pricing:{' '}
						{primaryMeter.pricingStatus === 'priced' ? costText : 'Unpriced model'}
					</div>
					{topAlert && (
						<div className="font-mono tabular-nums">
							Severity: {topAlert.severity} | Baseline n={topAlert.baselineN} | Attempts:{' '}
							{topAlert.attemptCount}
							{topAlert.iqrThresholdBillable !== null
								? ` | IQR threshold: ${Math.round(topAlert.iqrThresholdBillable).toLocaleString()} tok`
								: ''}
						</div>
					)}
				</div>
			)}
		</div>
	);
}

export interface CrewSidebarFooterSlotProps {
	theme: Theme;
	colorBlindMode: boolean;
	shortcuts: Record<string, Shortcut>;
}

/**
 * Lazy-loaded sidebar footer chip + compact Watchdog pill mounted ONLY when
 * `encoreFeatures.crew === true` so `SidebarActions` has zero Crew subscriptions when disabled.
 */
export function CrewSidebarFooterSlot({
	theme,
	colorBlindMode,
	shortcuts,
}: CrewSidebarFooterSlotProps) {
	const crewSettingsLoaded = useCrewStore((s) => s.settings !== null);
	const crewShowFooterChip = useCrewStore((s) => s.settings?.showLiveStatusBarChip ?? true);
	const crewActiveTaskCount = useCrewStore((s) => s.status?.activeTaskCount ?? 0);
	const crewHasBlockedTask = useCrewStore((s) =>
		s.tasks.some((t) => t.status === 'blocked' || t.status === 'failed')
	);
	const crewMeterSnapshot = useCrewStore((s) => s.meterSnapshot);
	const startupBootstrappedRef = useRef(false);

	useEffect(() => {
		if (crewSettingsLoaded || startupBootstrappedRef.current) return;
		startupBootstrappedRef.current = true;
		void (async () => {
			const store = useCrewStore.getState();
			await store.loadSettings();
			const latest = useCrewStore.getState();
			if (latest.settings?.showLiveStatusBarChip === false) return;
			void latest.loadStatus();
			void latest.loadMeter();
		})();
	}, [crewSettingsLoaded]);

	if (!crewShowFooterChip) return null;

	const crewShortcutLabel = shortcuts.openCrew?.keys?.length
		? ` (${formatShortcutKeys(shortcuts.openCrew.keys)})`
		: '';

	return (
		<div className="flex items-center gap-1 shrink-0">
			{crewMeterSnapshot && (
				<CrewWatchdogBadge
					theme={theme}
					colorBlindMode={colorBlindMode}
					meters={crewMeterSnapshot.meters}
					alerts={crewMeterSnapshot.alerts}
					compact
					onInspect={() => {
						useCrewStore.getState().setActiveTab('stage');
						useModalStore.getState().openModal('crewHq');
					}}
				/>
			)}
			<button
				type="button"
				onClick={() => useModalStore.getState().openModal('crewHq')}
				data-testid="sidebar-footer-crew-trigger"
				className="relative flex items-center justify-center p-2 rounded transition-colors w-8 h-8 shrink-0 hover:bg-white/5"
				style={{ color: theme.colors.textDim }}
				title={
					crewActiveTaskCount > 0
						? `Crew HQ (${crewActiveTaskCount} active)${crewShortcutLabel}`
						: `Open Crew HQ${crewShortcutLabel}`
				}
				aria-label="Open Crew HQ"
			>
				<Compass className="w-4 h-4" />
				{crewActiveTaskCount > 0 && (
					<CornerDot
						color={crewHasBlockedTask ? theme.colors.error : theme.colors.warning}
						size="md"
						ringColor={theme.colors.bgSidebar}
						title={crewHasBlockedTask ? 'Crew task blocked' : 'Crew FlashMob running'}
					/>
				)}
			</button>
		</div>
	);
}
