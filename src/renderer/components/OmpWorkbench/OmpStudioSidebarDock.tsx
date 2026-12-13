import { memo } from 'react';
import { Download, Sparkles } from 'lucide-react';
import type { Theme } from '../../types';
import { useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useUIStore } from '../../stores/uiStore';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';

interface OmpStudioSidebarDockProps {
	theme: Theme;
}

/**
 * Quiet bottom-anchored Studio sidebar utilities for the Workbench plugin.
 * Sits cleanly above the sidebar footer via the flex spacer so sparse sidebars
 * have balanced top/bottom visual gravity (Linear/Zed style), while naturally
 * scrolling beneath long thread lists without stealing space.
 */
export const OmpStudioSidebarDock = memo(function OmpStudioSidebarDock({
	theme,
}: OmpStudioSidebarDockProps) {
	const ompWorkbenchEnabled = useSettingsStore((s) => Boolean(s.encoreFeatures.ompWorkbench));
	const scratchpadShortcut = useSettingsStore((s) => s.shortcuts.newScratchpadThread);
	const isPhone = usePhoneLayout();

	if (!ompWorkbenchEnabled) return null;

	const scratchpadHint = scratchpadShortcut?.keys?.length
		? formatShortcutKeys(scratchpadShortcut.keys)
		: '';

	return (
		<div data-studio-sidebar-dock className="mx-3 pt-2.5 pb-1 flex flex-col gap-0.5 shrink-0">
			<div className={isPhone ? 'grid grid-cols-2 gap-1.5' : 'flex flex-col gap-0.5'}>
				<button
					type="button"
					data-studio-sidebar-dock-item
					onClick={() => {
						useUIStore.getState().closeLeftSidebarForNavigation();
						useOmpWorkbenchStore.getState().setImportSessionsOpen(true);
					}}
					className={
						isPhone
							? 'w-full min-h-[40px] px-2.5 py-2 rounded-lg border flex items-center justify-center gap-1.5 text-xs font-medium transition-colors active:bg-[var(--studio-active,var(--bg-hover-wash))]'
							: 'w-full px-2.5 py-1.5 rounded-md flex items-center gap-2 text-xs text-left transition-colors group'
					}
					style={{
						color: isPhone ? theme.colors.textMain : theme.colors.textDim,
						borderColor: isPhone ? theme.colors.border : undefined,
						backgroundColor: isPhone ? `${theme.colors.textMain}06` : undefined,
					}}
					title="Import recent external CLI sessions as Studio threads"
				>
					<Download className="w-3.5 h-3.5 shrink-0 opacity-80 group-hover:opacity-100" />
					<span className="truncate">
						Import{!isPhone && <span data-dock-detail> sessions</span>}
					</span>
				</button>

				<button
					type="button"
					data-studio-sidebar-dock-item
					onClick={() => {
						useUIStore.getState().closeLeftSidebarForNavigation();
						useOmpWorkbenchStore.getState().setScratchpadLauncherOpen(true);
					}}
					className={
						isPhone
							? 'w-full min-h-[40px] px-2.5 py-2 rounded-lg border flex items-center justify-center gap-1.5 text-xs font-medium transition-colors active:bg-[var(--studio-active,var(--bg-hover-wash))]'
							: 'w-full px-2.5 py-1.5 rounded-md flex items-center gap-2 text-xs text-left transition-colors group'
					}
					style={{
						color: isPhone ? theme.colors.textMain : theme.colors.textDim,
						borderColor: isPhone ? theme.colors.border : undefined,
						backgroundColor: isPhone ? `${theme.colors.textMain}06` : undefined,
					}}
					title={
						scratchpadHint
							? `Launch an isolated scratchpad thread (${scratchpadHint})`
							: 'Launch an isolated scratchpad thread'
					}
				>
					<Sparkles className="w-3.5 h-3.5 shrink-0 opacity-80 group-hover:opacity-100" />
					<span className="truncate">Scratchpad</span>
					{!isPhone && scratchpadHint && (
						<span className="text-2xs opacity-75 group-hover:opacity-100 transition-opacity shrink-0">
							{scratchpadHint}
						</span>
					)}
				</button>
			</div>
		</div>
	);
});
