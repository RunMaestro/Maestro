import { useEffect, useState, type RefObject } from 'react';
import type { QueuedItem, Theme } from '../../../types';

interface StudioQueueJumpProps {
	theme: Theme;
	/** The messages waiting on this thread. */
	items: QueuedItem[];
	/** The transcript's scroller, which holds the queue at its end. */
	scrollerRef: RefObject<HTMLElement | null>;
	onJump: () => void;
}

/** Says what is queued while the queue itself is scrolled out of view, and goes to it. */
export function StudioQueueJump({ theme, items, scrollerRef, onJump }: StudioQueueJumpProps) {
	const [queueInView, setQueueInView] = useState(true);
	const count = items.length;
	useEffect(() => {
		const list = scrollerRef.current?.querySelector('[data-queued-list]');
		if (!list) return;
		// A few pixels at the edge, under the composer's fade, do not count as seen.
		const observer = new IntersectionObserver(([entry]) => setQueueInView(entry.isIntersecting), {
			root: scrollerRef.current,
			rootMargin: '0px 0px -40px 0px',
		});
		observer.observe(list);
		return () => observer.disconnect();
	}, [scrollerRef, count]);

	if (queueInView) return null;
	const held = items.every((item) => item.paused);
	return (
		<button
			type="button"
			data-studio-queue-jump
			onClick={onJump}
			title="Show the queued messages"
			style={{ backgroundColor: theme.colors.bgSidebar, color: theme.colors.textMain }}
		>
			{held ? `${count} queued, on hold` : `${count} queued`}
		</button>
	);
}
