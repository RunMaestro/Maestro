import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
	X,
	MessageSquare,
	Pencil,
	Trash2,
	Send,
	Image as ImageIcon,
	MousePointer2,
} from 'lucide-react';
import type { Theme } from '../types';
import type { DraftMessageSummary } from '../../shared/draftCommands';
import { Checkbox } from './ui/Checkbox';
import { Modal } from './ui/Modal';
import { ConfirmModal } from './ConfirmModal';
import { AgentScopeToggle, type AgentScope } from './queue/AgentScopeToggle';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { useModalStore, selectModalOpen } from '../stores/modalStore';
import { useSessionStore } from '../stores/sessionStore';
import { notifyCenterFlash } from '../stores/centerFlashStore';
import { useFocusOnClose } from '../hooks/utils/useFocusAfterRender';
import { useScrollIntoView } from '../hooks/ui/useScrollIntoView';
import { useWindowContextOptional } from '../contexts/WindowContext';
import { scopeSessionsToOwningWindow } from '../utils/windowTargets';
import { jumpToAgent } from '../services/agentNavigation';
import { isImeComposing } from '../utils/ime';
import { isTextEntryTarget } from '../utils/messageScrollNavigation';
import {
	collectDraftMessages,
	deleteDraftMessages,
	editDraftMessage,
	sendDraftMessages,
} from '../services/draftMessages';

const rowId = (tabId: string) => `draft-option-${tabId}`;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** A Send or Delete waiting on the user's confirmation, with the tabs it acts on. */
interface PendingAction {
	kind: 'send' | 'delete';
	tabIds: string[];
}

/**
 * Mounted once at the app root; renders the review only while it is open, so a
 * closed modal holds no session subscription.
 */
export function DraftMessagesModalHost({ theme }: { theme: Theme }) {
	const isOpen = useModalStore(selectModalOpen('draftMessages'));
	if (!isOpen) return null;
	return (
		<DraftMessagesModal
			theme={theme}
			onClose={() => useModalStore.getState().closeModal('draftMessages')}
		/>
	);
}

interface DraftMessagesModalProps {
	theme: Theme;
	onClose: () => void;
}

/**
 * Review every unsent draft across agents before sending them (Cmd+K ->
 * "Review All Draft Messages"). Laid out like the Execution Queue: a count in the
 * header, the Current Agent / All Agents bar, one card per draft. Drafts can be
 * edited and deleted in place; a checked set (or all of them) is sent or
 * deleted behind a confirmation. All of it runs through `services/draftMessages`,
 * the same functions `maestro-cli drafts` calls.
 */
export function DraftMessagesModal({ theme, onClose }: DraftMessagesModalProps) {
	const sessions = useSessionStore((s) => s.sessions);
	const ownsSession = useWindowContextOptional()?.ownsSession;
	const activeSessionId = useSessionStore((s) => s.activeSessionId);

	// The command is "Review ALL Draft Messages", so the review opens on every agent.
	const [scope, setScope] = useState<AgentScope>('global');
	const [selected, setSelected] = useState<Set<string>>(() => new Set());
	const [cursor, setCursor] = useState(0);
	const [editing, setEditing] = useState<{ tabId: string; text: string } | null>(null);
	const [pending, setPending] = useState<PendingAction | null>(null);
	const listRef = useRef<HTMLDivElement>(null);

	// Only this window's agents: another window's drafts are typed into ITS store,
	// and the copy here is stale.
	const readDrafts = () =>
		collectDraftMessages(
			scopeSessionsToOwningWindow(useSessionStore.getState().sessions, ownsSession)
		);
	const allDrafts = useMemo(
		() => collectDraftMessages(scopeSessionsToOwningWindow(sessions, ownsSession)),
		[sessions, ownsSession]
	);
	const currentCount = useMemo(
		() => allDrafts.filter((d) => d.agentId === activeSessionId).length,
		[allDrafts, activeSessionId]
	);
	const visible = useMemo(
		() =>
			scope === 'current' ? allDrafts.filter((d) => d.agentId === activeSessionId) : allDrafts,
		[allDrafts, scope, activeSessionId]
	);
	// Grouped by agent, keeping collect order (agent order, then tab order).
	const groups = useMemo(() => {
		const byAgent = new Map<
			string,
			{ agentId: string; agentName: string; drafts: DraftMessageSummary[] }
		>();
		for (const draft of visible) {
			const group = byAgent.get(draft.agentId) ?? {
				agentId: draft.agentId,
				agentName: draft.agentName,
				drafts: [],
			};
			group.drafts.push(draft);
			byAgent.set(draft.agentId, group);
		}
		return [...byAgent.values()];
	}, [visible]);

	// A checked draft that was sent, deleted or scoped out of view is not acted on.
	const visibleSelected = useMemo(
		() => visible.filter((d) => selected.has(d.tabId)).map((d) => d.tabId),
		[visible, selected]
	);
	const allVisibleSelected = visible.length > 0 && visibleSelected.length === visible.length;
	const someVisibleSelected = visibleSelected.length > 0 && !allVisibleSelected;

	// Clamp at read time: a draft sent from under the cursor must not leave it past the end.
	const activeIndex = visible.length === 0 ? -1 : Math.min(cursor, visible.length - 1);

	// Instant, so a held arrow key steps instead of lurching.
	const rowRefs = useScrollIntoView(true, activeIndex, visible.length, 'auto');

	useEffect(() => setCursor(0), [scope]);

	// Take focus back from a closing confirm or edit, or the arrow keys stop working.
	useFocusOnClose(listRef, !!pending || !!editing);

	const toggle = (tabId: string) =>
		setSelected((prev) => {
			const next = new Set(prev);
			if (next.has(tabId)) next.delete(tabId);
			else next.add(tabId);
			return next;
		});

	const toggleAll = () =>
		setSelected((prev) => {
			const next = new Set(prev);
			for (const draft of visible) {
				if (allVisibleSelected) next.delete(draft.tabId);
				else next.add(draft.tabId);
			}
			return next;
		});

	const startEdit = (draft: DraftMessageSummary) => {
		saveEdit();
		setEditing({ tabId: draft.tabId, text: draft.text });
	};

	// Only Cancel and Escape discard an edit. Every other way out of it (another
	// row, Send, Delete, jumping away, the close button) keeps what was typed.
	const saveEdit = () => {
		if (!editing) return;
		editDraftMessage(editing.tabId, editing.text);
		setEditing(null);
	};

	/**
	 * Ask to send or delete. Saves an open edit first, so a Send sends the text on
	 * screen; that save can leave a tab with no draft, which is then not offered.
	 */
	const requestAction = (kind: PendingAction['kind'], tabIds: string[]) => {
		saveEdit();
		const live = new Set(readDrafts().map((d) => d.tabId));
		const actionable = tabIds.filter((id) => live.has(id));
		if (actionable.length > 0) setPending({ kind, tabIds: actionable });
	};

	const closeKeepingEdit = () => {
		saveEdit();
		onClose();
	};

	const runPending = () => {
		if (!pending) return;
		const outcome =
			pending.kind === 'send'
				? sendDraftMessages(pending.tabIds, undefined, true)
				: deleteDraftMessages(pending.tabIds);
		setSelected((prev) => {
			const next = new Set(prev);
			for (const draft of outcome.drafts) next.delete(draft.tabId);
			return next;
		});
		const n = outcome.drafts.length;
		notifyCenterFlash({
			message:
				pending.kind === 'send' ? `Sent ${plural(n, 'draft')}` : `Deleted ${plural(n, 'draft')}`,
			color: pending.kind === 'send' ? 'green' : 'theme',
		});
		// A send that empties every composer leaves nothing to review.
		if (pending.kind === 'send' && readDrafts().length === 0) onClose();
	};

	const jumpTo = (agentId: string, tabId?: string) => {
		saveEdit();
		jumpToAgent(agentId, tabId ? { tabId } : {});
		onClose();
	};

	// Escape backs out of an edit before it closes the review.
	const handleEscape = () => {
		if (editing) setEditing(null);
		else onClose();
	};

	// Row keys live on the list and Select all, not `window`: Modal stops keydown at
	// its overlay. A check box is not a text field, so the keys still work from one.
	const handleListKeyDown = (e: React.KeyboardEvent) => {
		const target = e.target as HTMLElement | null;
		if (isTextEntryTarget(target)) return;
		if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'a') {
			e.preventDefault();
			toggleAll();
			return;
		}
		if (e.metaKey || e.ctrlKey || e.altKey) return;
		// Space ticks the box that has focus. Enter and Space press a focused button.
		if (e.key === ' ' && target?.closest('input')) return;
		if ((e.key === 'Enter' || e.key === ' ') && target?.closest('button')) return;
		const draft = activeIndex >= 0 ? visible[activeIndex] : undefined;
		switch (e.key) {
			case 'ArrowDown':
			case 'ArrowUp':
				if (visible.length === 0) return;
				e.preventDefault();
				// Focus leaves the box or button behind, or Space would still act on it.
				listRef.current?.focus({ preventScroll: true });
				setCursor(
					activeIndex < 0
						? 0
						: e.key === 'ArrowDown'
							? Math.min(activeIndex + 1, visible.length - 1)
							: Math.max(activeIndex - 1, 0)
				);
				return;
			case ' ':
				if (!draft) return;
				e.preventDefault();
				toggle(draft.tabId);
				return;
			case 'Enter':
				if (!draft) return;
				e.preventDefault();
				startEdit(draft);
				return;
			case 'Backspace':
			case 'Delete':
				if (!draft) return;
				e.preventDefault();
				requestAction('delete', [draft.tabId]);
				return;
		}
	};

	const pendingDrafts = pending ? allDrafts.filter((d) => pending.tabIds.includes(d.tabId)) : [];

	const header = (
		<>
			<div
				className="flex items-center justify-between px-4 py-3 border-b"
				style={{ borderColor: theme.colors.border }}
			>
				<div className="flex items-center gap-3">
					<h2 className="text-lg font-semibold" style={{ color: theme.colors.textMain }}>
						Draft Messages
					</h2>
					<span
						className="text-xs px-2 py-0.5 rounded"
						style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
					>
						{plural(allDrafts.length, 'draft')}
					</span>
				</div>
				<button
					onClick={closeKeepingEdit}
					className="p-1.5 rounded-md hover:opacity-80 transition-opacity"
					style={{ color: theme.colors.textDim }}
					aria-label="Close"
				>
					<X className="w-5 h-5" />
				</button>
			</div>
			<AgentScopeToggle
				theme={theme}
				scope={scope}
				onScopeChange={setScope}
				currentCount={currentCount}
				globalCount={allDrafts.length}
				cycleShortcutEnabled={!editing && !pending}
				trailing={
					<label
						className="flex items-center gap-2 text-xs cursor-pointer"
						style={{ color: theme.colors.textDim }}
						onKeyDown={handleListKeyDown}
					>
						<Checkbox
							theme={theme}
							checked={allVisibleSelected}
							indeterminate={someVisibleSelected}
							onChange={toggleAll}
							disabled={visible.length === 0}
							aria-label="Select all drafts"
						/>
						Select all
					</label>
				}
			/>
		</>
	);

	const footer = (
		<div className="w-full flex items-center justify-between gap-4 phone:gap-2 whitespace-nowrap">
			<div className="min-w-0">
				<div className="text-sm" style={{ color: theme.colors.textMain }}>
					{visibleSelected.length} of {visible.length} selected
				</div>
				<div
					className="text-xs truncate"
					style={{ color: theme.colors.textDim }}
					data-shortcut-hint
				>
					Up/Down moves, Space checks, Enter edits, Delete removes, {'⌘'}A checks all
				</div>
			</div>
			<div className="flex items-center gap-2 shrink-0">
				<button
					onClick={() => requestAction('delete', visibleSelected)}
					disabled={visibleSelected.length === 0}
					className="px-3 py-1.5 rounded-md border text-sm font-medium flex items-center gap-1.5 disabled:opacity-40"
					style={{ borderColor: theme.colors.error, color: theme.colors.error }}
				>
					<Trash2 className="w-3.5 h-3.5" />
					Delete {visibleSelected.length > 0 ? visibleSelected.length : ''}
					{'…'}
				</button>
				<button
					onClick={() => requestAction('send', visibleSelected)}
					disabled={visibleSelected.length === 0}
					className="px-3 py-1.5 rounded-md text-sm font-semibold flex items-center gap-1.5 disabled:opacity-40"
					style={{ backgroundColor: theme.colors.accent, color: theme.colors.accentForeground }}
				>
					<Send className="w-3.5 h-3.5" />
					Send {visibleSelected.length > 0 ? visibleSelected.length : ''}
					{'…'}
				</button>
			</div>
		</div>
	);

	return (
		<>
			<Modal
				theme={theme}
				title="Draft Messages"
				priority={MODAL_PRIORITIES.DRAFT_MESSAGES}
				onClose={handleEscape}
				customHeader={header}
				footer={footer}
				resizeKey="draft-messages"
				defaultSize={{ width: 672, height: 640 }}
				minSize={{ width: 520, height: 360 }}
				initialFocusRef={listRef}
				contentClassName="flex-1 min-h-0 overflow-y-auto select-none"
				testId="draft-messages-modal"
			>
				<div
					ref={listRef}
					tabIndex={-1}
					onKeyDown={handleListKeyDown}
					className="p-4 space-y-4 outline-none"
					role="listbox"
					aria-multiselectable="true"
					aria-label="Draft messages"
					aria-activedescendant={activeIndex >= 0 ? rowId(visible[activeIndex].tabId) : undefined}
				>
					{groups.length === 0 ? (
						<div className="text-center py-12 text-sm" style={{ color: theme.colors.textDim }}>
							No draft messages{scope === 'current' ? ' for this agent' : ''}
						</div>
					) : (
						groups.map((group) => (
							<div key={group.agentId} className="space-y-2">
								{scope === 'global' && (
									<button
										onClick={() => jumpTo(group.agentId)}
										className="min-w-0 max-w-full text-sm font-medium flex items-center gap-2 hover:underline"
										style={{ color: theme.colors.accent }}
									>
										<span className="truncate" title={group.agentName}>
											{group.agentName}
										</span>
										<span
											className="text-xs px-1.5 py-0.5 rounded"
											style={{
												backgroundColor: theme.colors.bgActivity,
												color: theme.colors.textDim,
											}}
										>
											{group.drafts.length}
										</span>
									</button>
								)}
								{group.drafts.map((draft) => (
									<DraftRow
										key={draft.tabId}
										theme={theme}
										draft={draft}
										rowRef={(el) => {
											rowRefs.current[visible.indexOf(draft)] = el;
										}}
										isCursor={visible[activeIndex]?.tabId === draft.tabId}
										isChecked={selected.has(draft.tabId)}
										editText={editing?.tabId === draft.tabId ? editing.text : null}
										onFocusRow={() => setCursor(visible.findIndex((d) => d.tabId === draft.tabId))}
										onToggle={() => toggle(draft.tabId)}
										onEdit={() => startEdit(draft)}
										onEditTextChange={(text) => setEditing({ tabId: draft.tabId, text })}
										onSaveEdit={saveEdit}
										onCancelEdit={() => setEditing(null)}
										onDelete={() => requestAction('delete', [draft.tabId])}
										onJump={() => jumpTo(draft.agentId, draft.tabId)}
									/>
								))}
							</div>
						))
					)}
				</div>
			</Modal>

			{pending && (
				<ConfirmModal
					theme={theme}
					title={
						pending.kind === 'send'
							? `Send ${plural(pendingDrafts.length, 'draft')}?`
							: `Delete ${plural(pendingDrafts.length, 'draft')}?`
					}
					message={
						pending.kind === 'send'
							? 'Each draft goes to its own tab, queued behind any work that agent already has. The tabs stay in the background.'
							: 'This clears the text, staged images and Design Mode picks from these tabs. It cannot be undone.'
					}
					destructive={pending.kind === 'delete'}
					confirmLabel={
						pending.kind === 'send'
							? `Send ${pendingDrafts.length}`
							: `Delete ${pendingDrafts.length}`
					}
					headerIcon={
						pending.kind === 'send' ? (
							<Send className="w-4 h-4" style={{ color: theme.colors.accent }} />
						) : undefined
					}
					onConfirm={runPending}
					onClose={() => setPending(null)}
				>
					<ul className="mt-3 space-y-1 max-h-48 overflow-y-auto text-xs">
						{pendingDrafts.map((draft) => (
							<li key={draft.tabId} className="flex items-center gap-2">
								<span
									className="w-2 h-2 rounded-full shrink-0"
									style={{
										backgroundColor: draft.waits ? theme.colors.warning : theme.colors.success,
									}}
								/>
								<span className="truncate" style={{ color: theme.colors.textMain }}>
									{draft.agentName} {'›'} {draft.tabName}
								</span>
								{pending.kind === 'send' && (
									<span className="ml-auto shrink-0" style={{ color: theme.colors.textDim }}>
										{draft.waits ? 'queues, agent busy' : 'sends now'}
									</span>
								)}
							</li>
						))}
					</ul>
				</ConfirmModal>
			)}
		</>
	);
}

interface DraftRowProps {
	theme: Theme;
	draft: DraftMessageSummary;
	rowRef: React.Ref<HTMLDivElement>;
	isCursor: boolean;
	isChecked: boolean;
	/** The text being edited, or null when the row is not in edit mode. */
	editText: string | null;
	onFocusRow: () => void;
	onToggle: () => void;
	onEdit: () => void;
	onEditTextChange: (text: string) => void;
	onSaveEdit: () => void;
	onCancelEdit: () => void;
	onDelete: () => void;
	onJump: () => void;
}

/** One draft card, styled like an Execution Queue row. */
function DraftRow({
	theme,
	draft,
	rowRef,
	isCursor,
	isChecked,
	editText,
	onFocusRow,
	onToggle,
	onEdit,
	onEditTextChange,
	onSaveEdit,
	onCancelEdit,
	onDelete,
	onJump,
}: DraftRowProps) {
	const isEditing = editText !== null;
	const highlighted = isCursor || isEditing;
	return (
		<div
			ref={rowRef}
			id={rowId(draft.tabId)}
			className="flex items-start gap-3 px-3 py-2.5 rounded-lg border group"
			style={{
				backgroundColor: isChecked ? `${theme.colors.accent}14` : theme.colors.bgSidebar,
				borderColor: highlighted ? theme.colors.accent : theme.colors.border,
			}}
			role="option"
			aria-selected={isChecked}
			onClick={onFocusRow}
			onFocus={onFocusRow}
			data-testid={`draft-row-${draft.tabId}`}
		>
			<Checkbox
				theme={theme}
				checked={isChecked}
				onChange={onToggle}
				className="mt-0.5"
				aria-label={`Select draft in ${draft.tabName}`}
			/>
			<MessageSquare className="w-4 h-4 mt-0.5 shrink-0" style={{ color: theme.colors.accent }} />
			<div className="flex-1 min-w-0">
				<div className="flex items-center gap-2 flex-wrap">
					<button
						onClick={(e) => {
							e.stopPropagation();
							onJump();
						}}
						className="truncate min-w-0 max-w-full text-xs px-1.5 py-0.5 rounded hover:opacity-80 transition-opacity"
						style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.accent }}
						title="Go to this tab"
					>
						{draft.tabName}
					</button>
					{draft.imageCount > 0 && (
						<span
							className="text-xs flex items-center gap-1"
							style={{ color: theme.colors.textDim }}
						>
							<ImageIcon className="w-3 h-3" />
							{plural(draft.imageCount, 'image')}
						</span>
					)}
					{draft.designPickCount > 0 && (
						<span
							className="text-xs flex items-center gap-1"
							style={{ color: theme.colors.textDim }}
						>
							<MousePointer2 className="w-3 h-3" />
							{plural(draft.designPickCount, 'pick')}
						</span>
					)}
					<span className="text-xs flex items-center gap-1" style={{ color: theme.colors.textDim }}>
						<span
							className="w-1.5 h-1.5 rounded-full"
							style={{ backgroundColor: draft.waits ? theme.colors.warning : theme.colors.success }}
						/>
						{draft.waits ? 'busy, will queue' : 'idle'}
					</span>
				</div>

				{isEditing ? (
					<div className="mt-2 space-y-2">
						<textarea
							value={editText}
							onChange={(e) => onEditTextChange(e.target.value)}
							onKeyDown={(e) => {
								// Enter that confirms an IME composition is not a save.
								if (isImeComposing(e)) return;
								if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
									e.preventDefault();
									onSaveEdit();
								}
							}}
							autoFocus
							rows={4}
							className="w-full text-sm rounded border p-2 resize-y outline-none select-text"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.accent,
								color: theme.colors.textMain,
							}}
							aria-label={`Edit draft in ${draft.tabName}`}
						/>
						<div className="flex items-center justify-end gap-3 text-xs">
							<button onClick={onCancelEdit} style={{ color: theme.colors.textDim }}>
								Cancel (Esc)
							</button>
							<button
								onClick={onSaveEdit}
								className="px-2.5 py-1 rounded font-semibold"
								style={{
									backgroundColor: theme.colors.accent,
									color: theme.colors.accentForeground,
								}}
							>
								Save ({'⌘'}
								{'↵'})
							</button>
						</div>
					</div>
				) : (
					<div
						className="mt-1 text-sm whitespace-pre-wrap break-words line-clamp-4 select-text"
						style={{ color: draft.text.trim() ? theme.colors.textMain : theme.colors.textDim }}
					>
						{draft.text.trim() ? draft.text : 'No text, attachments only'}
					</div>
				)}
			</div>
			{!isEditing && (
				<div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity">
					<button
						onClick={(e) => {
							e.stopPropagation();
							onEdit();
						}}
						className="p-1 rounded hover:bg-white/10"
						style={{ color: theme.colors.textDim }}
						title="Edit draft"
						aria-label="Edit draft"
					>
						<Pencil className="w-4 h-4" />
					</button>
					<button
						onClick={(e) => {
							e.stopPropagation();
							onDelete();
						}}
						className="p-1 rounded hover:bg-white/10"
						style={{ color: theme.colors.error }}
						title="Delete draft"
						aria-label="Delete draft"
					>
						<Trash2 className="w-4 h-4" />
					</button>
				</div>
			)}
		</div>
	);
}
