import { Folder } from 'lucide-react';
import type { Theme } from '../../../../../types';
import { DEFAULT_WORKING_FOLDER } from '../../../../../../shared/quickAgentDefaults';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import { SectionCard } from '../../DisplayTab/components/SectionCard';

interface DefaultWorkingFolderSectionProps {
	theme: Theme;
	defaultWorkingFolder: string;
	setDefaultWorkingFolder: (folder: string) => void;
}

export function DefaultWorkingFolderSection({
	theme,
	defaultWorkingFolder,
	setDefaultWorkingFolder,
}: DefaultWorkingFolderSectionProps) {
	const handleBrowse = async () => {
		const folder = await window.maestro.dialog.selectFolder();
		if (folder) {
			setDefaultWorkingFolder(folder);
		}
	};

	return (
		<div data-setting-id="general-default-working-folder">
			<SettingsSectionHeading icon={Folder}>Default Working Folder</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<div className="space-y-2">
					<div className="flex gap-2">
						<input
							type="text"
							value={defaultWorkingFolder}
							onChange={(e) => setDefaultWorkingFolder(e.target.value)}
							placeholder={DEFAULT_WORKING_FOLDER}
							aria-label="Default Working Folder"
							className="flex-1 p-1.5 rounded border bg-transparent outline-none text-xs font-mono"
							style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
						/>
						<button
							type="button"
							onClick={handleBrowse}
							className="px-2.5 py-1.5 rounded border text-xs transition-colors row-hover"
							style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
						>
							Browse
						</button>
						{defaultWorkingFolder !== DEFAULT_WORKING_FOLDER && (
							<button
								type="button"
								onClick={() => setDefaultWorkingFolder(DEFAULT_WORKING_FOLDER)}
								className="px-2 py-1.5 rounded text-xs"
								style={{
									backgroundColor: theme.colors.bgActivity,
									color: theme.colors.textDim,
								}}
							>
								Reset
							</button>
						)}
					</div>
					<p className="text-xs" style={{ color: theme.colors.textDim }}>
						New agents automatically create their workspace folder inside this directory unless you
						choose a custom path under Advanced.
					</p>
				</div>
			</SectionCard>
		</div>
	);
}
