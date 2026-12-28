import { Terminal } from 'lucide-react';
import { useSettingsValues } from '../../../../../hooks/settings/useSettings';
import { SectionCard } from '../../../primitives';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import type { SettingsSectionProps } from '../../../settingsSections';

export function GitHubCliSection({ theme }: SettingsSectionProps) {
	const { ghPath, setGhPath } = useSettingsValues();
	return (
		<div data-setting-id="general-gh-path">
			<SettingsSectionHeading icon={Terminal}>GitHub CLI (gh) Path</SettingsSectionHeading>
			<SectionCard theme={theme} className="">
				<div className="block text-xs opacity-70 mb-1">Custom Path (optional)</div>
				<div className="flex gap-2">
					<input
						type="text"
						value={ghPath}
						onChange={(e) => setGhPath(e.target.value)}
						placeholder="/opt/homebrew/bin/gh"
						className="flex-1 p-1.5 rounded border bg-transparent outline-none text-xs font-mono"
						style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
					/>
					{ghPath && (
						<button
							onClick={() => setGhPath('')}
							className="px-2 py-1 rounded text-xs"
							style={{
								backgroundColor: theme.colors.bgActivity,
								color: theme.colors.textDim,
							}}
						>
							Clear
						</button>
					)}
				</div>
				<p className="text-xs opacity-70 mt-2">
					Specify the full path to the{' '}
					<code
						className="px-1 py-0.5 rounded"
						style={{ backgroundColor: theme.colors.bgActivity }}
					>
						gh
					</code>{' '}
					binary if it&apos;s not in your PATH. Used for Auto Run worktree features.
				</p>
			</SectionCard>
		</div>
	);
}
