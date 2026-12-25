import { useEffect } from 'react';
import type { Theme } from '../../types';
import { unarchiveConversation } from '../../services/studioProviderSwitch';
import { useArchiveUndoStore } from '../../stores/archiveUndoStore';

const UNDO_MS = 10_000;

/**
 * Where Studio says that something happened: a strip above the Left Bar's
 * footer. It takes its own room, so the list gets shorter and nothing is covered.
 */
export function StudioSidebarNotices({ theme }: { theme: Theme }) {
	const archived = useArchiveUndoStore((s) => s.thread);
	const clear = useArchiveUndoStore((s) => s.clear);
	useEffect(() => {
		if (!archived) return;
		const timer = setTimeout(clear, UNDO_MS);
		return () => clearTimeout(timer);
	}, [archived, clear]);

	return (
		<div data-studio-notices>
			{archived && (
				<div role="status" data-studio-archive-undo style={{ color: theme.colors.textMain }}>
					<span title={archived.name}>Archived {archived.name}</span>
					<button
						type="button"
						onClick={() => {
							clear();
							void unarchiveConversation(archived.id, { silent: true });
						}}
						style={{ color: theme.colors.accent }}
					>
						Undo
					</button>
				</div>
			)}
			<div data-studio-toast-dock />
		</div>
	);
}
