import { MousePointerClick } from 'lucide-react';
import type { Theme } from '../../types';
import { useSettingsStore } from '../../stores/settingsStore';
import { shortcutSuffix } from '../ui/ShortcutHint';

interface BrowserDesignModeToggleProps {
	theme: Theme;
	/** Design Mode is on for the tab. */
	on: boolean;
	/** The page can be picked from. Turning Design Mode off never needs it. */
	available: boolean;
	onToggle: () => void;
}

/** The pointer button in a browser tab's address bar that turns Design Mode on and off. */
export function BrowserDesignModeToggle({
	theme,
	on,
	available,
	onToggle,
}: BrowserDesignModeToggleProps) {
	const shortcut = useSettingsStore((s) => s.tabShortcuts.toggleBrowserDesignMode?.keys);
	return (
		<button
			type="button"
			onClick={onToggle}
			disabled={!available && !on}
			aria-pressed={on}
			aria-label="Design Mode"
			className="flex items-center justify-center w-8 h-8 shrink-0 rounded transition-colors disabled:opacity-40"
			style={{
				color: on ? theme.colors.accent : theme.colors.textDim,
				backgroundColor: on
					? `color-mix(in srgb, ${theme.colors.accent} 16%, transparent)`
					: undefined,
			}}
			title={
				on
					? 'Exit Design Mode (Esc)'
					: `Design Mode: pick an element and send it to the agent${shortcutSuffix(shortcut)}`
			}
			data-testid="browser-tab-design-mode-toggle"
		>
			<MousePointerClick className="w-4 h-4" />
		</button>
	);
}
