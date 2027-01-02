import { FolderSearch } from 'lucide-react';
import { DEFAULT_LOCAL_IGNORE_PATTERNS } from '../../../../../stores/settingsStore';
import { useSettingsValues } from '../../../../../hooks/settings/useSettings';
import { FilePanelSettingsSection } from '../../../FilePanelSettingsSection';
import { IgnorePatternsSection } from '../../../IgnorePatternsSection';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import type { SettingsSectionProps } from '../../../settingsSections';

export function FileIndexingSection({ theme }: SettingsSectionProps) {
	const s = useSettingsValues();
	return (
		<div data-setting-id="display-file-indexing">
			<SettingsSectionHeading icon={FolderSearch}>File Indexing</SettingsSectionHeading>
			<div className="space-y-3">
				<IgnorePatternsSection
					theme={theme}
					data-setting-id="display-file-index-ignore"
					gitignoreSettingId="display-file-index-gitignore"
					title="Local Ignore Patterns"
					description="Configure glob patterns for folders to exclude when indexing local files in the file explorer. Excluding large directories (like .git) reduces memory usage and speeds up file tree loading."
					ignorePatterns={s.localIgnorePatterns}
					onIgnorePatternsChange={s.setLocalIgnorePatterns}
					defaultPatterns={DEFAULT_LOCAL_IGNORE_PATTERNS}
					showHonorGitignore
					honorGitignore={s.localHonorGitignore}
					onHonorGitignoreChange={s.setLocalHonorGitignore}
					onReset={() => s.setLocalHonorGitignore(true)}
					hideEyebrow
				/>
				<FilePanelSettingsSection
					theme={theme}
					maxDepth={s.fileExplorerMaxDepth}
					onMaxDepthChange={s.setFileExplorerMaxDepth}
					maxEntries={s.fileExplorerMaxEntries}
					onMaxEntriesChange={s.setFileExplorerMaxEntries}
					sshReduceEntryCapEnabled={s.sshReduceEntryCapEnabled}
					onSshReduceEntryCapEnabledChange={s.setSshReduceEntryCapEnabled}
					sshReduceEntryCapFraction={s.sshReduceEntryCapFraction}
					onSshReduceEntryCapFractionChange={s.setSshReduceEntryCapFraction}
				/>
			</div>
		</div>
	);
}
