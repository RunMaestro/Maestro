/**
 * LinkContextMenu - Reusable right-click context menu for URLs.
 *
 * Used by MarkdownRenderer (AI chat links) and XTerminal (command terminal links).
 */

import { useCallback } from 'react';
import { Copy, ExternalLink, Globe } from 'lucide-react';
import type { Theme } from '../types';
import { safeClipboardWrite } from '../utils/clipboard';
import { openInMaestroBrowser, openInSystemBrowser } from '../utils/openUrl';
import { isWebUrl, stripUrlRoutingHint } from '../../shared/urlRoutingHint';
import { ContextMenu, ContextMenuItem } from './ui/ContextMenu';
import { contextMenuIconStyle } from './ui/ContextMenuHeader';

export interface LinkContextMenuState {
	x: number;
	y: number;
	url: string;
}

interface LinkContextMenuProps {
	menu: LinkContextMenuState;
	theme: Theme;
	onDismiss: () => void;
}

export function LinkContextMenu({ menu, theme, onDismiss }: LinkContextMenuProps) {
	const handleCopy = useCallback(() => {
		// A routing hint (`maestro+https://`) is an instruction to Maestro, not
		// part of the address: copy what a browser can load.
		safeClipboardWrite(stripUrlRoutingHint(menu.url));
		onDismiss();
	}, [menu.url, onDismiss]);

	const isOpenable = isWebUrl(menu.url) || /^mailto:/.test(menu.url);

	const handleOpenMaestro = useCallback(() => {
		if (isOpenable) openInMaestroBrowser(menu.url);
		onDismiss();
	}, [menu.url, isOpenable, onDismiss]);

	const handleOpenSystem = useCallback(() => {
		if (isOpenable) openInSystemBrowser(menu.url);
		onDismiss();
	}, [menu.url, isOpenable, onDismiss]);

	// Icons in the accent, labels in the main text color: the shared
	// right-click menu look (see ContextMenuHeader).
	const iconStyle = contextMenuIconStyle(theme);

	return (
		<ContextMenu x={menu.x} y={menu.y} theme={theme} onDismiss={onDismiss} minWidth="12.5rem">
			<ContextMenuItem
				theme={theme}
				icon={<Copy className="w-3.5 h-3.5" style={iconStyle} />}
				label="Copy Link"
				onClick={handleCopy}
			/>
			<ContextMenuItem
				theme={theme}
				icon={<Globe className="w-3.5 h-3.5" style={iconStyle} />}
				label="Open in Maestro Browser"
				onClick={handleOpenMaestro}
			/>
			<ContextMenuItem
				theme={theme}
				icon={<ExternalLink className="w-3.5 h-3.5" style={iconStyle} />}
				label="Open in System Browser"
				onClick={handleOpenSystem}
			/>
		</ContextMenu>
	);
}
