import { useCallback, useRef, useState } from 'react';
import type { Theme } from '../types';
import { AnchoredMenuPopover } from './ui/AnchoredMenuPopover';

/** One way to send a waiting message early, named for what it does to the running turn. */
export interface StudioQueuedSend {
	label: 'Send now' | 'Stop and send';
	title: string;
	onClick: () => void;
}

interface StudioQueuedActionsProps {
	theme: Theme;
	/** The one early send this message can take now; absent while it can only wait. */
	send?: StudioQueuedSend;
	isPaused: boolean;
	onEdit?: () => void;
	onTogglePause?: () => void;
	onMergeUp?: () => void;
	onCopy: () => void;
	onRemove: () => void;
}

/** A queued message's actions by name: the two a person reaches for, the rest in a menu. */
export function StudioQueuedActions({
	theme,
	send,
	isPaused,
	onEdit,
	onTogglePause,
	onMergeUp,
	onCopy,
	onRemove,
}: StudioQueuedActionsProps) {
	const [open, setOpen] = useState(false);
	const moreRef = useRef<HTMLButtonElement>(null);
	const close = useCallback(() => setOpen(false), []);

	const items: Array<[label: string, run: () => void]> = [];
	if (onTogglePause) items.push([isPaused ? 'Resume' : 'Hold', onTogglePause]);
	if (onMergeUp) items.push(['Merge into the message above', onMergeUp]);
	items.push(['Copy', onCopy], ['Remove from queue', onRemove]);

	return (
		<div data-studio-queued-actions>
			{send && (
				<button
					type="button"
					data-primary
					title={send.title}
					onClick={send.onClick}
					style={{ color: theme.colors.textMain }}
				>
					{send.label}
				</button>
			)}
			{onEdit && (
				<button type="button" onClick={onEdit}>
					Edit
				</button>
			)}
			<button
				ref={moreRef}
				type="button"
				onClick={() => setOpen((wasOpen) => !wasOpen)}
				aria-haspopup="menu"
				aria-expanded={open}
			>
				More
			</button>
			{open && (
				<AnchoredMenuPopover
					theme={theme}
					anchorRef={moreRef}
					onClose={close}
					ariaLabel="More actions for this message"
					contentKey={items.length}
					minWidth={200}
					maxWidth={320}
					align="end"
					data-studio-queued-menu
				>
					{items.map(([label, run]) => (
						<button
							key={label}
							type="button"
							role="menuitem"
							className="flex items-center w-full px-3 py-1.5 text-sm text-left outline-none hover:bg-white/10 focus:bg-white/10 transition-colors"
							style={{ color: theme.colors.textMain }}
							onClick={() => {
								close();
								run();
							}}
						>
							{label}
						</button>
					))}
				</AnchoredMenuPopover>
			)}
		</div>
	);
}
