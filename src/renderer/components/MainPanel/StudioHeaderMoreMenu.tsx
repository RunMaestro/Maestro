import { memo } from 'react';
import { MoreHorizontal } from 'lucide-react';
import type { Theme } from '../../types';
import { useUIStore } from '../../stores/uiStore';

interface StudioHeaderMoreMenuProps {
	theme: Theme;
	sessionId: string;
}

/**
 * Studio only: the title row's "..." button. It opens the same menu as the
 * thread's own row in the Left Bar (`StudioSessionMenu`, which the Left Bar
 * draws), so the two can never list different actions.
 *
 * The button stays a direct child of the header's control row, so it joins the
 * segmented `data-header-tool` group.
 */
export const StudioHeaderMoreMenu = memo(function StudioHeaderMoreMenu({
	theme,
	sessionId,
}: StudioHeaderMoreMenuProps) {
	const open = useUIStore((s) => s.sessionMenu?.anchor !== undefined);
	return (
		<button
			type="button"
			onClick={(e) => {
				const { sessionMenu, setSessionMenu } = useUIStore.getState();
				setSessionMenu(
					sessionMenu?.anchor
						? null
						: { x: 0, y: 0, sessionId, anchor: e.currentTarget, fromKeyboard: true }
				);
			}}
			className="inline-flex items-center justify-center p-2 rounded hover:bg-[var(--bg-hover-wash)] shrink-0"
			data-header-tool="more"
			// The guided tour's Agent Sessions step points at the button that holds it.
			data-tour="agent-sessions-button"
			title="More tools"
			aria-label="More tools"
			aria-haspopup="menu"
			aria-expanded={open}
		>
			<MoreHorizontal className="w-4 h-4" style={{ color: theme.colors.textDim }} />
		</button>
	);
});
