import React, { useState, useEffect, useMemo, useRef, type ReactNode } from 'react';
import {
	X,
	MessageSquare,
	Command,
	Trash2,
	Clock,
	Folder,
	Copy,
	Check,
	Pause,
	Play,
	Pencil,
	Hammer,
	Merge,
} from 'lucide-react';
import { useFocusOnMount, useFocusOnClose } from '../hooks/utils/useFocusAfterRender';
import { useEventListener } from '../hooks/utils/useEventListener';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import type { Session, Theme, QueuedItem, ModalSaveOutcome, QueuedItemEditPatch } from '../types';
import { formatRelativeTime } from '../../shared/formatters';
import { splitFilterTerms } from '../../shared/stringUtils';
import {
	matchesQueueFilter,
	queueFilterNameIndices,
	queueFilterPreview,
} from '../../shared/queueFilter';
import { highlightMatches } from '../utils/highlightMatches';
import { renderFuzzyHighlight } from '../utils/search';
import { isImeComposing } from '../utils/ime';
import { safeClipboardWrite } from '../utils/clipboard';
import { flashCopiedToClipboard } from '../utils/flashCopiedToClipboard';
import { useSettingsStore } from '../stores/settingsStore';
import {
	findQueuedMergeTarget,
	getForceSendEligibility,
	getForceSendTitle,
	shouldOfferForceSend,
	resolveQueuedItemTabName,
	type ForceSendEligibility,
} from '../utils/executionQueue';
import { Modal, ModalFooter } from './ui/Modal';
import { QueuedItemEditModal } from './QueuedItemEditModal';
import { DataviewSourceProvider } from './Markdown/components/DataviewSourceContext';
import { QueuedMergeConfirmModal } from './QueuedMergeConfirmModal';
import { ForcedParallelRequiredModal } from './ForcedParallelRequiredModal';
import { TurnSettingPills } from './ui/TurnSettingPills';
import { FITTING_PILL_GRID, FittingPillRow } from './ui/FittingPillRow';
import { queuedTurnPills } from '../utils/providerTabSessions';
import { AUTO_DRIVE_LABEL, AUTO_DRIVE_QUEUED_TITLE } from '../../shared/autoDrive';
import { MiniBadge } from './ui/MiniBadge';
import { HeldForRetryBadge } from './HeldForRetryBadge';
import { useIsHeldRetryItem } from '../stores/retryStore';
import {
	useQueueReorder,
	useQueueRowDrag,
	QueueDropZone,
	QueueDragHandle,
	QueueDragShimmer,
	queueDragCardStyle,
} from './queue/queueDrag';
import { AgentScopeToggle, type AgentScope } from './queue/AgentScopeToggle';
import { HelpHoverIcon } from './ui/HelpHoverIcon';
import { FilterInput } from './ui/FilterInput';

/** How the queue behaves, shown from the help icon in the scope bar. */
const EXECUTION_QUEUE_HELP =
	'Up/Down selects a message, Enter opens its actions. Drag and drop to reorder (off while a filter is on), or Send Now to run one out of turn. Items are otherwise processed sequentially per agent to prevent file conflicts.';

interface ExecutionQueueBrowserProps {
	isOpen: boolean;
	onClose: () => void;
	sessions: Session[];
	activeSessionId: string | null;
	theme: Theme;
	onRemoveItem: (sessionId: string, itemId: string) => void;
	onSwitchSession: (sessionId: string, tabId?: string) => void;
	onReorderItems?: (sessionId: string, fromIndex: number, toIndex: number) => void;
	onToggleItemPause?: (sessionId: string, itemId: string) => void;
	onEditItem?: (
		sessionId: string,
		itemId: string,
		patch: QueuedItemEditPatch
	) => Promise<ModalSaveOutcome>;
	/** Dispatch a queued item immediately, out of queue order */
	onForceSendItem?: (sessionId: string, itemId: string) => void;
	/** Fold a queued message into the earlier message for the same tab */
	onMergeItem?: (sessionId: string, itemId: string) => void;
}

/**
 * Modal for browsing and managing the execution queue across all sessions.
 * Supports filtering by current project vs global view, and by text.
 */
export function ExecutionQueueBrowser({
	isOpen,
	onClose,
	sessions,
	activeSessionId,
	theme,
	onRemoveItem,
	onSwitchSession,
	onReorderItems,
	onToggleItemPause,
	onEditItem,
	onForceSendItem,
	onMergeItem,
}: ExecutionQueueBrowserProps) {
	const [viewMode, setViewMode] = useState<AgentScope>('current');
	// Force Send awaiting confirmation. Only the parallel case confirms - sending
	// alongside another tab's turn is what can put two agents on the same files.
	const [forceSendConfirm, setForceSendConfirm] = useState<{
		sessionId: string;
		item: QueuedItem;
	} | null>(null);
	const forceSendConfirmButtonRef = useRef<HTMLButtonElement>(null);
	// The item awaiting a merge confirmation, with its owning agent.
	const [mergeConfirm, setMergeConfirm] = useState<{ sessionId: string; itemId: string } | null>(
		null
	);
	// Explainer for a dimmed Send Now that only Forced Parallel Execution unlocks
	const [showForcedParallelRequired, setShowForcedParallelRequired] = useState(false);
	const forcedParallelEnabled = useSettingsStore((s) => s.forcedParallelExecution);
	// The queued item currently being edited (with its owning session), or null.
	// While set, this browser suspends its own Escape layer so the edit modal's
	// layer stack (edit < lightbox < annotator) resolves Escape correctly - the
	// browser sits at a much higher priority (670) than the edit modal (145).
	const [editing, setEditing] = useState<{ sessionId: string; item: QueuedItem } | null>(null);
	// Keyboard cursor over the flattened list of visible rows. Up/Down walk it,
	// Enter opens the action menu for whatever it is sitting on.
	const [selectedIndex, setSelectedIndex] = useState(0);
	const [actionMenuOpen, setActionMenuOpen] = useState(false);
	// Drag-to-reorder orchestration shared with the inline queued-items list.
	// The group key is the sessionId so each session's queue reorders independently.
	const { dragState, dropIndicator, isAnyDragging, startDrag, overDrag, endDrag, cancelDrag } =
		useQueueReorder(onReorderItems);
	const modalRef = useRef<HTMLDivElement>(null);
	// One query for both scopes, so switching tabs keeps it.
	const [filterQuery, setFilterQuery] = useState('');
	const filterTerms = useMemo(() => splitFilterTerms(filterQuery), [filterQuery]);
	const isFiltering = filterTerms.length > 0;
	const filterInputRef = useRef<HTMLInputElement>(null);

	// Sessions with queued items, and the subset this view mode draws.
	const sessionsWithQueues = useMemo(
		() => sessions.filter((s) => s.executionQueue && s.executionQueue.length > 0),
		[sessions]
	);
	// The rows the filter keeps, in run order. `index` stays the item's place in the
	// whole queue: it is the #N on the card and what reordering counts in.
	const matchedQueues = useMemo(
		() =>
			sessionsWithQueues
				.map((session) => ({
					session,
					rows: (session.executionQueue ?? [])
						.map((item, index) => ({
							item,
							index,
							tabLabel: resolveQueuedItemTabName(session, item),
						}))
						.filter(({ item, tabLabel }) =>
							matchesQueueFilter(
								{ ...item, agentName: session.name, tabName: tabLabel },
								filterTerms
							)
						),
				}))
				.filter(({ rows }) => rows.length > 0),
		[sessionsWithQueues, filterTerms]
	);
	const visibleQueues = useMemo(
		() =>
			viewMode === 'current'
				? matchedQueues.filter(({ session }) => session.id === activeSessionId)
				: matchedQueues,
		[matchedQueues, viewMode, activeSessionId]
	);
	// Every visible row, flattened in RENDER order - arrow-key navigation walks
	// this, so it has to be built from the same list the body maps over or the
	// cursor moves somewhere the user is not looking.
	const flatItems = useMemo(
		() => visibleQueues.flatMap(({ session, rows }) => rows.map(({ item }) => ({ session, item }))),
		[visibleQueues]
	);
	const flatIndexById = useMemo(() => {
		const map = new Map<string, number>();
		flatItems.forEach((entry, i) => map.set(entry.item.id, i));
		return map;
	}, [flatItems]);

	// Get total queue count for display
	const totalQueuedItems = useMemo(
		() => sessionsWithQueues.reduce((sum, s) => sum + (s.executionQueue?.length || 0), 0),
		[sessionsWithQueues]
	);

	// What each scope pill counts: the rows it would show under the filter.
	const matchedItems = matchedQueues.reduce((sum, { rows }) => sum + rows.length, 0);
	const currentSessionItems =
		matchedQueues.find(({ session }) => session.id === activeSessionId)?.rows.length ?? 0;

	// Clamp at read time rather than in an effect: an item removed from the
	// queue must not leave the cursor pointing past the end for a render.
	const activeIndex = flatItems.length === 0 ? -1 : Math.min(selectedIndex, flatItems.length - 1);
	const selectedEntry = activeIndex >= 0 ? flatItems[activeIndex] : undefined;
	// The listener is registered once, so it reads the live cursor from a ref
	// instead of closing over a stale one.
	const navRef = useRef<{ count: number; index: number }>({ count: 0, index: -1 });
	navRef.current = { count: flatItems.length, index: activeIndex };

	// Reopening the browser, switching between Current Agent / All Agents, or
	// changing the filter puts the cursor back on the first row of what is now on screen.
	useEffect(() => {
		setSelectedIndex(0);
		if (!isOpen) setActionMenuOpen(false);
	}, [isOpen, viewMode, filterQuery]);

	// Row navigation is handled on the card itself, not on `window`: whatever
	// had focus when the browser opened (the composer textarea, a tab strip)
	// may stop arrow keys from ever reaching the window, and React's own
	// modals stop keydown at their overlay. Focusing the card and listening
	// there makes the keys work no matter what is underneath.
	const handleCardKeyDown = (e: React.KeyboardEvent) => {
		if (e.metaKey || e.ctrlKey || e.altKey) return;
		const target = e.target as HTMLElement | null;
		// A control the user is actually on keeps its own keys: Enter belongs to
		// the focused button, and every key belongs to a text field.
		if (target?.closest('input, textarea, [contenteditable="true"]')) return;
		if (e.key === 'Enter' && target?.closest('button')) return;
		const { count, index } = navRef.current;
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			if (count === 0) return;
			e.preventDefault();
			setSelectedIndex(
				index < 0
					? 0
					: e.key === 'ArrowDown'
						? Math.min(index + 1, count - 1)
						: Math.max(index - 1, 0)
			);
			return;
		}
		if (e.key === 'Enter') {
			if (index < 0) return;
			e.preventDefault();
			setActionMenuOpen(true);
		}
	};

	const hasChildSurface =
		actionMenuOpen ||
		!!editing ||
		!!forceSendConfirm ||
		!!mergeConfirm ||
		showForcedParallelRequired;
	// Land on the card when opening the queue; later renders must not
	// take focus from controls or child surfaces.
	useFocusOnMount(modalRef, 0, isOpen);
	useFocusOnClose(modalRef, hasChildSurface);

	// Cmd/Ctrl+F. Capture on `window`, because Modal stops keydown at its overlay
	// and focus can be on <body> after a focused row button is removed.
	useEventListener(
		'keydown',
		(event) => {
			const e = event as KeyboardEvent;
			if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
			if (e.key.toLowerCase() !== 'f') return;
			e.preventDefault();
			e.stopPropagation();
			filterInputRef.current?.focus();
			filterInputRef.current?.select();
		},
		{ enabled: isOpen && !hasChildSurface, capture: true }
	);
	if (!isOpen) return null;

	// Send now. A plain queue jump goes straight through; running alongside
	// another tab's in-flight turn asks first, since that is the case that can
	// put two agents on the same files.
	const requestForceSend = (
		session: Session,
		item: QueuedItem,
		eligibility: ForceSendEligibility
	) => {
		if (!onForceSendItem) return;
		if (eligibility.requiresParallel) {
			setForceSendConfirm({ sessionId: session.id, item });
			return;
		}
		onForceSendItem(session.id, item.id);
	};

	// What clicking Send Now does: send (or confirm) when allowed, explain the
	// block when only Forced Parallel Execution stands in the way, else nothing.
	const forceSendAction = (
		session: Session,
		item: QueuedItem,
		eligibility: ForceSendEligibility | null
	): (() => void) | undefined => {
		if (!eligibility) return undefined;
		if (eligibility.canForce) return () => requestForceSend(session, item, eligibility);
		if (eligibility.blockedReason === 'needs-forced-parallel')
			return () => setShowForcedParallelRequired(true);
		return undefined;
	};

	// Recomputed at render so the confirm dialog's busy-tab list stays live while open.
	const confirmSession = forceSendConfirm
		? sessions.find((s) => s.id === forceSendConfirm.sessionId)
		: undefined;
	const confirmEligibility =
		confirmSession && forceSendConfirm
			? getForceSendEligibility(confirmSession, forceSendConfirm.item, { forcedParallelEnabled })
			: null;

	// Merge into the earlier message for the same tab. Only offered when there is
	// one: the first message on a tab, a command, a leading-mention message, or a
	// consult hold has nothing to merge with.
	const mergeAction = (session: Session, item: QueuedItem): (() => void) | undefined =>
		onMergeItem && findQueuedMergeTarget(session.executionQueue ?? [], item.id)
			? () => setMergeConfirm({ sessionId: session.id, itemId: item.id })
			: undefined;

	// The pair the merge confirmation shows, read live so the dialog closes on its
	// own if either message runs or is removed while it is open.
	const mergeSession = mergeConfirm
		? sessions.find((s) => s.id === mergeConfirm.sessionId)
		: undefined;
	const mergeLower = mergeConfirm
		? mergeSession?.executionQueue?.find((i) => i.id === mergeConfirm.itemId)
		: undefined;
	const mergeUpper =
		mergeSession && mergeLower
			? findQueuedMergeTarget(mergeSession.executionQueue ?? [], mergeLower.id)
			: null;

	// Actions for the Enter menu, built from the same availability rules the
	// row's own buttons use so the menu can never offer something the card
	// does not.
	const menuActions: QueueItemAction[] = [];
	if (actionMenuOpen && selectedEntry) {
		const { session, item } = selectedEntry;
		const eligibility = onForceSendItem
			? getForceSendEligibility(session, item, { forcedParallelEnabled })
			: null;
		const sendNow = forceSendAction(session, item, eligibility);
		if (sendNow) {
			menuActions.push({
				id: 'send',
				label: 'Send Now',
				icon: <Hammer className="w-4 h-4" />,
				color: theme.colors.warning,
				run: sendNow,
			});
		}
		const merge = mergeAction(session, item);
		if (merge) {
			menuActions.push({
				id: 'merge',
				label: 'Merge into Message Above',
				icon: <Merge className="w-4 h-4" />,
				run: merge,
			});
		}
		if (onEditItem && item.type !== 'command') {
			menuActions.push({
				id: 'edit',
				label: 'Edit',
				icon: <Pencil className="w-4 h-4" />,
				run: () => setEditing({ sessionId: session.id, item }),
			});
		}
		menuActions.push({
			id: 'delete',
			label: 'Delete',
			icon: <Trash2 className="w-4 h-4" />,
			color: theme.colors.error,
			run: () => onRemoveItem(session.id, item.id),
		});
		if (onToggleItemPause) {
			menuActions.push({
				id: 'pause',
				label: item.paused ? 'Resume' : 'Hold',
				icon: item.paused ? <Play className="w-4 h-4" /> : <Pause className="w-4 h-4" />,
				run: () => onToggleItemPause(session.id, item.id),
			});
		}
		menuActions.push({
			id: 'copy',
			label: 'Copy',
			icon: <Copy className="w-4 h-4" />,
			run: () => {
				const text =
					item.type === 'command'
						? [item.command, item.commandArgs].filter(Boolean).join(' ')
						: (item.text ?? '');
				safeClipboardWrite(text).then((ok) => {
					if (ok) flashCopiedToClipboard();
				});
			},
		});
	}

	return (
		<>
			<Modal
				theme={theme}
				title="Execution Queue"
				priority={MODAL_PRIORITIES.EXECUTION_QUEUE_BROWSER || 50}
				onClose={onClose}
				// The layer stack takes Escape before the filter box sees it.
				onEscape={() => (filterQuery ? setFilterQuery('') : onClose())}
				closeOnBackdropClick
				zIndex={50}
				surfaceColor="bgMain"
				resizeKey="execution-queue"
				defaultSize={{ width: 672, height: 640 }}
				minSize={{ width: 520, height: 360 }}
				layerOptions={{ enabled: isOpen && !editing }}
				cardRef={modalRef}
				cardClassName="select-none outline-none"
				contentClassName="flex-1 flex flex-col min-h-0 overflow-hidden"
				onKeyDown={handleCardKeyDown}
				customHeader={
					<div
						className="flex items-center justify-between px-4 py-3 border-b shrink-0"
						style={{ borderColor: theme.colors.border }}
					>
						<div className="flex items-center gap-3">
							<h2 className="text-lg font-semibold" style={{ color: theme.colors.textMain }}>
								Execution Queue
							</h2>
							<span
								className="text-xs px-2 py-0.5 rounded"
								style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
							>
								{totalQueuedItems} total
							</span>
						</div>
						<button
							onClick={onClose}
							className="p-1.5 rounded-md hover:opacity-80 transition-opacity"
							style={{ color: theme.colors.textDim }}
						>
							<X className="w-5 h-5" />
						</button>
					</div>
				}
			>
				{/* View Toggle (Cmd/Ctrl+Shift+[ / ] flips it) */}
				<AgentScopeToggle
					theme={theme}
					scope={viewMode}
					onScopeChange={setViewMode}
					currentCount={currentSessionItems}
					globalCount={matchedItems}
					cycleShortcutEnabled={isOpen && !hasChildSurface}
					filter={
						<FilterInput
							ref={filterInputRef}
							theme={theme}
							value={filterQuery}
							onChange={setFilterQuery}
							placeholder="Filter queue..."
							ariaLabel="Filter queued messages by agent, tab or text"
							width="100%"
							className="max-w-[200px] phone:max-w-none"
							onKeyDown={(e) => {
								// Down leaves the box for the list, on the row already highlighted.
								if (e.key !== 'ArrowDown' || isImeComposing(e)) return;
								e.preventDefault();
								modalRef.current?.focus();
							}}
						/>
					}
					trailing={
						<HelpHoverIcon
							theme={theme}
							label={EXECUTION_QUEUE_HELP}
							ariaLabel="How the execution queue works"
							testId="execution-queue-help"
						/>
					}
				/>

				{/* Queue List */}
				<div className="flex-1 overflow-y-auto p-4 space-y-4">
					{visibleQueues.length === 0 ? (
						<div className="text-center py-12 text-sm" style={{ color: theme.colors.textDim }}>
							{isFiltering ? 'No queued messages match' : 'No items queued'}
							{viewMode === 'current' ? ' for this agent' : ''}
						</div>
					) : (
						visibleQueues.map(({ session, rows }) => (
							<div key={session.id} className="space-y-2">
								{/* Session Header - only show in global view */}
								{viewMode === 'global' && (
									<button
										onClick={() => {
											onSwitchSession(session.id);
											onClose();
										}}
										className="min-w-0 max-w-full text-sm font-medium flex items-center gap-2 hover:underline"
										style={{ color: theme.colors.accent }}
									>
										<Folder className="w-3.5 h-3.5" />
										<span className="truncate" title={session.name}>
											{renderFuzzyHighlight(
												session.name,
												queueFilterNameIndices(session.name, filterTerms)
											)}
										</span>
										<span
											className="text-xs px-1.5 py-0.5 rounded"
											style={{
												backgroundColor: theme.colors.bgActivity,
												color: theme.colors.textDim,
											}}
										>
											{rows.length}
										</span>
									</button>
								)}

								{/* Queue Items */}
								<div className="space-y-0">
									{rows.map(({ item, index, tabLabel }) => {
										// A hosted agent's items offer every action a local one does; the
										// queue services route each to the host. Same rule as QueuedItemsList.
										const forceSend = onForceSendItem
											? getForceSendEligibility(session, item, { forcedParallelEnabled })
											: null;
										const flatIndex = flatIndexById.get(item.id) ?? -1;
										return (
											<React.Fragment key={item.id}>
												{/* Drop indicator before this item */}
												<QueueDropZone
													theme={theme}
													isActive={
														dropIndicator?.key === session.id && dropIndicator?.index === index
													}
													onDragOver={() => overDrag(session.id, index)}
												/>
												<QueueItemRow
													item={item}
													index={index}
													theme={theme}
													isSelected={flatIndex >= 0 && flatIndex === activeIndex}
													onSelect={() => setSelectedIndex(flatIndex)}
													tabLabel={tabLabel}
													filterTerms={filterTerms}
													forceSend={forceSend}
													onForceSend={forceSendAction(session, item, forceSend)}
													onRemove={() => onRemoveItem(session.id, item.id)}
													onMerge={mergeAction(session, item)}
													isPaused={!!item.paused}
													onTogglePause={
														onToggleItemPause
															? () => onToggleItemPause(session.id, item.id)
															: undefined
													}
													onEdit={
														onEditItem && item.type !== 'command'
															? () => setEditing({ sessionId: session.id, item })
															: undefined
													}
													onSwitchToSession={() => {
														onSwitchSession(session.id, item.tabId);
														onClose();
													}}
													isDragging={
														dragState?.key === session.id && dragState?.fromIndex === index
													}
													// A drop between two visible rows is ambiguous when hidden
													// rows sit between them, so a filter turns reordering off.
													canDrag={
														!!onReorderItems &&
														!isFiltering &&
														(session.executionQueue?.length || 0) > 1
													}
													isAnyDragging={isAnyDragging}
													onDragStart={() => startDrag(session.id, index)}
													onDragEnd={endDrag}
													onDragCancel={cancelDrag}
													onDragOverItem={(gapIndex) => overDrag(session.id, gapIndex)}
												/>
											</React.Fragment>
										);
									})}
									{/* Final drop zone after all items */}
									<QueueDropZone
										theme={theme}
										isActive={
											dropIndicator?.key === session.id &&
											dropIndicator?.index === (session.executionQueue?.length || 0)
										}
										onDragOver={() => overDrag(session.id, session.executionQueue?.length || 0)}
									/>
								</div>
							</div>
						))
					)}
				</div>
			</Modal>

			{/* Force Send confirmation - only reached when the item would run
			    alongside another tab's in-flight turn. Sits at CONFIRM priority
			    (above this browser), so Escape resolves to it without the layer
			    suspension the lower-priority edit modal needs. */}
			{forceSendConfirm && confirmEligibility && onForceSendItem && (
				<div onClick={(e) => e.stopPropagation()}>
					<Modal
						theme={theme}
						title="Force Send Message?"
						headerIcon={<Hammer className="w-5 h-5" style={{ color: theme.colors.warning }} />}
						priority={MODAL_PRIORITIES.CONFIRM}
						onClose={() => setForceSendConfirm(null)}
						width={448}
						initialFocusRef={forceSendConfirmButtonRef}
						footer={
							<ModalFooter
								theme={theme}
								onCancel={() => setForceSendConfirm(null)}
								onConfirm={() => {
									onForceSendItem(forceSendConfirm.sessionId, forceSendConfirm.item.id);
									setForceSendConfirm(null);
								}}
								confirmLabel="Force Send"
								confirmButtonRef={forceSendConfirmButtonRef}
							/>
						}
					>
						<p className="text-sm mb-3" style={{ color: theme.colors.textDim }}>
							This will send the queued message immediately, running in parallel with the other tab
							{confirmEligibility.otherBusyTabs.length === 1 ? '' : 's'} currently working in this
							agent.
						</p>
						{confirmEligibility.otherBusyTabs.length > 0 && (
							<div className="p-3 rounded" style={{ backgroundColor: theme.colors.bgActivity }}>
								<div
									className="text-xs font-bold tracking-wider mb-2"
									style={{ color: theme.colors.warning }}
								>
									{confirmEligibility.otherBusyTabs.length} OTHER TAB
									{confirmEligibility.otherBusyTabs.length === 1 ? '' : 'S'} WORKING
								</div>
								<ul className="text-sm space-y-1" style={{ color: theme.colors.textMain }}>
									{confirmEligibility.otherBusyTabs.map((tab) => (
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
				</div>
			)}

			{/* Merge confirmation. Merge holds focus, so Enter accepts. CONFIRM
			    priority puts it above this browser for Escape. */}
			{mergeConfirm && mergeLower && mergeUpper && onMergeItem && (
				<div onClick={(e) => e.stopPropagation()}>
					<DataviewSourceProvider agentId={mergeConfirm.sessionId}>
						<QueuedMergeConfirmModal
							theme={theme}
							upper={mergeUpper}
							lower={mergeLower}
							onConfirm={() => {
								onMergeItem(mergeConfirm.sessionId, mergeConfirm.itemId);
								setMergeConfirm(null);
							}}
							onCancel={() => setMergeConfirm(null)}
						/>
					</DataviewSourceProvider>
				</div>
			)}

			{showForcedParallelRequired && (
				<div onClick={(e) => e.stopPropagation()}>
					<ForcedParallelRequiredModal
						theme={theme}
						onClose={() => setShowForcedParallelRequired(false)}
						onBeforeOpenSetting={onClose}
					/>
				</div>
			)}

			{/* Action menu for the keyboard cursor. Sits at CONFIRM priority, above
			    this browser, so Escape resolves to it without suspending the
			    browser's own layer. */}
			{actionMenuOpen && selectedEntry && (
				<div onClick={(e) => e.stopPropagation()}>
					<QueueItemActionMenu
						theme={theme}
						title={queueItemActionMenuTitle(
							selectedEntry.session,
							resolveQueuedItemTabName(selectedEntry.session, selectedEntry.item)
						)}
						actions={menuActions}
						onClose={() => setActionMenuOpen(false)}
					/>
				</div>
			)}

			{/* Edit modal - rendered outside the card so a click inside it doesn't
			    bubble to the backdrop's onClick (which would close the browser).
			    Stops propagation so backdrop clicks behind it are also contained. */}
			{editing && onEditItem && (
				<div onClick={(e) => e.stopPropagation()}>
					<QueuedItemEditModal
						item={editing.item}
						theme={theme}
						sessionId={editing.sessionId}
						onClose={() => setEditing(null)}
						onSave={(patch) => onEditItem(editing.sessionId, editing.item.id, patch)}
					/>
				</div>
			)}
		</>
	);
}

interface QueueItemRowProps {
	item: QueuedItem;
	index: number;
	theme: Theme;
	/** Row the keyboard cursor is on - Enter opens its action menu */
	isSelected?: boolean;
	/** Clicking the card moves the cursor here */
	onSelect?: () => void;
	/** Live tab name, resolved now rather than read off the item's stale snapshot */
	tabLabel?: string;
	/** Words of the active filter, highlighted in the tab name and the text */
	filterTerms: string[];
	/** Null when the browser has no Force Send handler wired */
	forceSend?: ForceSendEligibility | null;
	/** Sends when allowed; opens the Forced Parallel explainer when that is the only block */
	onForceSend?: () => void;
	onRemove: () => void;
	/** Fold this message into the earlier one for its tab. Absent when there is none. */
	onMerge?: () => void;
	isPaused?: boolean;
	onTogglePause?: () => void;
	onEdit?: () => void;
	onSwitchToSession: () => void;
	isDragging?: boolean;
	canDrag?: boolean;
	isAnyDragging?: boolean;
	onDragStart?: () => void;
	onDragEnd?: () => void;
	onDragCancel?: () => void;
	onDragOverItem?: (dropIndex: number) => void;
}

function QueueItemRow({
	item,
	index,
	theme,
	isSelected = false,
	onSelect,
	tabLabel,
	filterTerms,
	forceSend,
	onForceSend,
	onRemove,
	onMerge,
	isPaused,
	onTogglePause,
	onEdit,
	onSwitchToSession,
	isDragging = false,
	canDrag = false,
	isAnyDragging = false,
	onDragStart,
	onDragEnd,
	onDragCancel,
	onDragOverItem,
}: QueueItemRowProps) {
	const [copied, setCopied] = useState(false);
	const copyResetTimerRef = useRef<NodeJS.Timeout | null>(null);

	// Shared drag mechanics + visual flags (handle, press-to-grab, drop detection).
	const { rowRef, visual, wrapperHandlers, cardHandlers } = useQueueRowDrag({
		index,
		canDrag,
		isDragging,
		isAnyDragging,
		onDragStart: () => onDragStart?.(),
		onDragEnd: () => onDragEnd?.(),
		onDragCancel: () => onDragCancel?.(),
		onDragOver: (gapIndex) => onDragOverItem?.(gapIndex),
	});
	const { showDragReady, showGrabbed, isDimmed } = visual;

	const isCommand = item.type === 'command';
	const isWaitingForConnection = !!item.waitingForConnection;
	const isAwaitingConsult = !!item.awaitingConsult;
	const isHeldLocally = useIsHeldRetryItem(item.id);
	const isHeldForRetry = isHeldLocally || !!item.hostHeldForRetry;
	// Read up to the first 4k characters and let CSS line-clamp cap the card at
	// three lines. The native ellipsis fills the space without wrapping past the
	// card, so longer messages show as much as fits rather than a hard 100-char cut.
	const displayText =
		(isCommand ? item.command : queueFilterPreview(item.text ?? '', filterTerms).slice(0, 4000)) ??
		'';

	// formatRelativeTime steps up through m / h / d and finally a date, so an
	// item that has sat in the queue for days reads "3d ago" instead of "4340m ago".
	const timeDisplay = formatRelativeTime(item.timestamp);

	// Send Now stays visible (dimmed) only when the block is something the user
	// can go fix - see shouldOfferForceSend. A target tab that is already
	// mid-turn hides it, because the item is simply next in line.
	const canForceSend = !!forceSend?.canForce && !!onForceSend;
	const showForceSend = shouldOfferForceSend(forceSend);
	const forceSendTitle = forceSend ? getForceSendTitle(forceSend) : undefined;

	// Cleanup copy-feedback timer on unmount
	useEffect(() => {
		return () => {
			if (copyResetTimerRef.current) {
				clearTimeout(copyResetTimerRef.current);
			}
		};
	}, []);

	// Keep the keyboard cursor on screen as it walks past the visible window.
	useEffect(() => {
		if (isSelected) rowRef.current?.scrollIntoView({ block: 'nearest' });
	}, [isSelected, rowRef]);

	return (
		<div
			ref={rowRef}
			className="relative my-1"
			style={{
				zIndex: isDragging ? 50 : 1,
			}}
			{...wrapperHandlers}
		>
			<div
				className="flex items-start gap-3 px-3 py-2.5 rounded-lg border group select-none"
				data-selected={isSelected ? 'true' : undefined}
				onClick={() => onSelect?.()}
				style={{
					backgroundColor: isDragging ? theme.colors.bgMain : theme.colors.bgSidebar,
					borderColor: isDragging
						? theme.colors.accent
						: showGrabbed
							? theme.colors.accent + '80'
							: isSelected
								? theme.colors.accent
								: theme.colors.border,
					boxShadow: isSelected && !isDragging ? `0 0 0 1px ${theme.colors.accent}` : undefined,
					cursor: canDrag ? (isDragging ? 'grabbing' : 'grab') : 'default',
					...queueDragCardStyle(theme, { isDragging, showGrabbed, isDimmed }),
				}}
				{...cardHandlers}
			>
				{/* Drag handle indicator */}
				{canDrag && <QueueDragHandle theme={theme} visible={showDragReady || showGrabbed} />}

				{/* Position indicator */}
				<span
					// Monospace on purpose: these are #1..#N in a fixed 5px-wide slot,
					// and proportional digits would make the column ragged.
					className="text-xs font-mono mt-0.5 shrink-0 w-5 text-center transition-all duration-200"
					style={{
						color: theme.colors.textDim,
						transform: showGrabbed ? 'scale(1.1)' : 'scale(1)',
						fontWeight: showGrabbed ? 600 : 400,
					}}
				>
					#{index + 1}
				</span>

				{/* Type icon */}
				<div
					className="mt-0.5 shrink-0 transition-transform duration-200"
					style={{
						transform: showGrabbed ? 'scale(1.1)' : 'scale(1)',
					}}
				>
					{isCommand ? (
						<Command className="w-4 h-4" style={{ color: theme.colors.warning }} />
					) : (
						<MessageSquare className="w-4 h-4" style={{ color: theme.colors.accent }} />
					)}
				</div>

				{/* Content */}
				<div className="flex-1 min-w-0">
					<div className="flex flex-wrap items-center gap-2">
						{tabLabel && (
							<button
								onClick={(e) => {
									e.stopPropagation();
									onSwitchToSession();
								}}
								// Prose label, not code - see ExecutionQueueIndicator.
								className="truncate min-w-0 max-w-full text-xs px-1.5 py-0.5 rounded hover:opacity-80 transition-opacity cursor-pointer"
								style={{
									backgroundColor: theme.colors.accent + '25',
									color: theme.colors.textMain,
								}}
								title="Jump to this session"
							>
								{renderFuzzyHighlight(tabLabel, queueFilterNameIndices(tabLabel, filterTerms))}
							</button>
						)}
						<span
							className="text-xs whitespace-nowrap flex items-center gap-1"
							style={{ color: theme.colors.textDim }}
						>
							<Clock className="w-3 h-3" />
							{timeDisplay}
						</span>
						{/* Status badges sit on the card's right edge, over the action
						    buttons, so they line up down the list whatever the tab name's
						    length. */}
						<div className="ml-auto flex flex-wrap items-center justify-end gap-2 empty:hidden">
							{item.autoDrive && (
								<MiniBadge
									label={AUTO_DRIVE_LABEL}
									theme={theme}
									color={theme.colors.accent}
									title={AUTO_DRIVE_QUEUED_TITLE}
								/>
							)}
							{isHeldForRetry && <HeldForRetryBadge theme={theme} />}
							{isPaused && <MiniBadge label="HELD" theme={theme} color={theme.colors.warning} />}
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
					</div>
					<div
						className={`mt-1 text-sm line-clamp-3 break-words ${isCommand ? 'font-mono' : ''}`}
						style={{ color: theme.colors.textMain }}
					>
						{highlightMatches(displayText, filterTerms, theme.colors.accent)}
					</div>
					{isCommand && item.commandDescription && (
						<div className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
							{highlightMatches(item.commandDescription, filterTerms, theme.colors.accent)}
						</div>
					)}
					{item.images && item.images.length > 0 && (
						<div
							className="text-xs mt-1 flex items-center gap-1"
							style={{ color: theme.colors.textDim }}
						>
							+ {item.images.length} image{item.images.length > 1 ? 's' : ''}
						</div>
					)}

					{/* Action buttons - a horizontal row along the bottom of the card,
					    always visible, matching the inline queued-item footer in the AI
					    chat: Send Now on the left, controls on the right. Stacking these
					    vertically forced every card to reserve the height of the whole
					    button column, which wasted space on the short messages that make
					    up most of the queue. FITTING_PILL_GRID keeps the pills on the
					    card's center line, like the inline queue footer and the finished
					    turn's pills, and drops them when the card is too narrow. */}
					<div className={`mt-1.5 gap-1 ${FITTING_PILL_GRID}`}>
						<div className="flex items-center gap-1 min-w-0">
							{showForceSend && (
								<button
									onClick={(e) => {
										e.stopPropagation();
										onForceSend?.();
									}}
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
									Send Now
								</button>
							)}
						</div>
						{/* The model/effort frozen when this item was queued - what it
						    will spawn under, no matter what is selected by the time the
						    queue reaches it. */}
						<FittingPillRow>
							<TurnSettingPills
								theme={theme}
								providerLast
								{...queuedTurnPills(item.turnSettings)}
							/>
						</FittingPillRow>
						<div className="flex items-center justify-end gap-1">
							{onMerge && (
								<button
									onClick={(e) => {
										e.stopPropagation();
										onMerge();
									}}
									className="p-1.5 rounded hover:bg-black/20 transition-all"
									style={{ color: theme.colors.textDim }}
									title="Merge into the earlier message for this tab (send both as one message)"
									aria-label="Merge into the message above"
								>
									<Merge className="w-4 h-4" />
								</button>
							)}
							{onEdit && (
								<button
									onClick={(e) => {
										e.stopPropagation();
										onEdit();
									}}
									className="p-1.5 rounded hover:bg-black/20 transition-all"
									style={{ color: theme.colors.textDim }}
									title="Edit message and images"
								>
									<Pencil className="w-4 h-4" />
								</button>
							)}
							{onTogglePause && (
								<button
									onClick={(e) => {
										e.stopPropagation();
										onTogglePause();
									}}
									className="p-1.5 rounded hover:bg-black/20 transition-all"
									style={{ color: isPaused ? theme.colors.warning : theme.colors.textDim }}
									title={
										isPaused ? 'Resume this message' : 'Hold this message (skip until resumed)'
									}
								>
									{isPaused ? <Play className="w-4 h-4" /> : <Pause className="w-4 h-4" />}
								</button>
							)}
							<button
								onClick={(e) => {
									e.stopPropagation();
									onRemove();
								}}
								className="p-1.5 rounded hover:bg-red-500/20 transition-all"
								style={{ color: theme.colors.error }}
								title="Remove from queue"
							>
								<Trash2 className="w-4 h-4" />
							</button>
							<button
								onClick={(e) => {
									e.stopPropagation();
									const text =
										item.type === 'command'
											? [item.command, item.commandArgs].filter(Boolean).join(' ')
											: (item.text ?? '');
									safeClipboardWrite(text).then((ok) => {
										if (ok) {
											setCopied(true);
											if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
											copyResetTimerRef.current = setTimeout(() => setCopied(false), 1500);
										}
									});
								}}
								className="p-1.5 rounded hover:bg-black/20 transition-all"
								style={{ color: copied ? theme.colors.success : theme.colors.textDim }}
								title="Copy to clipboard"
							>
								{copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
							</button>
						</div>
					</div>
				</div>
			</div>

			{/* Shimmer effect when grabbed */}
			<QueueDragShimmer theme={theme} visible={showGrabbed} />
		</div>
	);
}

/**
 * Title for the action menu: which agent owns the message and which tab it
 * will run in. A queue position means nothing to the user - two agents both
 * have a #1 - so name the thing instead of numbering it.
 */
function queueItemActionMenuTitle(session: Session, tabLabel?: string): string {
	return tabLabel ? `${session.name} \u00b7 ${tabLabel}` : session.name;
}

interface QueueItemAction {
	id: string;
	label: string;
	icon: ReactNode;
	/** Accent for the row (destructive red, Send Now amber). Defaults to body text. */
	color?: string;
	run: () => void;
}

/**
 * Small action list for the queued item under the keyboard cursor. Up/Down
 * choose, Enter runs, Escape closes (via the layer stack). Keys are read off
 * the window rather than a focused element so the menu works no matter where
 * focus landed when it opened.
 */
function QueueItemActionMenu({
	theme,
	title,
	actions,
	onClose,
}: {
	theme: Theme;
	/** Which message this is: the owning agent and the tab it will run in */
	title: string;
	actions: QueueItemAction[];
	onClose: () => void;
}) {
	const [index, setIndex] = useState(0);
	const listRef = useRef<HTMLDivElement>(null);
	const activeIndex = actions.length === 0 ? -1 : Math.min(index, actions.length - 1);

	const runAction = (action: QueueItemAction) => {
		onClose();
		action.run();
	};

	// Keys are handled on the list element rather than on `window`: Modal stops
	// keydown at its overlay, so a window listener never sees an arrow key
	// pressed inside a modal. The list takes initial focus, so the keys work
	// the moment the menu opens.
	const handleKeyDown = (e: React.KeyboardEvent) => {
		if (e.metaKey || e.ctrlKey || e.altKey) return;
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			if (actions.length === 0) return;
			e.preventDefault();
			setIndex(
				e.key === 'ArrowDown'
					? Math.min(activeIndex + 1, actions.length - 1)
					: Math.max(activeIndex - 1, 0)
			);
			return;
		}
		if (e.key === 'Enter') {
			if (activeIndex < 0) return;
			e.preventDefault();
			runAction(actions[activeIndex]);
		}
	};

	return (
		<Modal
			theme={theme}
			title={title}
			priority={MODAL_PRIORITIES.CONFIRM}
			onClose={onClose}
			width={320}
			closeOnBackdropClick
			contentClassName="p-2 overflow-y-auto flex-1"
			testId="queue-item-action-menu"
			initialFocusRef={listRef}
			footer={
				<div
					data-shortcut-hint=""
					className="text-xs w-full text-center"
					style={{ color: theme.colors.textDim }}
				>
					Up/Down to choose, Enter to run
				</div>
			}
		>
			<div
				ref={listRef}
				tabIndex={-1}
				onKeyDown={handleKeyDown}
				data-testid="queue-action-list"
				className="flex flex-col gap-0.5 outline-none"
				role="menu"
			>
				{actions.map((action, i) => (
					<button
						key={action.id}
						role="menuitem"
						data-testid={`queue-action-${action.id}`}
						data-selected={i === activeIndex ? 'true' : undefined}
						onClick={() => runAction(action)}
						onMouseEnter={() => setIndex(i)}
						className="flex items-center gap-2 px-2.5 py-2 rounded text-sm text-left transition-colors"
						style={{
							backgroundColor: i === activeIndex ? theme.colors.accent + '25' : 'transparent',
							color: action.color ?? theme.colors.textMain,
						}}
					>
						{action.icon}
						{action.label}
					</button>
				))}
			</div>
		</Modal>
	);
}
