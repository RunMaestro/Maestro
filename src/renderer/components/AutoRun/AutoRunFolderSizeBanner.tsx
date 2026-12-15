import { memo } from 'react';
import { FolderOpen } from 'lucide-react';
import type { Theme } from '../../types';
import { useBatchStore } from '../../stores/batchStore';
import { describeAutoRunDocumentCap } from '../../../shared/autoRunDocumentLimit';
import { AutoRunNoticeBanner } from './AutoRunNoticeBanner';

export interface AutoRunFolderSizeBannerProps {
	theme: Theme;
	/** Opens the folder picker; omitted hides the button. */
	onChangeFolder?: () => void;
}

/**
 * Warning shown when the Auto Run folder holds more documents than one listing
 * carries (`MAX_AUTO_RUN_DOCUMENTS`). The documents past the cap are not listed,
 * counted, or selectable, so the user needs to know why some are missing and
 * what to do about it. Renders nothing for a folder under the cap.
 */
export const AutoRunFolderSizeBanner = memo(function AutoRunFolderSizeBanner({
	theme,
	onChangeFolder,
}: AutoRunFolderSizeBannerProps) {
	const truncation = useBatchStore((s) => s.documentListTruncation);
	if (!truncation) return null;

	return (
		<AutoRunNoticeBanner
			theme={theme}
			severity="warning"
			title="Auto Run Folder Too Large"
			collapseKey="autoRun.folderSizeBanner.collapsed"
			actions={
				onChangeFolder ? (
					<button
						type="button"
						onClick={onChangeFolder}
						className="flex items-center gap-1.5 px-2 py-1 rounded text-2xs font-medium transition-colors hover:opacity-80"
						style={{
							backgroundColor: theme.colors.accent,
							color: theme.colors.accentForeground,
						}}
						title="Point Auto Run at a different folder"
					>
						<FolderOpen className="w-3 h-3" />
						Change Folder
					</button>
				) : undefined
			}
		>
			{describeAutoRunDocumentCap(truncation)}
		</AutoRunNoticeBanner>
	);
});
