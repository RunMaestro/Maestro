import { useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import type { Theme } from '../types';
import { AnchoredMenuPopover } from './ui/AnchoredMenuPopover';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { useModalLayer } from '../hooks/ui/useModalLayer';

export interface StudioDiffMenuItem {
	label: string;
	onSelect: () => void;
	disabled?: boolean;
	danger?: boolean;
}

/** What a file or the whole review can also do, so its row keeps the one action used most. */
export function StudioDiffMenu({
	theme,
	label,
	items,
}: {
	theme: Theme;
	label: string;
	items: StudioDiffMenuItem[];
}) {
	const [open, setOpen] = useState(false);
	const buttonRef = useRef<HTMLButtonElement>(null);
	// The review is a layer itself, and Escape goes to the topmost one.
	useModalLayer(
		MODAL_PRIORITIES.STUDIO_DIFF_MENU,
		label,
		() => {
			setOpen(false);
			buttonRef.current?.focus();
		},
		{ enabled: open, focusTrap: 'none', capturesFocus: false, blocksLowerLayers: false }
	);
	return (
		<>
			<button
				ref={buttonRef}
				type="button"
				data-studio-diff-more
				aria-label={label}
				aria-haspopup="menu"
				aria-expanded={open}
				title={label}
				onClick={() => setOpen((v) => !v)}
				style={{ color: theme.colors.textDim }}
			>
				<MoreHorizontal className="w-4 h-4" aria-hidden="true" />
			</button>
			{open && (
				<AnchoredMenuPopover
					theme={theme}
					anchorRef={buttonRef}
					onClose={() => setOpen(false)}
					ariaLabel={label}
					data-studio-diff-menu
					// Above the review pane, which is itself a dialog.
					style={{ zIndex: 10_050 }}
				>
					{items.map((item) => (
						<button
							key={item.label}
							type="button"
							role="menuitem"
							disabled={item.disabled}
							onClick={() => {
								setOpen(false);
								item.onSelect();
							}}
							style={{ color: item.danger ? theme.colors.error : theme.colors.textMain }}
						>
							{item.label}
						</button>
					))}
				</AnchoredMenuPopover>
			)}
		</>
	);
}
