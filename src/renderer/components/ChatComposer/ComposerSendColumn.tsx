/**
 * ComposerSendColumn - the column beside a composer: the notification
 * settings bell over the Send button.
 *
 * Shared by the AI composer and the Group Chat composer, so it knows nothing
 * about sessions, tabs or rooms. Each surface says what Send means through
 * props: the title, whether it is disabled, its tint, and (AI only) a menu that
 * a click opens instead of sending. A right-click, or a long-press on a touch
 * screen, opens that menu at any time, whatever `shouldOpen` says.
 *
 * A finger's tap never asks `shouldOpen`: it sends at once, the same as Enter.
 * On a tablet the tap is the only way to send, so a menu on every tap while the
 * agent works would make every send cost two taps. The rule lives here, not in
 * each surface's `shouldOpen`, so every composer that uses this column agrees.
 */

import {
	memo,
	useCallback,
	useEffect,
	useRef,
	useState,
	type MouseEvent,
	type ReactNode,
	type RefObject,
} from 'react';
import { ArrowUp, Bell, Square } from 'lucide-react';
import type { Theme } from '../../types';
import { NotificationPopover } from '../NotificationPopover';
import { useLongPress } from '../../hooks/utils/useLongPress';
import { installPointerTypeTracking, isTouchEmulatedMouseEvent } from '../../utils/touch';

export interface ComposerSendMenu {
	/**
	 * Whether this surface has a menu at all right now. Drives `aria-haspopup`
	 * and `aria-expanded`; with it false the button is a plain Send button.
	 */
	available: boolean;
	/**
	 * Read at mouse-click time: true opens the menu instead of sending. A touch
	 * tap never reads it; it always sends.
	 */
	shouldOpen: () => boolean;
	/** The menu itself, anchored to the Send button. */
	render: (anchorRef: RefObject<HTMLButtonElement>, onClose: () => void) => ReactNode;
}

export interface ComposerSendColumnProps {
	theme: Theme;
	onSend: () => void;
	sendTitle: string;
	/** Disabled Send draws in the border color and ignores clicks. */
	sendDisabled?: boolean;
	/** `warning` is the room's "this will queue" tint. Defaults to `accent`. */
	sendTone?: 'accent' | 'warning';
	sendMenu?: ComposerSendMenu;
	/** Studio: while the active tab works, draw Stop in the composer corner. */
	sendStop?: boolean;
	queueMessage?: boolean;
	/** Whether Send draws beside Stop (or alone). Defaults to true. */
	sendVisible?: boolean;
	/** Stops the active tab's turn; `sendStop` only draws when this is set. */
	onInterrupt?: () => void;
	/** Extra classes for the column, e.g. its alignment in the surface's row. */
	className?: string;
	/** Drawn under Send, e.g. the A Cappella microphone (ComposerVoiceSessionButton). */
	belowSend?: ReactNode;
}

export const ComposerSendColumn = memo(function ComposerSendColumn({
	theme,
	onSend,
	sendTitle,
	sendDisabled = false,
	sendTone = 'accent',
	sendMenu,
	sendStop = false,
	queueMessage = false,
	sendVisible = true,
	onInterrupt,
	className,
	belowSend,
}: ComposerSendColumnProps) {
	const [notificationPopoverOpen, setNotificationPopoverOpen] = useState(false);
	const [sendMenuOpen, setSendMenuOpen] = useState(false);
	const notificationBtnRef = useRef<HTMLButtonElement>(null);
	const sendBtnRef = useRef<HTMLButtonElement | null>(null);
	// Set when a long-press opened the menu, so the click a browser may still
	// synthesize when that finger lifts does not close it again. Cleared by the
	// next pointerdown, so it can never swallow a later press.
	const longPressOpenedRef = useRef(false);

	// Judging a click as touch or mouse needs the pointer type of the event that
	// produced it (an iPad with a trackpad has both). Idempotent.
	useEffect(() => {
		installPointerTypeTracking();
	}, []);

	const menuAvailable = !!sendMenu?.available;

	const handleSendClick = () => {
		if (longPressOpenedRef.current) {
			longPressOpenedRef.current = false;
			return;
		}
		if (sendMenuOpen) {
			setSendMenuOpen(false);
			return;
		}
		if (!isTouchEmulatedMouseEvent() && sendMenu?.shouldOpen()) {
			setSendMenuOpen(true);
			return;
		}
		onSend();
	};

	// Right-click and long-press are the explicit ask for the menu, so they skip
	// `shouldOpen` (the Send Button Menu setting, an idle agent, an empty draft).
	const openMenuOnRequest = useCallback(() => {
		if (!menuAvailable || sendDisabled) return false;
		setSendMenuOpen(true);
		return true;
	}, [menuAvailable, sendDisabled]);

	const handleSendContextMenu = (e: MouseEvent) => {
		if (openMenuOnRequest()) e.preventDefault();
	};

	const sendLongPress = useLongPress({
		onLongPress: useCallback(() => {
			if (openMenuOnRequest()) longPressOpenedRef.current = true;
		}, [openMenuOnRequest]),
	});

	const setSendButtonRef = useCallback(
		(el: HTMLButtonElement | null) => {
			sendBtnRef.current = el;
			sendLongPress.elementRef.current = el;
		},
		[sendLongPress.elementRef]
	);

	const showStop = sendStop && !!onInterrupt;

	return (
		// Styling hooks only (studio.css): Studio docks this column inside the composer card.
		<div
			className={`flex flex-shrink-0 flex-col gap-2${className ? ` ${className}` : ''}`}
			data-composer-actions
		>
			<button
				ref={notificationBtnRef}
				type="button"
				onClick={() => setNotificationPopoverOpen((prev) => !prev)}
				className="p-2 rounded-lg border transition-all"
				data-composer-bell
				style={{
					backgroundColor: theme.colors.bgMain,
					borderColor: theme.colors.border,
					color: theme.colors.textDim,
				}}
				title="Notification Settings"
			>
				<Bell className="w-4 h-4" />
			</button>
			{notificationPopoverOpen && (
				<NotificationPopover
					theme={theme}
					anchorRef={notificationBtnRef}
					onClose={() => setNotificationPopoverOpen(false)}
				/>
			)}
			{showStop && (
				<button
					type="button"
					onClick={onInterrupt}
					className="p-2 rounded-md shadow-sm transition-all hover:opacity-90 cursor-pointer"
					data-composer-send={sendVisible ? undefined : true}
					data-composer-stop
					style={{ backgroundColor: theme.colors.textMain, color: theme.colors.bgMain }}
					title="Stop"
					aria-label="Stop"
				>
					<Square className="w-4 h-4" fill="currentColor" />
				</button>
			)}
			{sendVisible && (
				<button
					ref={setSendButtonRef}
					type="button"
					onClick={handleSendClick}
					onContextMenu={handleSendContextMenu}
					onPointerDown={() => {
						longPressOpenedRef.current = false;
					}}
					{...(menuAvailable ? sendLongPress.handlers : undefined)}
					disabled={sendDisabled}
					className="p-2 rounded-md shadow-sm transition-all hover:opacity-90 cursor-pointer select-none"
					data-composer-send
					style={{
						// A long-press opens the Send menu; keep iOS from raising its own callout.
						WebkitTouchCallout: 'none',
						backgroundColor: sendDisabled
							? theme.colors.border
							: sendTone === 'warning'
								? theme.colors.warning
								: theme.colors.accent,
						color: sendDisabled ? theme.colors.textDim : theme.colors.accentForeground,
					}}
					title={sendTitle}
					aria-haspopup={menuAvailable ? 'menu' : undefined}
					aria-expanded={menuAvailable ? sendMenuOpen : undefined}
				>
					{queueMessage ? 'Queue' : <ArrowUp className="w-4 h-4" />}
				</button>
			)}
			{sendMenuOpen && sendMenu?.render(sendBtnRef, () => setSendMenuOpen(false))}
			{belowSend}
		</div>
	);
});
