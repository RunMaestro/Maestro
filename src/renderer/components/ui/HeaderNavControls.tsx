import React, { memo } from 'react';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import type { Theme } from '../../types';
import { useNavHistoryStore } from '../../stores/navHistoryStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';

interface HeaderNavControlsProps {
	theme: Theme;
}

/**
 * Compact Back / Forward navigation buttons for the window title bar,
 * driven by `useNavHistoryStore` (synced from `useNavigationHistory` and
 * `useSessionNavigation`).
 */
export const HeaderNavControls = memo(function HeaderNavControls({
	theme,
}: HeaderNavControlsProps) {
	const canGoBack = useNavHistoryStore((s) => s.canGoBack);
	const canGoForward = useNavHistoryStore((s) => s.canGoForward);
	const goBack = useNavHistoryStore((s) => s.goBack);
	const goForward = useNavHistoryStore((s) => s.goForward);
	const shortcuts = useSettingsStore((s) => s.shortcuts);

	const backShortcut = shortcuts.navBack?.keys ? formatShortcutKeys(shortcuts.navBack.keys) : '';
	const forwardShortcut = shortcuts.navForward?.keys
		? formatShortcutKeys(shortcuts.navForward.keys)
		: '';

	return (
		<div
			className="flex items-center gap-0.5 shrink-0"
			style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
			data-testid="header-nav-controls"
		>
			<button
				type="button"
				onClick={goBack}
				disabled={!canGoBack}
				className="p-1.5 rounded hover:bg-white/10 transition-colors disabled:opacity-30 disabled:hover:bg-transparent"
				style={{ color: canGoBack ? theme.colors.textMain : theme.colors.textDim }}
				title={backShortcut ? `Navigate Back (${backShortcut})` : 'Navigate Back'}
				aria-label="Navigate Back"
				data-testid="header-nav-back"
			>
				<ArrowLeft className="w-4 h-4" />
			</button>

			<button
				type="button"
				onClick={goForward}
				disabled={!canGoForward}
				className="p-1.5 rounded hover:bg-white/10 transition-colors disabled:opacity-30 disabled:hover:bg-transparent"
				style={{ color: canGoForward ? theme.colors.textMain : theme.colors.textDim }}
				title={forwardShortcut ? `Navigate Forward (${forwardShortcut})` : 'Navigate Forward'}
				aria-label="Navigate Forward"
				data-testid="header-nav-forward"
			>
				<ArrowRight className="w-4 h-4" />
			</button>
		</div>
	);
});
