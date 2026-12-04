import { AlertTriangle, Camera } from 'lucide-react';
import type { Theme } from '../../../../../types';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import { SectionCard } from '../../DisplayTab/components/SectionCard';
import { ToggleSettingRow } from '../../DisplayTab/components/ToggleSettingRow';

interface AutoRunCheckpointsSectionProps {
	theme: Theme;
	autoRunCheckpointsEnabled: boolean;
	setAutoRunCheckpointsEnabled: (enabled: boolean) => void;
	autoRunCheckpointsIncludeIgnored: boolean;
	setAutoRunCheckpointsIncludeIgnored: (enabled: boolean) => void;
}

/**
 * Auto Run task-boundary checkpoints.
 *
 * Off by default, and the copy says why rather than leaving the user to guess:
 * the payoff only shows up on a long unattended run, so charging every user a
 * snapshot per task would be a cost most of them never collect on.
 *
 * The ignored-files sub-toggle only appears once the feature is on. It is
 * meaningless otherwise, and a control that has no effect is worse than an
 * absent one - it reads as a setting that isn't working.
 */
export function AutoRunCheckpointsSection({
	theme,
	autoRunCheckpointsEnabled,
	setAutoRunCheckpointsEnabled,
	autoRunCheckpointsIncludeIgnored,
	setAutoRunCheckpointsIncludeIgnored,
}: AutoRunCheckpointsSectionProps) {
	return (
		<div data-setting-id="general-autorun-checkpoints">
			<SettingsSectionHeading
				icon={Camera}
				description={
					<>
						Snapshot the working tree after each Auto Run pass that completes a task, so a long
						playbook can be rewound to the end of any such pass. Snapshots are git objects stored
						under
						<span className="font-mono"> refs/maestro/checkpoints</span>, not copies of your files,
						and they never move your branch. Browse and restore them from the branch pill&apos;s
						Checkpoints view or with{' '}
						<span className="font-mono">maestro-cli worktree checkpoint</span>.
					</>
				}
			>
				Auto Run Checkpoints
			</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<ToggleSettingRow
					theme={theme}
					title="Checkpoint at task boundaries"
					description={
						autoRunCheckpointsEnabled
							? 'A checkpoint is taken after each Auto Run pass that completes a task. Tasks ticked in the same pass share one checkpoint. Useful for runs left unattended for hours.'
							: 'Off. Take checkpoints by hand from the branch pill, or turn this on for long unattended runs.'
					}
					checked={autoRunCheckpointsEnabled}
					onChange={setAutoRunCheckpointsEnabled}
					ariaLabel="Checkpoint at task boundaries"
					clickableRow
				/>

				{autoRunCheckpointsEnabled && (
					<ToggleSettingRow
						theme={theme}
						title="Include ignored files"
						description={
							autoRunCheckpointsIncludeIgnored
								? "Checkpoints also capture .gitignore'd files, so a restore brings back your .env and local state."
								: "Checkpoints skip .gitignore'd files. A restore leaves your .env and build output exactly as they are now."
						}
						checked={autoRunCheckpointsIncludeIgnored}
						onChange={setAutoRunCheckpointsIncludeIgnored}
						ariaLabel="Include ignored files in Auto Run checkpoints"
						borderTop
						clickableRow
					/>
				)}

				{autoRunCheckpointsEnabled && autoRunCheckpointsIncludeIgnored && (
					<div className="flex items-start gap-1.5 text-xs" style={{ color: theme.colors.warning }}>
						<AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
						{/* The failure mode is disk, and it arrives weeks later, so it
						    is named here rather than left to be discovered. */}
						<span>
							In a repo that ignores large build output or dependencies, this snapshots all of it on
							every pass. Turn it on when ignored files are real state (a .env, a local database),
							not derivable output.
						</span>
					</div>
				)}
			</SectionCard>
		</div>
	);
}
