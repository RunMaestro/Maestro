import React, { useState, useCallback, useEffect, useMemo, useRef, memo } from 'react';
import {
	X,
	ChevronDown,
	ChevronUp,
	Copy,
	Check,
	Hammer,
	Navigation,
	Pause,
	Play,
	Pencil,
	ImageIcon,
	Merge,
	Languages,
} from 'lucide-react';
import type { Theme, QueuedItem, ModalSaveOutcome, QueuedItemEditPatch } from '../types';
import type {
	BusyTabSummary,
	ForceSendEligibility,
	SteerEligibility,
} from '../utils/executionQueue';
import {
	findQueuedMergeTarget,
	getForceSendTitle,
	shouldOfferForceSend,
	shouldOfferSteer,
	getSteerTitle,
} from '../utils/executionQueue';
import { safeClipboardWrite } from '../utils/clipboard';
import { copyTextWithFlash } from '../utils/inlineCodeCopy';
import { displayImageSrc } from '../utils/sessionImageSrc';
import { AUTO_DRIVE_LABEL, AUTO_DRIVE_QUEUED_TITLE } from '../../shared/autoDrive';
import { formatNumber } from '../../shared/formatters';
import { boundTranslationHoldReason } from '../../shared/maestro-lib/translation/limitations';
import { Modal, ModalFooter } from './ui/Modal';
import { MarkdownRenderer } from './MarkdownRenderer';
import { generateTerminalProseStyles } from '../utils/markdownConfig';
import { QueuedItemEditModal } from './QueuedItemEditModal';
import { QueuedMergeConfirmModal } from './QueuedMergeConfirmModal';
import { ForcedParallelRequiredModal } from './ForcedParallelRequiredModal';
import { TurnSettingPills } from './ui/TurnSettingPills';
import { FITTING_PILL_GRID, FittingPillRow } from './ui/FittingPillRow';
import { queuedTurnPills } from '../utils/providerTabSessions';
import { MiniBadge } from './ui/MiniBadge';
import { HoverTooltip } from './ui/HoverTooltip';
import { HeldForRetryBadge } from './HeldForRetryBadge';
import { DispatchCallbackCard } from './DispatchCallbackCard';
import { parseDispatchCallbackPrompt } from '../../shared/dispatchCallbackCard';
import { useIsHeldRetryItem } from '../stores/retryStore';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { useEventListener } from '../hooks/utils/useEventListener';
import { useOptionalContentFits } from '../hooks/ui/useOptionalLabelFits';
import { useUIStore } from '../stores/uiStore';
import { selectStudioEnabled, useSettingsStore } from '../stores/settingsStore';
import { StudioQueuedActions, type StudioQueuedSend } from './StudioQueuedActions';
import {
	useQueueReorder,
	useQueueRowDrag,
	QueueDropZone,
	QueueDragHandle,
	QueueDragShimmer,
	queueDragCardStyle,
} from './queue/queueDrag';
import { OriginHostPill } from './ui/OriginHostPill';
import { useThisComputerName } from '../services/thisComputer';

// Single group key: the inline list only ever renders one tab's queue at a time,
// so a constant identifies its lone drag group for the shared reorder hook.
const INLINE_QUEUE_KEY = 'inline-queue';

// Queued messages are authored markdown like any other chat message, so the
// cards render them through the chat markdown stack. The prose rules are scoped
// to this class because the list also renders outside `.terminal-output` (group
// chat's composer), where the transcript's styles never reach.
const QUEUE_PROSE_SCOPE = 'queued-item-prose';

// How much of a long message a collapsed card shows, and how much text has to
// stay hidden before the collapse is worth offering. Below the second number the
// card just renders the whole message: a toggle that saves one wrapped line is
// pure chrome, and the two states look nearly identical.
const QUEUE_PREVIEW_CHARS = 600;
const QUEUE_COLLAPSE_MIN_HIDDEN_CHARS = 400;

// ============================================================================
// QueuedItemsList - Displays queued execution items with expand/collapse
// ============================================================================

// Re-exported for the surfaces that already import it from here; the type is
// owned by the shared queue helpers so both Force Send surfaces agree on it.
export type { BusyTabSummary };

interface QueuedItemsListProps {
	executionQueue: QueuedItem[];
	theme: Theme;
	onRemoveQueuedItem?: (itemId: string) => void;
	onTogglePauseQueuedItem?: (itemId: string) => void;
	// Edit a queued message's prompt text and attached images. Only wired for
	// message items (commands have no image attachments).
	onEditQueuedItem?: (itemId: string, patch: QueuedItemEditPatch) => Promise<ModalSaveOutcome>;
	// What the edit modal offers beyond the text: the message's model/effort, and
	// adding images. Both default on; a group chat turns the first off.
	editTurnSettings?: boolean;
	editImages?: boolean;
	// Fold a queued message into the message drawn directly above it.
	onMergeQueuedItem?: (itemId: string) => void;
	onReorderItems?: (fromIndex: number, toIndex: number) => void;
	activeTabId?: string; // If provided, only show queued items for this tab
	// Force Send support: when forcedParallelExecution is enabled, allow the user
	// to bypass the cross-tab queue wait for an individual queued item.
	forcedParallelEnabled?: boolean;
	onForceSendQueuedItem?: (itemId: string) => void;
	// Chat steering: hand this message to the turn ALREADY RUNNING on its tab
	// instead of waiting for that turn to finish. Only offered for a Claude turn on
	// the interactive token source (a live PTY to type into) or a Codex turn on the
	// app-server transport (`turn/steer`) - see getSteerEligibility.
	getSteerContext?: (item: QueuedItem) => SteerEligibility | null;
	onSteerQueuedItem?: (itemId: string) => void;
	/** Studio: the tab is mid-turn and this stops it to send the message next. */
	onStopAndSendQueuedItem?: (itemId: string) => void;
	/** Studio: the tab is idle; lets its held messages run again. */
	onResumeQueue?: () => void;
	// Lookup for tab state/name used by the Force Send button + confirm modal.
	// Returns the tab's current busy state, the other tabs currently busy in the
	// same agent, and the item's own target tab display name.
	getForceSendContext?: (item: QueuedItem) => ForceSendEligibility | null;
	// Whether this list answers the global Force Send keyboard shortcut. Defaults
	// to true (the single-view chat is the only list on screen). A tiled group
	// renders one list per AI pane, so only the focused pane's list opts in -
	// otherwise every pane holding a queue would pop its own confirmation.
	shortcutEnabled?: boolean;
	// Opens the shared full-screen image carousel for a queued item's attachments.
	// Reuses the same lightbox as history/staged images; pass 'history' source so
	// the images are read-only (navigable, no delete).
	onOpenLightbox?: (image: string, contextImages?: string[], source?: 'staged' | 'history') => void;
	// Why every item waits, shown under the separator (an agent still moved onto a host).
	waitingNote?: string;
	// Open the context translation review a held item waits on (`QueuedItem.translationHold`).
	// The card's button is the toast-free way to it.
	onReviewTranslation?: (item: QueuedItem) => void;
}

/**
 * QueuedItemsList displays the execution queue with:
 * - Queued message separator with count
 * - Individual queued items (commands/messages)
 * - Long message expand/collapse functionality
 * - Image attachment indicators
 * - Remove button with confirmation modal
 * - Drag-and-drop reordering
 * - Force Send button (when forcedParallelExecution is enabled)
 */
export const QueuedItemsList = memo(
	({
		executionQueue,
		theme,
		onRemoveQueuedItem,
		onTogglePauseQueuedItem,
		onEditQueuedItem,
		editTurnSettings,
		editImages,
		onMergeQueuedItem,
		onReorderItems,
		activeTabId,
		forcedParallelEnabled = false,
		onForceSendQueuedItem,
		getSteerContext,
		onSteerQueuedItem,
		onStopAndSendQueuedItem,
		onResumeQueue,
		getForceSendContext,
		shortcutEnabled = true,
		onOpenLightbox,
		waitingNote,
		onReviewTranslation,
	}: QueuedItemsListProps) => {
		// Filter to only show items for the active tab if activeTabId is provided
		const filteredQueue = activeTabId
			? executionQueue.filter((item) => item.tabId === activeTabId)
			: executionQueue;
		// Queue removal confirmation state
		const [queueRemoveConfirmId, setQueueRemoveConfirmId] = useState<string | null>(null);
		// Merge confirmation state (the id of the item that would fold into the one above)
		const [mergeConfirmId, setMergeConfirmId] = useState<string | null>(null);

		// Force Send confirmation state
		const [forceSendConfirmId, setForceSendConfirmId] = useState<string | null>(null);
		// Explainer for a dimmed Force Send that only Forced Parallel Execution unlocks
		const [showForcedParallelRequired, setShowForcedParallelRequired] = useState(false);

		// Edit-message modal state (holds the id of the item being edited). Kept in
		// uiStore rather than local state so the "Edit Last Queued Message"
		// shortcut can open this modal without reaching into the transcript.
		const editItemId = useUIStore((s) => s.editingQueuedItemId);
		const setEditItemId = useUIStore((s) => s.setEditingQueuedItemId);

		// Same global toggle the transcript honors (Cmd+E): raw source instead of
		// rendered markdown. A queued message is the user's own chat message, so it
		// follows the chat's rendering mode rather than a mode of its own.
		const chatRawTextMode = useSettingsStore((s) => s.chatRawTextMode);
		const proseStyles = useMemo(
			() => generateTerminalProseStyles(theme, `.${QUEUE_PROSE_SCOPE}`),
			[theme]
		);

		// Track which queued messages are expanded (for viewing full content)
		const [expandedQueuedMessages, setExpandedQueuedMessages] = useState<Set<string>>(new Set());

		// Drag-to-reorder orchestration, shared with the Execution Queue modal so the
		// handle, press-to-grab feel, and drop indicator look identical here.
		const { dragState, dropIndicator, isAnyDragging, startDrag, overDrag, endDrag, cancelDrag } =
			useQueueReorder((_key, fromIndex, toIndex) => onReorderItems?.(fromIndex, toIndex));

		// Refs for confirm-button focus management in confirmation modals
		const removeConfirmButtonRef = useRef<HTMLButtonElement>(null);
		const forceSendConfirmButtonRef = useRef<HTMLButtonElement>(null);

		// The item the open edit modal edits, captured when it opened (as the Execution
		// Queue browser does). A queued item can be dispatched or removed while its
		// modal is open, even while a save waits on a host: the modal stays open with
		// what the person typed, and its Save says the message left the queue.
		const liveEditItem = editItemId
			? filteredQueue.find((item) => item.id === editItemId)
			: undefined;
		const [editTarget, setEditTarget] = useState<QueuedItem | null>(null);
		if (liveEditItem && editTarget !== liveEditItem) setEditTarget(liveEditItem);
		else if (!editItemId && editTarget) setEditTarget(null);
		const editItem = liveEditItem ?? (editTarget?.id === editItemId ? editTarget : undefined);

		// An id whose item left the queue (or while this list is unmounted) before
		// its modal opened is dead state: drop it.
		//
		// This checks the WHOLE queue, not this tab's slice: "Edit Last Queued
		// Message" can target a message on another tab and switch to it, and
		// clearing on the filtered list would race that switch and cancel the open.
		// Not being on this tab means "not visible yet", not "gone".
		const editItemMissing =
			!!editItemId && !editItem && !executionQueue.some((item) => item.id === editItemId);
		useEffect(() => {
			if (editItemMissing) setEditItemId(null);
		}, [editItemMissing, setEditItemId]);

		// Can only drag if we have reorder handler and more than 1 item
		const canDrag = !!onReorderItems && filteredQueue.length > 1;

		// Copy feedback state
		const [copiedItemId, setCopiedItemId] = useState<string | null>(null);
		const copyResetTimerRef = useRef<NodeJS.Timeout | null>(null);

		const handleCopy = useCallback((item: QueuedItem) => {
			const text =
				item.type === 'command'
					? [item.command, item.commandArgs].filter(Boolean).join(' ')
					: (item.text ?? '');
			safeClipboardWrite(text).then((ok) => {
				if (ok) {
					setCopiedItemId(item.id);
					if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
					copyResetTimerRef.current = setTimeout(() => setCopiedItemId(null), 1500);
				}
			});
		}, []);

		// Toggle expanded state for a queued message
		const toggleExpanded = useCallback((itemId: string) => {
			setExpandedQueuedMessages((prev) => {
				const newSet = new Set(prev);
				if (newSet.has(itemId)) {
					newSet.delete(itemId);
				} else {
					newSet.add(itemId);
				}
				return newSet;
			});
		}, []);

		// Handle confirm removal
		const handleConfirmRemove = useCallback(() => {
			if (onRemoveQueuedItem && queueRemoveConfirmId) {
				onRemoveQueuedItem(queueRemoveConfirmId);
			}
			setQueueRemoveConfirmId(null);
		}, [onRemoveQueuedItem, queueRemoveConfirmId]);

		const handleConfirmMerge = useCallback(() => {
			if (onMergeQueuedItem && mergeConfirmId) {
				onMergeQueuedItem(mergeConfirmId);
			}
			setMergeConfirmId(null);
		}, [onMergeQueuedItem, mergeConfirmId]);

		const handleConfirmForceSend = useCallback(() => {
			if (onForceSendQueuedItem && forceSendConfirmId) {
				onForceSendQueuedItem(forceSendConfirmId);
			}
			setForceSendConfirmId(null);
		}, [onForceSendQueuedItem, forceSendConfirmId]);

		// Keyboard shortcut bridge: when the user hits the Forced Parallel shortcut
		// with an empty input, useInputKeyDown dispatches this event. We find the
		// most recent eligible queued item (matching the same visibility rules as
		// the per-item Force Send button) and open the confirmation modal - the
		// keyboard equivalent of clicking the button.
		useEventListener('maestro:triggerForceSendQueued', () => {
			if (
				!shortcutEnabled ||
				!forcedParallelEnabled ||
				!onForceSendQueuedItem ||
				!getForceSendContext ||
				filteredQueue.length === 0
			) {
				return;
			}
			for (let i = filteredQueue.length - 1; i >= 0; i--) {
				const item = filteredQueue[i];
				// Ask the shared helper, not the busy-tab shape of it. The old test
				// skipped any item with an idle target and nothing else running -
				// exactly the case where force send is ALWAYS allowed - so the
				// shortcut was dead on a quiet agent, which is when a user is most
				// likely to reach for it.
				const ctx = getForceSendContext(item);
				if (!ctx?.canForce) continue;
				setForceSendConfirmId(item.id);
				return;
			}
		});

		if (!filteredQueue || filteredQueue.length === 0) {
			return null;
		}

		// Snapshot of busy-tab context for the item awaiting Force Send confirmation.
		// Computed at render time so tab state stays live while the modal is open.
		const forceSendConfirmItem =
			forceSendConfirmId != null
				? filteredQueue.find((item) => item.id === forceSendConfirmId)
				: undefined;
		const forceSendConfirmContext =
			forceSendConfirmItem && getForceSendContext
				? getForceSendContext(forceSendConfirmItem)
				: null;

		// The pair the merge confirmation shows, read live so the modal closes on
		// its own if either message runs or is removed while it is open.
		const mergeConfirmItem =
			mergeConfirmId != null
				? executionQueue.find((item) => item.id === mergeConfirmId)
				: undefined;
		const mergeConfirmTarget =
			mergeConfirmItem != null ? findQueuedMergeTarget(executionQueue, mergeConfirmItem.id) : null;

		// One line above the list says it for all of them.
		const heldTogether = !!onResumeQueue && filteredQueue.every((item) => item.paused);

		return (
			<>
				{/* QUEUED separator */}
				<div className="mx-6 phone:mx-3 my-3 flex items-center gap-3" data-queued-heading>
					<div className="flex-1 h-px" style={{ backgroundColor: theme.colors.border }} />
					<span
						className="text-xs font-bold tracking-wider uppercase"
						style={{ color: theme.colors.warning }}
					>
						Queued ({filteredQueue.length})
					</span>
					<div className="flex-1 h-px" style={{ backgroundColor: theme.colors.border }} />
				</div>
				{onResumeQueue && filteredQueue.some((item) => item.paused) && (
					<div data-studio-queue-held role="status" style={{ color: theme.colors.textMain }}>
						<span>
							{heldTogether
								? 'On hold. Nothing here is sent until you resume.'
								: 'Messages marked HELD are not sent until you resume.'}
						</span>
						<button type="button" onClick={onResumeQueue}>
							Resume
						</button>
					</div>
				)}
				{waitingNote && (
					<div
						className="mx-6 mb-2 text-xs select-text"
						style={{ color: theme.colors.textDim }}
						data-testid="queued-waiting-note"
					>
						{waitingNote}
					</div>
				)}

				{/* Queued items (wrapped so drop-indicator lines align to the cards) */}
				<div className={`mx-6 phone:mx-3 ${QUEUE_PROSE_SCOPE}`} data-queued-list>
					<style>{proseStyles}</style>
					{filteredQueue.map((item, index) => {
						// Ask for eligibility whenever a handler is wired. `forcedParallelEnabled`
						// is deliberately NOT a gate here: it is one of the inputs the shared
						// helper weighs, and gating on it up front hid the button in every
						// case where force send is allowed without it - jumping the queue
						// order, or releasing a held item on an otherwise idle agent. Nor is
						// `forceParallel`: that stamp says how the item runs once it is sent,
						// not that it was sent. A forced message still waiting in the queue
						// is exactly the one the user wants out, and the Execution Queue
						// modal already offers it.
						const forceSendContext =
							onForceSendQueuedItem && getForceSendContext ? getForceSendContext(item) : null;
						// Same rule as the Execution Queue modal, deliberately - see
						// shouldOfferForceSend for why a busy target tab hides the button
						// rather than dimming it.
						const showForceSendButton = shouldOfferForceSend(forceSendContext);
						const canForceSend = !!forceSendContext?.canForce;
						const forceSendTitle = forceSendContext
							? getForceSendTitle(forceSendContext)
							: undefined;
						// Steering is Force Send's mirror image: it needs the target tab BUSY
						// where force send needs it idle, so at most one of these buttons can
						// ever be eligible on the same card (pinned by a test in
						// executionQueue.test.ts). Commands are excluded - a shell command is
						// not something an agent can be steered with.
						const steerContext =
							onSteerQueuedItem && getSteerContext && item.type !== 'command'
								? getSteerContext(item)
								: null;
						const showSteerButton = shouldOfferSteer(steerContext);
						const canSteer = !!steerContext?.canSteer;
						const steerTitle = steerContext ? getSteerTitle(steerContext) : undefined;
						// Merge is offered only when the card drawn directly above this
						// one is the item it would fold into. Without a tab filter the
						// list can interleave tabs, and the merge target is always the
						// previous item for the SAME tab.
						const canMergeUp =
							!!onMergeQueuedItem &&
							index > 0 &&
							findQueuedMergeTarget(executionQueue, item.id)?.id === filteredQueue[index - 1].id;

						return (
							<React.Fragment key={item.id}>
								{/* Drop indicator before this item */}
								<QueueDropZone
									theme={theme}
									isActive={
										dropIndicator?.key === INLINE_QUEUE_KEY && dropIndicator?.index === index
									}
									onDragOver={() => overDrag(INLINE_QUEUE_KEY, index)}
								/>
								<QueuedItemRow
									item={item}
									heldTogether={heldTogether}
									index={index}
									theme={theme}
									canDrag={canDrag}
									isDragging={dragState?.key === INLINE_QUEUE_KEY && dragState?.fromIndex === index}
									isAnyDragging={isAnyDragging}
									onDragStart={() => startDrag(INLINE_QUEUE_KEY, index)}
									onDragEnd={endDrag}
									onDragCancel={cancelDrag}
									onDragOver={(gapIndex) => overDrag(INLINE_QUEUE_KEY, gapIndex)}
									isExpanded={expandedQueuedMessages.has(item.id)}
									onToggleExpand={() => toggleExpanded(item.id)}
									isCopied={copiedItemId === item.id}
									onCopy={() => handleCopy(item)}
									renderMarkdown={!chatRawTextMode}
									onEdit={
										onEditQueuedItem && item.type !== 'command'
											? () => setEditItemId(item.id)
											: undefined
									}
									showForceSendButton={showForceSendButton}
									canForceSend={canForceSend}
									forceSendTitle={forceSendTitle}
									onForceSend={() =>
										canForceSend
											? setForceSendConfirmId(item.id)
											: setShowForcedParallelRequired(true)
									}
									onStopAndSend={
										onStopAndSendQueuedItem ? () => onStopAndSendQueuedItem(item.id) : undefined
									}
									showSteerButton={showSteerButton}
									canSteer={canSteer}
									steerTitle={steerTitle}
									onSteer={() => onSteerQueuedItem?.(item.id)}
									onOpenLightbox={onOpenLightbox}
									onTogglePause={
										onTogglePauseQueuedItem ? () => onTogglePauseQueuedItem(item.id) : undefined
									}
									onMergeUp={canMergeUp ? () => setMergeConfirmId(item.id) : undefined}
									onRequestRemove={() => setQueueRemoveConfirmId(item.id)}
									onReviewTranslation={
										onReviewTranslation && item.translationHold
											? () => onReviewTranslation(item)
											: undefined
									}
								/>
							</React.Fragment>
						);
					})}
					{/* Final drop zone after all items */}
					<QueueDropZone
						theme={theme}
						isActive={
							dropIndicator?.key === INLINE_QUEUE_KEY &&
							dropIndicator?.index === filteredQueue.length
						}
						onDragOver={() => overDrag(INLINE_QUEUE_KEY, filteredQueue.length)}
					/>
				</div>

				{/* Merge confirmation. Merge holds focus, so Enter accepts. */}
				{mergeConfirmItem && mergeConfirmTarget && (
					<QueuedMergeConfirmModal
						theme={theme}
						upper={mergeConfirmTarget}
						lower={mergeConfirmItem}
						onConfirm={handleConfirmMerge}
						onCancel={() => setMergeConfirmId(null)}
					/>
				)}

				{/* Queue removal confirmation modal */}
				{queueRemoveConfirmId && (
					<Modal
						theme={theme}
						title="Remove Queued Message?"
						priority={MODAL_PRIORITIES.CONFIRM}
						portal
						onClose={() => setQueueRemoveConfirmId(null)}
						width={448}
						initialFocusRef={removeConfirmButtonRef}
						footer={
							<ModalFooter
								theme={theme}
								onCancel={() => setQueueRemoveConfirmId(null)}
								onConfirm={handleConfirmRemove}
								confirmLabel="Remove"
								destructive
								confirmButtonRef={removeConfirmButtonRef}
							/>
						}
					>
						<p className="text-sm" style={{ color: theme.colors.textDim }}>
							This message will be removed from the queue and will not be sent.
						</p>
					</Modal>
				)}

				{/* Force Send confirmation modal */}
				{forceSendConfirmId && forceSendConfirmItem && (
					<Modal
						theme={theme}
						title="Force Send Message?"
						headerIcon={<Hammer className="w-5 h-5" style={{ color: theme.colors.warning }} />}
						priority={MODAL_PRIORITIES.CONFIRM}
						// The queue renders inside the Main Panel. In place, a phone drew
						// this card under the composer with its buttons hidden behind it.
						portal
						onClose={() => setForceSendConfirmId(null)}
						width={448}
						initialFocusRef={forceSendConfirmButtonRef}
						footer={
							<ModalFooter
								theme={theme}
								onCancel={() => setForceSendConfirmId(null)}
								onConfirm={handleConfirmForceSend}
								confirmLabel="Force Send"
								confirmButtonRef={forceSendConfirmButtonRef}
							/>
						}
					>
						<p className="text-sm mb-3" style={{ color: theme.colors.textDim }}>
							This will send the queued message immediately, running in parallel with the other tab
							{forceSendConfirmContext && forceSendConfirmContext.otherBusyTabs.length === 1
								? ''
								: 's'}{' '}
							currently working in this agent.
						</p>
						{forceSendConfirmContext && forceSendConfirmContext.otherBusyTabs.length > 0 && (
							<div className="p-3 rounded" style={{ backgroundColor: theme.colors.bgActivity }}>
								<div
									className="text-xs font-bold tracking-wider mb-2"
									style={{ color: theme.colors.warning }}
								>
									{forceSendConfirmContext.otherBusyTabs.length} OTHER TAB
									{forceSendConfirmContext.otherBusyTabs.length === 1 ? '' : 'S'} WORKING
								</div>
								<ul className="text-sm space-y-1" style={{ color: theme.colors.textMain }}>
									{forceSendConfirmContext.otherBusyTabs.map((tab) => (
										<li key={tab.id} className="flex items-center gap-2">
											<span
												className="inline-block w-2 h-2 rounded-full"
												style={{ backgroundColor: theme.colors.warning }}
											/>
											<span>{tab.displayName}</span>
										</li>
									))}
								</ul>
							</div>
						)}
					</Modal>
				)}

				{showForcedParallelRequired && (
					<ForcedParallelRequiredModal
						theme={theme}
						onClose={() => setShowForcedParallelRequired(false)}
					/>
				)}

				{/* Edit queued message modal */}
				{editItem && onEditQueuedItem && (
					<QueuedItemEditModal
						item={editItem}
						theme={theme}
						onClose={() => setEditItemId(null)}
						onSave={(patch) => onEditQueuedItem(editItem.id, patch)}
						showTurnSettings={editTurnSettings}
						allowImages={editImages}
					/>
				)}
			</>
		);
	}
);

QueuedItemsList.displayName = 'QueuedItemsList';

// ============================================================================
// QueuedItemRow - a single draggable queued item in the inline chat list.
// Uses the shared queue-drag primitives so the handle, press-to-grab feel, and
// grabbed visual effect match the Execution Queue modal exactly.
// ============================================================================

interface QueuedItemRowProps {
	item: QueuedItem;
	index: number;
	theme: Theme;
	canDrag: boolean;
	isDragging: boolean;
	isAnyDragging: boolean;
	onDragStart: () => void;
	onDragEnd: () => void;
	onDragCancel: () => void;
	onDragOver: (gapIndex: number) => void;
	isExpanded: boolean;
	onToggleExpand: () => void;
	isCopied: boolean;
	onCopy: () => void;
	/** Render the message body as markdown. False shows the raw source (Cmd+E). */
	renderMarkdown: boolean;
	onEdit?: () => void;
	showForceSendButton: boolean;
	/** False when the item cannot be forced right now - button renders dimmed but
	 *  stays clickable, so onForceSend can explain what unlocks it. */
	canForceSend: boolean;
	/** Why it can or cannot be forced. Shown as the button's tooltip. */
	forceSendTitle?: string;
	onForceSend: () => void;
	/** Every message here is held, and the list says so once. */
	heldTogether: boolean;
	/** Stop the running turn of this message's tab and send it next. */
	onStopAndSend?: () => void;
	/** Chat steering: offer to inject this message into the turn already running. */
	showSteerButton: boolean;
	/** False when the button is shown dimmed (see shouldOfferSteer): the tooltip
	 *  says why, and a click does nothing. */
	canSteer: boolean;
	/** Why it can or cannot be steered. Shown as the button's tooltip. */
	steerTitle?: string;
	onSteer: () => void;
	onTogglePause?: () => void;
	/** Fold this message into the one above it. Absent when that is not possible. */
	onMergeUp?: () => void;
	onRequestRemove: () => void;
	onOpenLightbox?: (image: string, contextImages?: string[], source?: 'staged' | 'history') => void;
	/** Open the translation review this item is held on. Absent when it is not held on one. */
	onReviewTranslation?: () => void;
}

function QueuedItemRow({
	item,
	index,
	theme,
	canDrag,
	isDragging,
	isAnyDragging,
	onDragStart,
	onDragEnd,
	onDragCancel,
	onDragOver,
	isExpanded,
	onToggleExpand,
	isCopied,
	onCopy,
	renderMarkdown,
	onEdit,
	showForceSendButton,
	heldTogether,
	canForceSend,
	forceSendTitle,
	onForceSend,
	onStopAndSend,
	showSteerButton,
	canSteer,
	steerTitle,
	onSteer,
	onTogglePause,
	onMergeUp,
	onRequestRemove,
	onOpenLightbox,
	onReviewTranslation,
}: QueuedItemRowProps) {
	// Whether the inline thumbnail strip for attached images is expanded. Queued
	// cards are compact, so images stay collapsed behind a click-to-expand toggle.
	const [imagesExpanded, setImagesExpanded] = useState(false);
	const { rowRef, visual, wrapperHandlers, cardHandlers } = useQueueRowDrag({
		index,
		canDrag,
		isDragging,
		isAnyDragging,
		onDragStart,
		onDragEnd,
		onDragCancel,
		onDragOver,
	});
	const { showDragReady, showGrabbed, isDimmed } = visual;
	const studio = useSettingsStore(selectStudioEnabled);

	const isCommand = item.type === 'command';
	const isPaused = !!item.paused;
	// Another computer's message names it; one sent from here says nothing.
	const thisComputer = useThisComputerName();
	const sender = item.originHost !== thisComputer ? item.originHost : undefined;
	const isWaitingForConnection = !!item.waitingForConnection;
	const isAwaitingConsult = !!item.awaitingConsult;
	const isHeldLocally = useIsHeldRetryItem(item.id);
	const isHeldForRetry = isHeldLocally || !!item.hostHeldForRetry;
	const translationHold = item.translationHold;
	// Bounded here too: a hold stored by an older build, or sent by an older host, can be huge.
	const holdReason = boundTranslationHoldReason(translationHold?.reason ?? '');
	// Studio offers the one early send that works now. Into the running turn first, since nothing
	// is lost; stopping the turn only where the agent cannot take a message mid-turn.
	const studioSend: StudioQueuedSend | undefined = canSteer
		? { label: 'Send now', title: steerTitle ?? '', onClick: onSteer }
		: showForceSendButton && canForceSend
			? { label: 'Send now', title: forceSendTitle ?? '', onClick: onForceSend }
			: onStopAndSend &&
				  !isPaused &&
				  !isWaitingForConnection &&
				  !isAwaitingConsult &&
				  // The stopped turn would make room for a message that still cannot go.
				  !translationHold &&
				  // Stopping gives up the retry, and the message it holds with it.
				  !isHeldForRetry
				? {
						label: 'Stop and send',
						title: 'Stop the turn that is running and send this message next',
						onClick: onStopAndSend,
					}
				: undefined;
	const displayText = isCommand ? (item.command ?? '') : (item.text ?? '');
	// A dispatch callback that reached a busy tab waits here like any message, but
	// it is the same `[Maestro dispatch callback]` text the transcript draws as a
	// compact result card. Draw it the same way, so the result looks the same
	// whether the tab was idle or mid-turn when it came back.
	const dispatchCallback = useMemo(
		() => (isCommand ? null : parseDispatchCallbackPrompt(item.text ?? '')),
		[isCommand, item.text]
	);
	const hiddenChars = Math.max(0, displayText.length - QUEUE_PREVIEW_CHARS);
	// Only collapse when collapsing actually buys back screen: a message that is a
	// line or two over the preview costs more in toggle chrome than it saves, so it
	// renders in full with no toggle at all. The callback card has its own expand.
	const isLongMessage = !dispatchCallback && hiddenChars >= QUEUE_COLLAPSE_MIN_HIDDEN_CHARS;
	const visibleText =
		isLongMessage && !isExpanded
			? displayText.substring(0, QUEUE_PREVIEW_CHARS) + '...'
			: displayText;
	// Commands are a fixed name + args pill, so only message bodies go through the
	// markdown stack.
	const showMarkdown = !isCommand && renderMarkdown;
	const accent = isCommand ? theme.colors.success : theme.colors.accent;

	// Review Translation, Force Send and Steer (Studio has its own send): the footer's left group, or a row
	// of their own when they do not fit beside the icon cluster (see the footer).
	const leadingControls = (
		<>
			{onReviewTranslation && (
				<button
					onClick={onReviewTranslation}
					className="flex items-center gap-1 px-2 py-1 rounded text-xs font-medium whitespace-nowrap transition-opacity hover:opacity-80"
					style={{
						backgroundColor: theme.colors.warning + '33',
						color: theme.colors.warning,
					}}
					title={`${holdReason} ${
						translationHold?.unsupported
							? 'Opens the choice; your answer sends this message.'
							: 'Opens the review; accepting it sends this message.'
					}`.trim()}
					data-testid="queued-review-translation"
				>
					<Languages className="w-3.5 h-3.5" />
					{translationHold?.unsupported ? 'Choose How to Continue' : 'Review Translation'}
				</button>
			)}
			{!studio && showForceSendButton && (
				<button
					onClick={onForceSend}
					aria-disabled={!canForceSend}
					className="flex items-center gap-1 px-2 py-1 rounded text-xs font-medium whitespace-nowrap transition-opacity hover:opacity-80"
					style={{
						backgroundColor: theme.colors.warning + (canForceSend ? '33' : '15'),
						color: theme.colors.warning,
						opacity: canForceSend ? 1 : 0.5,
					}}
					title={forceSendTitle}
				>
					<Hammer className="w-3.5 h-3.5" />
					Force Send
				</button>
			)}
			{!studio && showSteerButton && (
				// A styled tooltip, not `title=`: a dimmed Steer button reads as broken
				// unless its reason shows as soon as the pointer lands on it, and the
				// native tooltip waits about a second and often never appears.
				<HoverTooltip theme={theme} label={steerTitle} maxWidth={320}>
					<button
						onClick={canSteer ? onSteer : undefined}
						aria-disabled={!canSteer}
						aria-label={canSteer || !steerTitle ? 'Steer' : `Steer: ${steerTitle}`}
						className={`flex items-center gap-1 px-2 py-1 rounded text-xs font-medium whitespace-nowrap transition-opacity ${canSteer ? 'hover:opacity-80' : 'cursor-not-allowed'}`}
						style={{
							backgroundColor: theme.colors.accent + (canSteer ? '33' : '15'),
							color: theme.colors.accent,
							opacity: canSteer ? 1 : 0.5,
						}}
					>
						<Navigation className="w-3.5 h-3.5" />
						Steer
					</button>
				</HoverTooltip>
			)}
		</>
	);
	const footerRef = useRef<HTMLDivElement>(null);
	const controlsFitOneRow = useOptionalContentFits(footerRef, {
		contentKey: [
			onReviewTranslation,
			studio,
			showForceSendButton,
			showSteerButton,
			onMergeUp,
			onEdit,
			onTogglePause,
		]
			.map((shown) => (shown ? 1 : 0))
			.join(''),
	});

	return (
		<div
			ref={rowRef}
			className="relative mb-2"
			style={{ zIndex: isDragging ? 50 : 1 }}
			{...wrapperHandlers}
		>
			<div
				className="p-3 rounded-lg relative group flex flex-col select-none"
				// Styling hooks only (studio.css), here and on the content and footer below.
				data-queued-card={isDimmed ? 'dimmed' : ''}
				style={{
					backgroundColor: accent + '10',
					borderLeft: `3px solid ${accent}`,
					cursor: canDrag ? (isDragging ? 'grabbing' : 'grab') : 'default',
					...queueDragCardStyle(theme, { isDragging, showGrabbed, isDimmed }),
				}}
				{...cardHandlers}
			>
				{/* Drag handle - only show when draggable */}
				{canDrag && <QueueDragHandle theme={theme} visible={showDragReady || showGrabbed} />}

				{((isPaused && !heldTogether) ||
					sender ||
					isWaitingForConnection ||
					isAwaitingConsult ||
					isHeldForRetry ||
					item.autoDrive ||
					translationHold) && (
					<div
						className={`flex flex-wrap items-center gap-1.5 ${canDrag ? 'pl-4 mb-1.5' : 'mb-1.5'}`}
					>
						{item.autoDrive && (
							<MiniBadge
								label={AUTO_DRIVE_LABEL}
								theme={theme}
								color={theme.colors.accent}
								title={AUTO_DRIVE_QUEUED_TITLE}
							/>
						)}
						{sender && <OriginHostPill hostname={sender} theme={theme} titlePrefix="Sent from" />}
						{isHeldForRetry && <HeldForRetryBadge theme={theme} />}
						{isPaused && !heldTogether && (
							<MiniBadge label="HELD" theme={theme} color={theme.colors.warning} />
						)}
						{translationHold && (
							<MiniBadge
								label="NEEDS TRANSLATION REVIEW"
								theme={theme}
								color={theme.colors.warning}
								title={holdReason}
							/>
						)}
						{isWaitingForConnection && (
							<MiniBadge
								label="WAITING FOR CONNECTION"
								theme={theme}
								color={theme.colors.warning}
								title="This message will run after Maestro reconnects"
							/>
						)}
						{isAwaitingConsult && (
							<MiniBadge
								label="WAITING FOR CONSULT"
								theme={theme}
								color={theme.colors.warning}
								title="This turn finishes once the agent it consulted replies"
							/>
						)}
					</div>
				)}
				{/* Why it is held, in words: with toasts off, this card is the only place it shows. */}
				{translationHold && (
					<div
						className={`text-xs mb-1.5 select-text whitespace-pre-line break-words line-clamp-3 ${canDrag ? 'pl-4' : ''}`}
						style={{ color: theme.colors.textDim }}
						data-testid="queued-translation-hold-reason"
					>
						{holdReason}
					</div>
				)}

				{/* Item content */}
				<div
					data-queued-content
					className={`text-sm break-words ${showMarkdown || dispatchCallback ? '' : 'whitespace-pre-wrap'} ${canDrag ? 'pl-4' : ''}`}
					style={{ color: theme.colors.textMain }}
				>
					{isCommand && (
						<span className="flex items-baseline gap-1 overflow-hidden">
							<span className="shrink-0" style={{ color: theme.colors.success, fontWeight: 600 }}>
								{item.command}
							</span>
							<span
								className="truncate min-w-0"
								style={{
									color: item.commandArgs ? theme.colors.textMain : theme.colors.textDim,
								}}
							>
								{item.commandArgs || item.commandDescription}
							</span>
						</span>
					)}
					{dispatchCallback && <DispatchCallbackCard parsed={dispatchCallback} theme={theme} />}
					{!isCommand &&
						!dispatchCallback &&
						(showMarkdown ? (
							<MarkdownRenderer
								content={visibleText}
								theme={theme}
								onCopy={copyTextWithFlash}
								chatLineBreaks
								chatMath
							/>
						) : (
							visibleText
						))}
				</div>

				{/* Show more/less toggle for long messages */}
				{!isCommand && isLongMessage && (
					<button
						onClick={onToggleExpand}
						className="flex items-center gap-1 mt-2 text-xs px-2 py-1 rounded hover:opacity-70 transition-opacity"
						style={{
							color: theme.colors.accent,
							backgroundColor: theme.colors.bgActivity,
						}}
					>
						{isExpanded ? (
							<>
								<ChevronUp className="w-3 h-3" />
								Show less
							</>
						) : (
							<>
								<ChevronDown className="w-3 h-3" />
								Show all ({formatNumber(hiddenChars)} more characters)
							</>
						)}
					</button>
				)}

				{/* Images: click-to-expand indicator + inline thumbnail strip.
				    Each thumbnail opens the shared full-screen carousel. */}
				{item.images && item.images.length > 0 && (
					<div className={canDrag ? 'pl-4 mt-1.5' : 'mt-1.5'}>
						<button
							type="button"
							onClick={(e) => {
								e.stopPropagation();
								setImagesExpanded((v) => !v);
							}}
							className="flex items-center gap-1 text-xs hover:opacity-80 transition-opacity"
							style={{ color: theme.colors.textDim }}
							title={imagesExpanded ? 'Hide thumbnails' : 'Show thumbnails'}
						>
							<ImageIcon className="w-3.5 h-3.5" />
							<span>
								{item.images.length} image{item.images.length > 1 ? 's' : ''} attached
							</span>
							{imagesExpanded ? (
								<ChevronUp className="w-3 h-3" />
							) : (
								<ChevronDown className="w-3 h-3" />
							)}
						</button>
						{imagesExpanded && (
							<div
								className="flex gap-2 mt-2 overflow-x-auto scrollbar-thin"
								style={{ overscrollBehavior: 'contain' }}
							>
								{item.images.map((img, imgIdx) => (
									<button
										key={`${item.id}-img-${imgIdx}`}
										type="button"
										className="shrink-0 p-0 bg-transparent outline-none focus-visible:ring-2 focus-visible:ring-accent rounded"
										onClick={(e) => {
											e.stopPropagation();
											onOpenLightbox?.(img, item.images, 'history');
										}}
										title="Click to view full size"
									>
										<img
											src={displayImageSrc(img)}
											alt={`Queued attachment ${imgIdx + 1}`}
											className="h-16 rounded border block"
											style={{
												borderColor: theme.colors.border,
												objectFit: 'contain',
												maxWidth: '200px',
												cursor: onOpenLightbox ? 'zoom-in' : 'default',
											}}
										/>
									</button>
								))}
							</div>
						)}
					</div>
				)}

				{/* Bottom footer: the leading controls (Review Translation, Force Send,
				    Steer) on the left, the icon cluster on the right, the turn's pills
				    centered between them. mt-auto pushes the row to the bottom of the
				    flex column. The three-column grid is what puts the pills on the
				    card's true center line the way the finished turn's pills sit on
				    the message's. When the card is too narrow for all three groups,
				    the controls keep their width and the pills give way: off center
				    first, then dropped (FittingPillRow).

				    When even the controls do not fit one row (Review Translation
				    beside Force Send or Steer on a narrow card), the leading controls
				    move to a wrapping row of their own above the footer, so the icon
				    cluster never leaves the card. Measured, not a breakpoint: which
				    controls show varies per card and the font size is a setting. */}
				{!controlsFitOneRow && (
					<div
						className={`mt-auto pt-2 flex flex-wrap items-center gap-2 ${canDrag ? 'pl-4' : ''}`}
					>
						{leadingControls}
					</div>
				)}
				<div
					ref={footerRef}
					className={`${controlsFitOneRow ? 'mt-auto pt-2' : 'pt-1.5'} gap-2 ${FITTING_PILL_GRID} ${canDrag ? 'pl-4' : ''}`}
					data-queued-footer
				>
					<div className="flex items-center gap-2 min-w-0">
						{controlsFitOneRow && leadingControls}
					</div>

					{/* What this item will actually run under. The queue can sit through
					    any number of model/effort changes, so naming the frozen values
					    here is the only way the user can tell which pending message is
					    on the big model. Same pills the finished turn gets. */}
					<FittingPillRow>
						<TurnSettingPills theme={theme} providerLast {...queuedTurnPills(item.turnSettings)} />
					</FittingPillRow>

					{studio ? (
						<StudioQueuedActions
							theme={theme}
							send={studioSend}
							isPaused={isPaused}
							onEdit={onEdit}
							onTogglePause={onTogglePause}
							onMergeUp={onMergeUp}
							onCopy={onCopy}
							onRemove={onRequestRemove}
						/>
					) : (
						<div className="flex items-center justify-end gap-1">
							{/* Merge into the message above */}
							{onMergeUp && (
								<button
									onClick={onMergeUp}
									className="p-1 rounded hover:bg-black/20 transition-colors"
									style={{ color: theme.colors.textDim }}
									title="Merge into the message above (send both as one message)"
									aria-label="Merge into the message above"
								>
									<Merge className="w-3.5 h-3.5" />
								</button>
							)}

							{/* Edit button */}
							{onEdit && (
								<button
									onClick={onEdit}
									className="p-1 rounded hover:bg-black/20 transition-colors"
									style={{ color: theme.colors.textDim }}
									title="Edit message and images"
								>
									<Pencil className="w-3.5 h-3.5" />
								</button>
							)}

							{/* Copy button */}
							<button
								onClick={onCopy}
								className="p-1 rounded hover:bg-black/20 transition-colors"
								style={{ color: isCopied ? theme.colors.success : theme.colors.textDim }}
								title="Copy to clipboard"
							>
								{isCopied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
							</button>

							{/* Hold/Resume button */}
							{onTogglePause && (
								<button
									onClick={onTogglePause}
									className="p-1 rounded hover:bg-black/20 transition-colors"
									style={{ color: isPaused ? theme.colors.warning : theme.colors.textDim }}
									title={
										isPaused
											? 'Resume this message (let it run when its turn comes)'
											: 'Hold this message (skip it until you resume)'
									}
								>
									{isPaused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
								</button>
							)}

							{/* Remove button */}
							<button
								onClick={onRequestRemove}
								className="p-1 rounded hover:bg-black/20 transition-colors"
								style={{ color: theme.colors.textDim }}
								title="Remove from queue"
							>
								<X className="w-4 h-4" />
							</button>
						</div>
					)}
				</div>

				{/* Shimmer effect when grabbed */}
				<QueueDragShimmer theme={theme} visible={showGrabbed} />
			</div>
		</div>
	);
}
