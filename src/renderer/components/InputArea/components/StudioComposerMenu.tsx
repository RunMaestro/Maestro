import { memo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Check, History, ImageIcon, Keyboard, PenLine, Plus, Upload } from 'lucide-react';
import type { Shortcut, Theme } from '../../../types';
import { elevatedSurfaceStyle } from '../../../utils/elevatedSurface';
import { formatEnterToSend } from '../../../utils/shortcutFormatter';
import { ShortcutKeys } from '../../ui/ShortcutHint';
import { useEventListener } from '../../../hooks/utils/useEventListener';
import { useAnchoredMenuPosition } from '../../../hooks/ui/useAnchoredMenuPosition';
import { COMPOSER_CARD } from '../../../utils/composerCard';

function ComposerMenuPortal({
	theme,
	anchorRef,
	menuRef,
	contentKey,
	children,
}: {
	theme: Theme;
	anchorRef: RefObject<HTMLButtonElement>;
	menuRef: RefObject<HTMLDivElement>;
	contentKey: number;
	children: ReactNode;
}) {
	const { left, top, maxHeight, ready } = useAnchoredMenuPosition(menuRef, anchorRef, {
		placement: 'above',
		align: 'start',
		gap: 6,
		contentKey,
		clearOf: COMPOSER_CARD,
	});
	return createPortal(
		<div
			ref={menuRef}
			role="menu"
			data-studio-composer-options
			className="fixed min-w-[15rem] rounded-lg py-1 z-[100] overflow-y-auto"
			style={{
				left,
				top,
				maxHeight: Number.isFinite(maxHeight) ? maxHeight : undefined,
				opacity: ready ? 1 : 0,
				...elevatedSurfaceStyle(theme),
			}}
		>
			{children}
		</div>,
		document.body
	);
}

interface StudioComposerMenuProps {
	theme: Theme;
	/** Opens the hidden image picker the composer already renders. Absent when images cannot be attached. */
	onAttachImage?: () => void;
	/** Browser only: sends a file from this device to the computer Maestro runs on. */
	onUploadFile?: () => void;
	onOpenPromptComposer?: () => void;
	saveToHistory: boolean;
	onToggleSaveToHistory?: () => void;
	enterToSend: boolean;
	onToggleEnterToSend: () => void;
	shortcuts?: Record<string, Shortcut>;
}

/**
 * Studio's single "+" menu for the composer's secondary actions: attach an
 * image, open the Prompt Composer, the per-tab History switch and Enter-to-send.
 * Studio hides the individual buttons these replace, so every action stays one
 * click away from the same place. What the agent may do and whether its thinking
 * shows are pills on the row, so they are not repeated here.
 */
export const StudioComposerMenu = memo(function StudioComposerMenu({
	theme,
	onAttachImage,
	onUploadFile,
	onOpenPromptComposer,
	saveToHistory,
	onToggleSaveToHistory,
	enterToSend,
	onToggleEnterToSend,
	shortcuts,
}: StudioComposerMenuProps) {
	const [open, setOpen] = useState(false);
	const rootRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const menuRef = useRef<HTMLDivElement>(null);

	useEventListener(
		'mousedown',
		(e) => {
			const target = e.target as Node;
			if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) return;
			setOpen(false);
		},
		{ target: document, enabled: open }
	);
	// Capture phase: Escape closes the menu before the composer's own Escape
	// handling (which interrupts a running turn) can see it.
	useEventListener(
		'keydown',
		(e) => {
			if ((e as KeyboardEvent).key !== 'Escape') return;
			e.stopPropagation();
			e.preventDefault();
			setOpen(false);
		},
		{ target: document, enabled: open, capture: true }
	);

	const run = (action: () => void) => () => {
		action();
		setOpen(false);
	};

	const items: {
		id: string;
		label: string;
		icon: typeof Plus;
		onClick: () => void;
		checked?: boolean;
		badge?: string;
		hint?: string[];
	}[] = [];
	if (onAttachImage) {
		items.push({
			id: 'image',
			label: 'Attach image',
			icon: ImageIcon,
			onClick: run(onAttachImage),
		});
	}
	if (onUploadFile) {
		items.push({
			id: 'upload',
			label: 'Upload files',
			icon: Upload,
			onClick: run(onUploadFile),
		});
	}
	if (onOpenPromptComposer) {
		items.push({
			id: 'composer',
			label: 'Open Prompt Composer',
			icon: PenLine,
			onClick: run(onOpenPromptComposer),
			hint: shortcuts?.openPromptComposer?.keys,
		});
	}
	if (onToggleSaveToHistory) {
		items.push({
			id: 'history',
			label: 'Save to History',
			icon: History,
			onClick: onToggleSaveToHistory,
			checked: saveToHistory,
			hint: shortcuts?.toggleSaveToHistory?.keys,
		});
	}
	items.push({
		id: 'enter',
		label: 'Send shortcut',
		badge: formatEnterToSend(enterToSend),
		icon: Keyboard,
		onClick: onToggleEnterToSend,
	});

	return (
		<div className="relative" ref={rootRef} data-studio-composer-menu>
			<button
				ref={triggerRef}
				type="button"
				onClick={() => setOpen((v) => !v)}
				className="flex h-7 w-7 items-center justify-center rounded-full transition-colors"
				style={{ color: theme.colors.textDim }}
				title="More actions"
				aria-label="More composer actions"
				aria-haspopup="menu"
				aria-expanded={open}
			>
				<Plus className="w-4 h-4" />
			</button>
			{open && (
				<ComposerMenuPortal
					theme={theme}
					anchorRef={triggerRef}
					menuRef={menuRef}
					contentKey={items.length}
				>
					{items.map(({ id, label, icon: Icon, onClick, checked, badge, hint }) => (
						<button
							key={id}
							type="button"
							role={checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
							aria-checked={checked}
							onClick={onClick}
							className="w-full flex items-center gap-2.5 px-3 py-1.5 text-xs text-left hover:bg-[var(--bg-hover-wash)] transition-colors"
							style={{ color: theme.colors.textMain }}
						>
							<Icon className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.textDim }} />
							<span className="flex-1 whitespace-nowrap">{label}</span>
							{badge && (
								<span
									data-studio-mode-value
									className="text-3xs font-medium px-1.5 py-0.5 rounded-full whitespace-nowrap"
									style={{ color: theme.colors.textDim }}
								>
									{badge}
								</span>
							)}
							{hint && <ShortcutKeys theme={theme} keys={hint} />}
							{checked !== undefined &&
								!badge &&
								(checked ? (
									<Check className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.accent }} />
								) : (
									<span className="text-2xs" style={{ color: theme.colors.textDim }}>
										Off
									</span>
								))}
						</button>
					))}
				</ComposerMenuPortal>
			)}
		</div>
	);
});
