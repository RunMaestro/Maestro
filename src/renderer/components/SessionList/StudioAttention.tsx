import { useMemo, type ReactNode } from 'react';
import type { Session } from '../../types';
import type { StudioAttentionItem } from '../../hooks/session/useStudioAttention';
import { usePermissionRequestStore } from '../../stores/permissionRequestStore';
import { studioAttentionReason } from '../../utils/studioStatus';
import { parseSessionId } from '../../utils/sessionIdParser';

/** Enough to act on. The rest wait behind one line, so the list below stays in sight. */
const ATTENTION_ROWS = 3;

/** The rows the group draws, and the ones that wait behind its last line. */
export function visibleAttention(items: readonly StudioAttentionItem[], open: boolean) {
	const rows = open ? items : items.slice(0, ATTENTION_ROWS);
	return { rows, hidden: items.slice(rows.length), folds: items.length > ATTENTION_ROWS };
}

function hiddenLabel(hidden: readonly StudioAttentionItem[]): string {
	const waiting = hidden.filter(({ kind }) => kind === 'waiting').length;
	const failed = hidden.length - waiting;
	if (failed === 0) return `${waiting} more ${waiting === 1 ? 'needs' : 'need'} you`;
	if (waiting === 0) return `${failed} more failed`;
	return `${waiting} more ${waiting === 1 ? 'needs' : 'need'} you, ${failed} failed`;
}

/**
 * Who is waiting for me. The same rows as the list below, one line each, standing
 * above its scroll and gone when nobody waits. What a thread wants, or why it
 * stopped, is in the row's name and tooltip.
 */
export function StudioAttention({
	items,
	open,
	onToggleOpen,
	renderRow,
}: {
	items: readonly StudioAttentionItem[];
	open: boolean;
	onToggleOpen: () => void;
	renderRow: (session: Session, reason: string) => ReactNode;
}) {
	const queue = usePermissionRequestStore((s) => s.queue);
	const requests = useMemo(() => {
		const first = new Map<string, (typeof queue)[number]>();
		for (const request of queue) {
			const { baseSessionId } = parseSessionId(request.sessionId);
			if (!first.has(baseSessionId)) first.set(baseSessionId, request);
		}
		return first;
	}, [queue]);
	const { rows, hidden, folds } = visibleAttention(items, open);
	const waiting = items.filter(({ kind }) => kind === 'waiting');
	const newest = waiting[waiting.length - 1]?.session.name;

	return (
		<>
			{/* Said once, when somebody new starts to wait. */}
			<p className="sr-only" role="status">
				{newest && `${newest} needs you`}
			</p>
			{items.length > 0 && (
				<section data-studio-attention aria-label="Waiting for you">
					<header data-studio-attention-head>
						<span>Needs your input</span>
						<span data-studio-attention-count>{items.length}</span>
					</header>
					{rows.map(({ session, kind }) =>
						renderRow(session, studioAttentionReason(session, kind, requests.get(session.id)))
					)}
					{folds && (
						<button
							type="button"
							id="sidebar-attention-more"
							data-studio-list-more
							aria-expanded={open}
							onClick={onToggleOpen}
						>
							{open ? 'Show fewer' : hiddenLabel(hidden)}
						</button>
					)}
				</section>
			)}
		</>
	);
}
