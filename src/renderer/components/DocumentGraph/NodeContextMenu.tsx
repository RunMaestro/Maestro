/**
 * NodeContextMenu - Right-click context menu for document graph nodes.
 *
 * Provides actions:
 * - Open: Opens the document file or external URL
 * - Copy Path/URL: Copies the file path or URL to clipboard
 * - Focus: Centers the view on the selected node
 */

import { useCallback } from 'react';
import { FileText, ExternalLink, Copy, Focus } from 'lucide-react';
import type { Theme } from '../../types';
import type { GraphNodeData } from './graphDataBuilder';
import { safeClipboardWrite } from '../../utils/clipboard';
import { ContextMenu, ContextMenuDivider, ContextMenuItem } from '../ui/ContextMenu';

export interface NodeContextMenuProps {
	/** X position for the menu */
	x: number;
	/** Y position for the menu */
	y: number;
	/** Current theme */
	theme: Theme;
	/** Node data for the right-clicked node */
	nodeData: GraphNodeData;
	/** Node ID */
	nodeId: string;
	/** Callback to open a document file */
	onOpen: (filePath: string) => void;
	/** Callback to open an external URL */
	onOpenExternal: (url: string) => void;
	/** Callback to focus/center view on a node */
	onFocus: (nodeId: string) => void;
	/** Callback to dismiss the context menu */
	onDismiss: () => void;
}

export function NodeContextMenu({
	x,
	y,
	theme,
	nodeData,
	nodeId,
	onOpen,
	onOpenExternal,
	onFocus,
	onDismiss,
}: NodeContextMenuProps) {
	const isDocument = nodeData.nodeType === 'document';
	const isExternal = nodeData.nodeType === 'external';

	const handleOpen = useCallback(() => {
		if (isDocument) {
			onOpen(nodeData.filePath);
		} else if (isExternal && nodeData.urls.length > 0) {
			onOpenExternal(nodeData.urls[0]);
		}
		onDismiss();
	}, [isDocument, isExternal, nodeData, onOpen, onOpenExternal, onDismiss]);

	const handleCopy = useCallback(async () => {
		if (isDocument) {
			await safeClipboardWrite(nodeData.filePath);
		} else if (isExternal) {
			const textToCopy = nodeData.urls.length > 1 ? nodeData.urls.join('\n') : nodeData.urls[0];
			await safeClipboardWrite(textToCopy);
		}
		onDismiss();
	}, [isDocument, isExternal, nodeData, onDismiss]);

	const handleFocus = useCallback(() => {
		onFocus(nodeId);
		onDismiss();
	}, [nodeId, onFocus, onDismiss]);

	return (
		<ContextMenu x={x} y={y} theme={theme} onDismiss={onDismiss}>
			<ContextMenuItem
				theme={theme}
				icon={
					isDocument ? (
						<FileText className="w-3.5 h-3.5" />
					) : (
						<ExternalLink className="w-3.5 h-3.5" />
					)
				}
				label="Open"
				onClick={handleOpen}
			/>
			<ContextMenuItem
				theme={theme}
				icon={<Copy className="w-3.5 h-3.5" />}
				label={
					isDocument
						? 'Copy Path'
						: isExternal && nodeData.urls.length > 1
							? 'Copy URLs'
							: 'Copy URL'
				}
				onClick={handleCopy}
			/>
			<ContextMenuDivider theme={theme} />
			<ContextMenuItem
				theme={theme}
				icon={<Focus className="w-3.5 h-3.5" />}
				label="Focus"
				onClick={handleFocus}
			/>
		</ContextMenu>
	);
}

export default NodeContextMenu;
