import { useEffect } from 'react';
import type { Theme } from '../../types';
import { unarchiveConversation } from '../../services/studioProviderSwitch';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { useArchiveUndoStore } from '../../stores/archiveUndoStore';
import { notifyToast } from '../../stores/notificationStore';
import { useSessionStore } from '../../stores/sessionStore';
import { isArchivedConversation } from '../../utils/studioThreads';

const UNDO_MS = 10_000;

/**
 * Where Studio says that something happened: a strip above the Left Bar's
 * footer. It takes its own room, so the list gets shorter and nothing is covered.
 */
export function StudioSidebarNotices({ theme }: { theme: Theme }) {
	const archived = useArchiveUndoStore((s) => s.thread);
	const phone = usePhoneLayout();
	const clear = useArchiveUndoStore((s) => s.clear);
	useEffect(() => {
		if (!archived) return;
		const timer = setTimeout(clear, UNDO_MS);
		return () => clearTimeout(timer);
	}, [archived, clear]);

	// A phone shows its notices at the top of the screen: this drawer is usually closed.
	if (phone) return null;
	return (
		<div data-studio-notices>
			{archived && (
				<div role="status" data-studio-archive-undo style={{ color: theme.colors.textMain }}>
					<span title={archived.name}>Archived {archived.name}</span>
					<button
						type="button"
						onClick={() => {
							clear();
							void unarchiveConversation(archived.id, { silent: true }).then((restored) => {
								const { sessions } = useSessionStore.getState();
								const thread = sessions.find((session) => session.id === archived.id);
								if (restored || !thread || !isArchivedConversation(thread)) return;
								useArchiveUndoStore.getState().offer(archived);
								notifyToast({
									type: 'error',
									title: 'Failed to restore thread',
									message: `Could not save "${archived.name}". It is still archived.`,
								});
							});
						}}
					>
						Undo
					</button>
				</div>
			)}
			<div data-studio-toast-dock />
		</div>
	);
}
