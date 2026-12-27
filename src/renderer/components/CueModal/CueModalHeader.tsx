/**
 * CueModalHeader - Title row + tab row, master toggle, help button, close button.
 *
 * Pure presentational; all state lives in the parent CueModal. React.memo
 * wrapped so shallow-stable props avoid re-render (tab switches and toggles
 * change state; identity of other props stays fixed across renders).
 */

import { memo } from 'react';
import {
	Zap,
	HelpCircle,
	LayoutDashboard,
	GitFork,
	Activity,
	Archive,
	BatteryCharging,
	AlarmClock,
	ListChecks,
	Shield,
} from 'lucide-react';
import type {
	CuePendingEscalationSummary,
	CueWaiverRecord,
} from '../../../shared/cue/policy-contracts';
import type { CueScreenStatus } from '../../../shared/cue/screen-status';
import type { Theme } from '../../types';
import { ToggleSwitchTrack } from '../ui/ToggleSwitch';
import { EscCloseButton } from '../ui/EscCloseButton';
import { CountBadge } from '../ui/CountBadge';
import { MODAL_TAB_CLASS, modalTabStyle } from '../ui/ModalTabStrip';
import { useScrollIntoView } from '../../hooks/ui/useScrollIntoView';
import { readableTextOn, transparentize } from '../../../shared/colorContrast';
import { CUE_COLOR } from '../../../shared/cue-pipeline-types';
import { CueSafetyHeaderPill } from './CueSafetyHeaderPill';

/** Tab ids. Kept in sync with the `cue` entry in `shared/uiSurfaces.ts`, which
 *  is what `maestro-cli open cue --tab <id>` deep-links against.
 *
 *  `pipeline` is the graph canvas. Its id predates the "Pipeline Graph" label
 *  and is deliberately unchanged: saved deep links, `maestro-cli open cue
 *  --tab pipeline`, and the YAML editor's nav button all address it by id. */
export type CueModalTab =
	| 'dashboard'
	| 'scheduled'
	| 'pipeline'
	| 'pipeline-list'
	| 'activity'
	| 'battery'
	| 'backup'
	| 'safety';

const TABS: ReadonlyArray<{
	id: CueModalTab;
	label: string;
	icon: typeof LayoutDashboard;
}> = [
	{ id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
	{ id: 'scheduled', label: 'Scheduled Tasks', icon: AlarmClock },
	{ id: 'pipeline', label: 'Pipeline Graph', icon: GitFork },
	{ id: 'pipeline-list', label: 'Pipeline List', icon: ListChecks },
	{ id: 'activity', label: 'Activity Log', icon: Activity },
	{ id: 'battery', label: 'Battery', icon: BatteryCharging },
	{ id: 'backup', label: 'Backup', icon: Archive },
	{ id: 'safety', label: 'Safety', icon: Shield },
];

/** Tab ids in strip order, the order Cmd/Ctrl+Shift+[ / ] walks them. */
export const CUE_MODAL_TAB_IDS: readonly CueModalTab[] = TABS.map((tab) => tab.id);

export interface CueModalHeaderProps {
	theme: Theme;
	activeTab: CueModalTab;
	setActiveTab: (tab: CueModalTab) => void;
	isEnabled: boolean;
	toggling: boolean;
	handleToggle: () => void;
	onOpenHelp: () => void;
	onClose: () => void;
	/** Optional safety header pill state (omitted in isolated header tests). */
	safetyPresetLabel?: string;
	safetyWaivers?: CueWaiverRecord[];
	safetyEscalations?: CuePendingEscalationSummary[];
	safetyNowMs?: number;
	susFactorFailOpen?: boolean;
	screenStatus?: CueScreenStatus | null;
	onOpenEscalations?: () => void;
	/** Open safety items, shown as a count on the Safety tab. 0 or omitted hides it. */
	safetyAttentionCount?: number;
	/** True when one of the open items is critical (the count turns red). */
	safetyAttentionCritical?: boolean;
}

function CueModalHeaderInner({
	theme,
	activeTab,
	setActiveTab,
	isEnabled,
	toggling,
	handleToggle,
	onOpenHelp,
	onClose,
	safetyPresetLabel,
	safetyWaivers,
	safetyEscalations,
	safetyNowMs,
	susFactorFailOpen,
	screenStatus,
	onOpenEscalations,
	safetyAttentionCount = 0,
	safetyAttentionCritical = false,
}: CueModalHeaderProps) {
	const tabRefs = useScrollIntoView<HTMLButtonElement>(
		true,
		CUE_MODAL_TAB_IDS.indexOf(activeTab),
		TABS.length,
		'auto'
	);
	const pendingEscalationCount = (safetyEscalations ?? []).filter(
		(e) => e.status === 'pending'
	).length;
	const now = safetyNowMs ?? Date.now();
	const activeWaiverCount = (safetyWaivers ?? []).filter(
		(w) => w.revokedAt === null && (w.expiresAt === null || w.expiresAt > now)
	).length;
	const attentionColor = safetyAttentionCritical ? theme.colors.error : theme.colors.warning;
	const badgeFill = transparentize(attentionColor, theme.colors.bgMain, 0.15);
	return (
		<div className="shrink-0">
			{/* Title row */}
			<div
				className="flex items-center justify-between px-5 py-4 border-b"
				style={{ borderColor: theme.colors.border }}
			>
				<div className="flex items-center gap-2">
					<Zap className="w-5 h-5" style={{ color: CUE_COLOR }} />
					<h2 className="text-base font-bold" style={{ color: theme.colors.textMain }}>
						Maestro Cue
					</h2>
					{/* Help button - opens the guide as a layered modal */}
					<button
						onClick={onOpenHelp}
						className="p-1 rounded hover:bg-white/10 transition-colors"
						aria-label="Open help"
						title="About Maestro Cue"
						style={{ color: theme.colors.textDim }}
					>
						<HelpCircle className="w-4 h-4" />
					</button>
				</div>
				<div className="flex items-center gap-3">
					{/* Safety posture / active overrides / pending escalations pill */}
					{safetyPresetLabel !== undefined && (
						<CueSafetyHeaderPill
							theme={theme}
							presetLabel={safetyPresetLabel}
							waivers={safetyWaivers ?? []}
							escalations={safetyEscalations ?? []}
							nowMs={safetyNowMs ?? Date.now()}
							susFactorFailOpen={susFactorFailOpen}
							screenStatus={screenStatus}
							onOpenSafety={() => setActiveTab('safety')}
							onOpenEscalations={onOpenEscalations ?? (() => setActiveTab('safety'))}
						/>
					)}

					{/* Master toggle */}
					<button
						onClick={handleToggle}
						disabled={toggling}
						role="switch"
						aria-checked={isEnabled}
						aria-disabled={toggling || undefined}
						aria-label={isEnabled ? 'Disable Cue' : 'Enable Cue'}
						className="flex items-center gap-2 px-3 py-1.5 rounded-md text-xs font-medium transition-colors disabled:opacity-50"
						style={{
							backgroundColor: isEnabled ? `${theme.colors.accent}20` : theme.colors.bgActivity,
							color: isEnabled ? theme.colors.accent : theme.colors.textDim,
						}}
					>
						<ToggleSwitchTrack
							checked={isEnabled}
							theme={theme}
							size="sm"
							inactiveColor={theme.colors.border}
						/>
						{isEnabled ? 'Enabled' : 'Disabled'}
					</button>

					{/* Close button */}
					<EscCloseButton theme={theme} onClose={onClose} label="Close (Esc)" />
				</div>
			</div>

			{/* Tab row */}
			<div
				role="tablist"
				aria-label="Maestro Cue sections"
				className="cue-tabs flex items-center gap-1 px-4 py-2 border-b overflow-x-auto"
				style={{ borderColor: theme.colors.border }}
			>
				{TABS.map(({ id, label, icon: Icon }, index) => {
					const isActive = activeTab === id;
					return (
						<button
							key={id}
							ref={(button) => {
								tabRefs.current[index] = button;
							}}
							role="tab"
							aria-selected={isActive}
							onClick={() => setActiveTab(id)}
							className={`${MODAL_TAB_CLASS} flex items-center justify-center gap-1.5 px-3 py-1.5 text-sm`}
							style={modalTabStyle(theme.colors, isActive, theme.colors.bgMain)}
						>
							<Icon className="w-3.5 h-3.5 shrink-0" />
							{label}
							{id === 'safety' && safetyAttentionCount > 0 ? (
								<CountBadge
									count={safetyAttentionCount}
									theme={theme}
									label="open safety item"
									max={99}
									className="leading-none"
									style={{
										backgroundColor: badgeFill,
										border: `1px solid ${attentionColor}70`,
										color: readableTextOn(attentionColor, [badgeFill]),
									}}
									data-testid="cue-safety-tab-badge"
								/>
							) : id === 'safety' && (pendingEscalationCount > 0 || activeWaiverCount > 0) ? (
								<span
									className="w-1.5 h-1.5 rounded-full shrink-0"
									style={{
										backgroundColor:
											pendingEscalationCount > 0 ? theme.colors.error : theme.colors.warning,
									}}
									aria-hidden="true"
									data-testid="cue-safety-tab-dot"
								/>
							) : null}
						</button>
					);
				})}
			</div>
		</div>
	);
}

export const CueModalHeader = memo(CueModalHeaderInner);
