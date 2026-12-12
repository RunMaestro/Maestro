import { Cpu } from 'lucide-react';
import type { OmpWorkbenchSettings } from '../../../../../../shared/ompWorkbench';
import type { Theme } from '../../../../../types';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import { SectionCard } from '../../DisplayTab/components/SectionCard';
import { ToggleSettingRow } from '../../DisplayTab/components/ToggleSettingRow';

interface OmpWorkbenchSectionProps {
	theme: Theme;
	ompWorkbenchSettings: OmpWorkbenchSettings;
	setOmpWorkbenchSettings: (settings: OmpWorkbenchSettings) => Promise<boolean>;
}

/**
 * Granular capability switches for the experimental OMP Workbench plugin.
 * Each toggle defaults on when OMP Workbench is enabled so you can A/B test
 * individual runtime and UX changes independently before shipping them to core.
 */
export function OmpWorkbenchSection({
	theme,
	ompWorkbenchSettings,
	setOmpWorkbenchSettings,
}: OmpWorkbenchSectionProps) {
	const update = (patch: Partial<OmpWorkbenchSettings>) => {
		void setOmpWorkbenchSettings({ ...ompWorkbenchSettings, ...patch });
	};

	return (
		<div data-setting-id="encore-omp-workbench" className="space-y-5 pt-4">
			<div>
				<SettingsSectionHeading
					icon={Cpu}
					description="Toggle individual experimental runtime and UX behaviors. Turning Native Workbench off disables all of these at once."
				>
					Native Workbench Capabilities
				</SettingsSectionHeading>
				<SectionCard theme={theme}>
					<div data-setting-id="encore-omp-workbench-warm-rpc">
						<ToggleSettingRow
							theme={theme}
							title="Persistent warm RPC/ACP sessions & non-destructive Stop"
							description="Keep one warm RPC/ACP process per tab across turns for OMP, Pi, Antigravity, Grok, Qwen, and Factory Droid, sending non-destructive abort/cancel on Stop instead of killing the child."
							checked={ompWorkbenchSettings.warmRpc}
							onChange={(warmRpc) => update({ warmRpc })}
							clickableRow
						/>
					</div>
					<div data-setting-id="encore-omp-workbench-auto-native">
						<ToggleSettingRow
							theme={theme}
							title="Default local Workbench harnesses to native RPC/ACP"
							description="Route local OMP, Pi, Antigravity, Grok, Qwen, and Factory Droid tabs through native RPC/ACP automatically (Claude Code stays on stock CLI/PTY)."
							checked={ompWorkbenchSettings.autoNativeOmp}
							onChange={(autoNativeOmp) => update({ autoNativeOmp })}
							clickableRow
							borderTop
						/>
					</div>
					<div data-setting-id="encore-omp-workbench-lean-wrapper">
						<ToggleSettingRow
							theme={theme}
							title="Lean interactive wrapper"
							description="Skip bulky system-context preambles, post-turn synopsis turns, and full-model tab-naming spawns on interactive turns for Workbench native harnesses (OMP, Pi, Antigravity, Grok, Qwen, Factory Droid)."
							checked={ompWorkbenchSettings.leanInteractiveWrapper}
							onChange={(leanInteractiveWrapper) => update({ leanInteractiveWrapper })}
							clickableRow
							borderTop
						/>
					</div>
					<div data-setting-id="encore-omp-workbench-power-status">
						<ToggleSettingRow
							theme={theme}
							title="Live Workbench status indicators & quick controls"
							description="In Studio, integrates warm status, active PR, cost/cache tooltip, and live job/worker indicators directly into the single header and composer row. In Classic, shows the compact top status strip."
							checked={ompWorkbenchSettings.powerStatusBar}
							onChange={(powerStatusBar) => update({ powerStatusBar })}
							clickableRow
							borderTop
						/>
					</div>
					<div data-setting-id="encore-omp-workbench-editable-todos">
						<ToggleSettingRow
							theme={theme}
							title="Interactive editable live todo HUD"
							description="Add, edit, toggle, reorder, and delete tasks directly in the docked Agent Task List bar and steer changes back to the active tab."
							checked={ompWorkbenchSettings.editableTodos}
							onChange={(editableTodos) => update({ editableTodos })}
							clickableRow
							borderTop
						/>
					</div>
					<div data-setting-id="encore-omp-workbench-delete-guards">
						<ToggleSettingRow
							theme={theme}
							title="Working-directory delete safety guards"
							description="Block trashing home directories, drive/system roots, top-level folders (such as ~/Software), shared directories, or non-worktree folders from agent delete dialogs."
							checked={ompWorkbenchSettings.deletePathGuards}
							onChange={(deletePathGuards) => update({ deletePathGuards })}
							clickableRow
							borderTop
						/>
					</div>
					<div data-setting-id="encore-omp-workbench-large-transcripts">
						<ToggleSettingRow
							theme={theme}
							title="Stream >100 MB OMP transcripts"
							description="Index and stream large marathon OMP JSONL transcripts instead of skipping files over 100 MB."
							checked={ompWorkbenchSettings.largeTranscriptStreaming}
							onChange={(largeTranscriptStreaming) => update({ largeTranscriptStreaming })}
							clickableRow
							borderTop
						/>
					</div>
					<div data-setting-id="encore-omp-workbench-composer-vim">
						<ToggleSettingRow
							theme={theme}
							title="Composer Vim mode (NORMAL / INSERT)"
							description="Optional modal Vim keybindings (Esc, h/j/k/l, w/b/e, 0/$, dd, cc, x, u) inside Maestro's chat composer with a live NORMAL/INSERT indicator in the power status bar."
							checked={ompWorkbenchSettings.composerVimMode}
							onChange={(composerVimMode) => update({ composerVimMode })}
							clickableRow
							borderTop
						/>
					</div>
				</SectionCard>
			</div>
		</div>
	);
}
