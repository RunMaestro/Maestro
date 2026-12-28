import React from 'react';
import { AlertCircle, RotateCw } from 'lucide-react';
import { Spinner } from '../ui/Spinner';
import type { FilePreviewTab, Theme } from '../../types';

/**
 * True when a file preview tab cannot safely render `<FilePreview>` because its
 * content is still being loaded, failed to load, or is evicted awaiting re-read.
 */
export function isFileTabLoadBlocked(
	tab:
		| Pick<FilePreviewTab, 'isLoading' | 'loadError' | 'contentEvicted' | 'editContent' | 'content'>
		| null
		| undefined
): boolean {
	if (!tab) return false;
	if (tab.isLoading) return true;
	if (tab.loadError) return true;
	return tab.contentEvicted === true && tab.editContent === undefined && tab.content === '';
}

interface FileTabLoadStateViewProps {
	tab: Pick<FilePreviewTab, 'name' | 'extension' | 'isLoading' | 'loadError'>;
	theme: Theme;
	onRetry?: () => void;
	onClose?: () => void;
}

export const FileTabLoadStateView: React.FC<FileTabLoadStateViewProps> = ({
	tab,
	theme,
	onRetry,
	onClose,
}) => {
	const fileName = `${tab.name}${tab.extension}`;

	if (tab.loadError && !tab.isLoading) {
		return (
			<div
				className="flex-1 flex items-center justify-center p-6"
				style={{ backgroundColor: theme.colors.bgMain }}
				role="alert"
				data-testid="file-tab-load-error"
			>
				<div
					className="flex flex-col items-center gap-3 max-w-md text-center rounded-lg border px-6 py-5"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
					}}
				>
					<AlertCircle className="w-7 h-7" style={{ color: theme.colors.error }} />
					<div className="space-y-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Could not load {fileName}
						</div>
						<div className="text-xs break-words" style={{ color: theme.colors.textDim }}>
							{tab.loadError}
						</div>
					</div>
					<div className="flex items-center gap-2 pt-1">
						{onRetry && (
							<button
								type="button"
								onClick={onRetry}
								className="inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-medium cursor-pointer"
								style={{
									backgroundColor: theme.colors.accent,
									color: theme.colors.accentForeground,
								}}
							>
								<RotateCw className="w-3.5 h-3.5" />
								Retry
							</button>
						)}
						{onClose && (
							<button
								type="button"
								onClick={onClose}
								className="inline-flex items-center rounded border px-3 py-1.5 text-xs font-medium cursor-pointer"
								style={{
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
							>
								Close Tab
							</button>
						)}
					</div>
				</div>
			</div>
		);
	}

	return (
		<div
			className="flex-1 flex items-center justify-center"
			style={{ backgroundColor: theme.colors.bgMain }}
			data-testid="file-tab-loading"
		>
			<div className="flex flex-col items-center gap-3">
				<Spinner size={32} color={theme.colors.accent} />
				<div className="text-center">
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						Loading {fileName}
					</div>
					<div className="text-xs mt-1" style={{ color: theme.colors.textDim }}>
						Loading file content...
					</div>
				</div>
			</div>
		</div>
	);
};
