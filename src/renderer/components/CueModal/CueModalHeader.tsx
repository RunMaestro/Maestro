/**
 * CueModalHeader - Title row + tab row, master toggle, help button, close button.
 *
 * Pure presentational; all state lives in the parent CueModal. React.memo
 * wrapped so shallow-stable props avoid re-render (tab switches and toggles
 * change state; identity of other props stays fixed across renders).
 */

import { memo } from 'react';
import {
	X,
	Zap,
	HelpCircle,
	LayoutDashboard,
	GitFork,
	Activity,
	Archive,
	AlarmClock,
	ListChecks,
	ShieldCheck,
} from 'lucide-react';
import type { Theme } from '../../types';
import { ToggleSwitchTrack } from '../ui/ToggleSwitch';
import { CUE_COLOR } from '../../../shared/cue-pipeline-types';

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
	| 'backup';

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
	{ id: 'backup', label: 'Backup', icon: Archive },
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
	autoGrantPrivileges?: boolean;
	onToggleAutoGrantPrivileges?: () => void;
	onOpenHelp: () => void;
	onClose: () => void;
}

function CueModalHeaderInner({
	theme,
	activeTab,
	setActiveTab,
	isEnabled,
	toggling,
	handleToggle,
	autoGrantPrivileges = true,
	onToggleAutoGrantPrivileges,
	onOpenHelp,
	onClose,
}: CueModalHeaderProps) {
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
					{/* Automatic privilege-grant cue toggle */}
					{onToggleAutoGrantPrivileges && (
						<button
							onClick={onToggleAutoGrantPrivileges}
							role="switch"
							aria-checked={autoGrantPrivileges}
							aria-label={
								autoGrantPrivileges
									? 'Disable automatic privilege cues'
									: 'Enable automatic privilege cues'
							}
							title="Automatically grant full privileges when a model stops to ask for approval (read-only tabs are always respected)"
							className="flex items-center gap-2 px-3 py-1.5 rounded-md text-xs font-medium transition-colors"
							style={{
								backgroundColor: autoGrantPrivileges
									? `${theme.colors.accent}20`
									: theme.colors.bgActivity,
								color: autoGrantPrivileges ? theme.colors.accent : theme.colors.textDim,
							}}
						>
							<ToggleSwitchTrack
								checked={autoGrantPrivileges}
								theme={theme}
								size="sm"
								inactiveColor={theme.colors.border}
							/>
							<ShieldCheck className="w-3.5 h-3.5" />
							Auto-Grant
						</button>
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
					<button
						onClick={onClose}
						className="p-1.5 rounded-md hover:bg-white/10 transition-colors"
						style={{ color: theme.colors.textDim }}
						aria-label="Close"
						title="Close"
					>
						<X className="w-4 h-4" />
					</button>
				</div>
			</div>

			{/* Tab row */}
			<div
				className="flex items-center gap-1 px-4 py-2 border-b"
				style={{ borderColor: theme.colors.border }}
			>
				{TABS.map(({ id, label, icon: Icon }) => {
					const isActive = activeTab === id;
					return (
						<button
							key={id}
							onClick={() => setActiveTab(id)}
							className={`flex items-center gap-1.5 px-3 py-1.5 rounded text-sm transition-colors ${
								isActive ? 'font-semibold' : ''
							}`}
							style={{
								backgroundColor: isActive ? `${theme.colors.accent}20` : 'transparent',
								color: isActive ? theme.colors.accent : theme.colors.textDim,
							}}
						>
							<Icon className="w-3.5 h-3.5" />
							{label}
						</button>
					);
				})}
			</div>
		</div>
	);
}

export const CueModalHeader = memo(CueModalHeaderInner);
