/**
 * The hamburger that brings the Left Bar back when nothing else can.
 *
 * It shows when the Left Bar is fully hidden, and on a phone whenever the
 * drawer is closed: the 64px collapsed strip that carries the opener on a
 * desktop is hidden there. Every header that can be the top row of the window
 * needs it, or a phone user who lands on that view has no way out of it.
 *
 * `useShowSidebarOpener()` is exported for a header that lays itself out around
 * the button. The button checks it too, so a caller can render it bare.
 */

import React from 'react';
import { Menu } from 'lucide-react';
import type { Theme } from '../../types';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { useUIStore } from '../../stores/uiStore';

export function useShowSidebarOpener(): boolean {
	const hidden = useUIStore((s) => s.leftSidebarHidden);
	const open = useUIStore((s) => s.leftSidebarOpen);
	const isPhone = usePhoneLayout();
	return hidden || (isPhone && !open);
}

export function SidebarOpenerButton({ theme }: { theme: Theme }): JSX.Element | null {
	if (!useShowSidebarOpener()) return null;
	return (
		<button
			type="button"
			onClick={() => {
				useUIStore.getState().setLeftSidebarHidden(false);
				useUIStore.getState().setLeftSidebarOpen(true);
			}}
			className="shrink-0 p-1 rounded hover:bg-white/5 transition-colors"
			style={{ color: theme.colors.textDim }}
			aria-label="Show agents sidebar"
			title="Show sidebar"
		>
			<Menu className="w-4 h-4" />
		</button>
	);
}
