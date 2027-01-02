import { PanelLeft } from 'lucide-react';
import type { ReactNode } from 'react';
import { useSettingsValues } from '../../../../../hooks/settings/useSettings';
import { WorktreePill } from '../../../../ui/WorktreePill';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import { SectionCard, SliderSettingRow, ToggleSettingRow } from '../../../primitives';
import type { SettingsSectionProps } from '../../../settingsSections';

function MonoExample({ children }: { children: ReactNode }) {
	return <span className="font-mono">{children}</span>;
}

export function LeftSidePanelSection({ theme }: SettingsSectionProps) {
	const s = useSettingsValues();
	const maestroCueEnabled = s.encoreFeatures.maestroCue;

	return (
		<div data-setting-id="display-left-side-panel">
			<SettingsSectionHeading icon={PanelLeft}>Left Side Panel</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<ToggleSettingRow
					data-setting-id="display-left-panel-starred-sessions"
					theme={theme}
					title="Show Starred Sessions section"
					description="Display a Starred Sessions section at the top of the left side bar listing every starred AI tab across all agents."
					checked={s.showStarredSessionsSection}
					onChange={s.setShowStarredSessionsSection}
					ariaLabel="Show Starred Sessions section in left side bar"
				/>
				<ToggleSettingRow
					theme={theme}
					data-setting-id="display-left-panel-member-count"
					title="Show group member count"
					description={
						<>
							Display the number of agents in parentheses after each group name in the left side bar
							(e.g. &quot;UNGROUPED AGENTS (24)&quot;).
						</>
					}
					checked={s.showLeftPanelGroupMemberCount}
					onChange={s.setShowLeftPanelGroupMemberCount}
					ariaLabel="Show group member count in left side bar"
					borderTop
				/>
				<ToggleSettingRow
					data-setting-id="display-left-panel-collapsed-initials"
					theme={theme}
					title="Show agent initials when collapsed"
					description={
						<>
							When the left side bar is collapsed, label each agent with two letters from its name
							(e.g. <MonoExample>MR</MonoExample> for Maestro RC), tinted with its status color.
							Letters are picked so no two agents share a label. Turn off to show a plain status
							dot.
						</>
					}
					checked={s.showLeftPanelCollapsedInitials}
					onChange={s.setShowLeftPanelCollapsedInitials}
					ariaLabel="Show agent initials in collapsed left side bar"
					borderTop
				/>
				<SliderSettingRow
					theme={theme}
					data-setting-id="display-left-panel-pills-per-row"
					title="Collapsed group pills per row"
					description="When a group is collapsed, its agents render as a row of activity pills. Pills wrap to a new row once this many are shown, so large groups stay readable instead of condensing into invisible slivers."
					min={5}
					max={50}
					step={5}
					value={s.leftPanelCollapsedPillsPerRow}
					onChange={s.setLeftPanelCollapsedPillsPerRow}
					valueClassName="text-sm font-mono w-8 text-right"
					ariaLabel="Collapsed group pills per row"
					borderTop
				/>
				<ToggleSettingRow
					theme={theme}
					data-setting-id="display-left-panel-location-pills"
					title="Show location pills"
					description="Display the GIT badge next to git repository agents in the left side bar. The LOCAL / REMOTE / HOSTED mode pill always shows. Turn off to simplify the agent rows."
					checked={s.showLeftPanelLocationPills}
					onChange={s.setShowLeftPanelLocationPills}
					ariaLabel="Show location pills in left side bar"
					borderTop
				/>
				<ToggleSettingRow
					theme={theme}
					data-setting-id="display-left-panel-git-indicator"
					title="Show git change indicator"
					description="Display the branch icon and dirty file count next to git repository agents."
					checked={s.showLeftPanelGitIndicator}
					onChange={s.setShowLeftPanelGitIndicator}
					ariaLabel="Show git change indicator in left side bar"
					borderTop
				/>
				{maestroCueEnabled && (
					<ToggleSettingRow
						theme={theme}
						data-setting-id="display-left-panel-cue-indicator"
						title="Show Cue indicator"
						description="Display the lightning-bolt indicator next to agents with active Maestro Cue subscriptions."
						checked={s.showLeftPanelCueIndicator}
						onChange={s.setShowLeftPanelCueIndicator}
						ariaLabel="Show Cue indicator in left side bar"
						borderTop
					/>
				)}
				<ToggleSettingRow
					theme={theme}
					data-setting-id="display-left-panel-startup-indicator"
					title="Show terminal startup-command indicator"
					description={
						<>
							Display the <MonoExample>{'>_'}</MonoExample> glyph next to agents that have at least
							one terminal tab with a saved startup command.
						</>
					}
					checked={s.showLeftPanelStartupCommandIndicator}
					onChange={s.setShowLeftPanelStartupCommandIndicator}
					ariaLabel="Show terminal startup-command indicator in left side bar"
					borderTop
				/>
				<ToggleSettingRow
					theme={theme}
					data-setting-id="display-left-panel-group-label"
					title="Show group label on bookmarked agents"
					description={
						<>
							Display the group badge (e.g. <MonoExample>CCS</MonoExample>) next to bookmarked
							agents. Turn off to hide the group pill entirely.
						</>
					}
					checked={s.showGroupLabelInBookmarks}
					onChange={s.setShowGroupLabelInBookmarks}
					ariaLabel="Show group label on bookmarked agents in left side bar"
					borderTop
				/>
				<ToggleSettingRow
					theme={theme}
					data-setting-id="display-left-panel-full-group-label"
					title="Show full group label on bookmarked agents"
					description={
						<>
							Display the full group name (e.g. <MonoExample>[2] CASE/CONTENT-SYSTEM</MonoExample>)
							instead of the abbreviated badge (e.g. <MonoExample>CCS</MonoExample>) next to
							bookmarked agents. Long names are truncated with the full value on hover.
						</>
					}
					checked={s.showFullGroupLabelInBookmarks}
					onChange={s.setShowFullGroupLabelInBookmarks}
					ariaLabel="Show full group label on bookmarked agents in left side bar"
					disabled={!s.showGroupLabelInBookmarks}
					className={`pt-2 pl-4 transition-opacity ${
						s.showGroupLabelInBookmarks ? '' : 'opacity-40'
					}`}
				/>
				<ToggleSettingRow
					theme={theme}
					data-setting-id="display-left-panel-worktree-pill"
					title={
						<span className="flex items-center gap-2">
							Show <WorktreePill theme={theme} /> pill in subagent list
						</span>
					}
					description="Display the worktree badge next to worktree child agents in the left panel."
					checked={s.showWorktreePill}
					onChange={s.setShowWorktreePill}
					ariaLabel="Show worktree pill in left panel agent list"
					borderTop
				/>
				<ToggleSettingRow
					theme={theme}
					data-setting-id="display-left-panel-worktree-branch"
					title="Show worktree branch name in subagent list"
					description="Display the worktree branch name beneath the agent name in the left panel."
					checked={s.showWorktreeBranchName}
					onChange={s.setShowWorktreeBranchName}
					ariaLabel="Show branch name in left panel agent list"
					borderTop
				/>
				<ToggleSettingRow
					theme={theme}
					data-setting-id="display-left-panel-worktree-provider"
					title="Show provider in subagent list"
					description="Display the provider backing each worktree agent beneath its name in the left panel."
					checked={s.showWorktreeProvider}
					onChange={s.setShowWorktreeProvider}
					ariaLabel="Show provider in left panel agent list"
					borderTop
					clickableRow
				/>
			</SectionCard>
		</div>
	);
}
