/**
 * SnoozedTabsModal - every snoozed tab, across every agent, soonest first.
 *
 * Each row offers the three things you'd want from a reminder list:
 *  - Unsnooze: bring the tab back right now
 *  - Reschedule: pick a new time (reopens SnoozeTabModal pre-filled)
 *  - Dismiss: drop the snooze and the tab, because you no longer care
 *
 * Reached from the Search popover and the command palette.
 */

import { useState, useMemo, useCallback } from 'react';
import { Clock, RotateCcw, CalendarClock, X, StickyNote, History, Play } from 'lucide-react';
import type { SnoozeContent, Theme } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { CountBadge, Modal } from './ui';
import { getTabKindIcon, getTabKindColor } from './TabBar/tabBarUtils';
import { SnoozeTabModal } from './SnoozeTabModal';
import { useSessionStore } from '../stores/sessionStore';
import {
	canSnoozeRunWakePrompt,
	collectSnoozedTabs,
	getSnoozedTabLabel,
	isSnoozedGroup,
} from '../utils/snoozeHelpers';
import { dismissSnoozeNow, rescheduleSnoozeNow, wakeSnoozeNow } from '../services/snoozeActions';
import { useSnoozeHistoryStore } from '../stores/snoozeHistoryStore';
import { SnoozeHistoryModal } from './SnoozeHistoryModal';
import { formatSnoozeTarget, formatSnoozeCountdown } from '../../shared/snooze';

export interface SnoozedTabsModalProps {
	theme: Theme;
	onClose: () => void;
	/**
	 * Focus an agent + tab after unsnoozing, so the restored tab is shown. Also
	 * used by the history list, where `tabId` is omitted when the agent is still
	 * around but that tab no longer is.
	 */
	onJumpToTab?: (sessionId: string, tabId?: string) => void;
}

export function SnoozedTabsModal({ theme, onClose, onJumpToTab }: SnoozedTabsModalProps) {
	const sessions = useSessionStore((state) => state.sessions);

	// Snooze currently being rescheduled, if any.
	const [editing, setEditing] = useState<{ sessionId: string; snoozeId: string } | null>(null);
	const [historyOpen, setHistoryOpen] = useState(false);
	const historyCount = useSnoozeHistoryStore((state) => state.entries.length);

	const items = useMemo(() => collectSnoozedTabs(sessions), [sessions]);

	const editingItem = useMemo(
		() =>
			editing
				? (items.find(
						(item) => item.sessionId === editing.sessionId && item.entry.id === editing.snoozeId
					) ?? null)
				: null,
		[editing, items]
	);

	// Both verbs drag a fixed sequence behind the store write (release the
	// transcript mirror, record the resolution, announce it), and that sequence
	// lives in services/snoozeActions so the CLI's snooze verbs cannot drift
	// from these rows.
	const handleUnsnooze = useCallback(
		(sessionId: string, snoozeId: string) => {
			const result = wakeSnoozeNow(sessionId, snoozeId);
			if (!result) return;
			onJumpToTab?.(sessionId, result.tabId);
			onClose();
		},
		[onJumpToTab, onClose]
	);

	const handleDismiss = useCallback((sessionId: string, snoozeId: string) => {
		dismissSnoozeNow(sessionId, snoozeId);
	}, []);

	// Jumping from the history list has to dismiss BOTH modals: the history sits
	// on top of this one, so closing only itself would leave the user staring at
	// the snoozed-tabs list instead of the tab they asked for.
	const handleHistoryJump = useCallback(
		(sessionId: string, tabId?: string) => {
			onJumpToTab?.(sessionId, tabId);
			setHistoryOpen(false);
			onClose();
		},
		[onJumpToTab, onClose]
	);

	const handleReschedule = useCallback(
		(wakeAt: number, content: SnoozeContent) => {
			if (!editing) return;
			rescheduleSnoozeNow(editing.sessionId, editing.snoozeId, wakeAt, content);
			setEditing(null);
		},
		[editing]
	);

	return (
		<>
			<Modal
				theme={theme}
				title="Snoozed Tabs"
				modalId="snoozed-tabs"
				headerIcon={<Clock className="w-4 h-4" style={{ color: theme.colors.accent }} />}
				priority={MODAL_PRIORITIES.SNOOZED_TABS}
				onClose={onClose}
				width={560}
				headerActions={
					<button
						type="button"
						onClick={() => setHistoryOpen(true)}
						className="flex items-center gap-1.5 px-2 py-1 rounded text-xs hover:bg-white/10 transition-colors"
						style={{ color: theme.colors.textDim }}
						title="Snoozes that have already come back or been dismissed"
					>
						<History className="w-3.5 h-3.5" />
						View History
						{historyCount > 0 && (
							<span
								className="text-2xs px-1.5 py-0.5 rounded"
								style={{ backgroundColor: theme.colors.bgActivity }}
							>
								{historyCount}
							</span>
						)}
					</button>
				}
			>
				{/* Click-driven list: suppress drag-select, opt content back in per row. */}
				<div className="select-none">
					{items.length === 0 ? (
						<div
							className="flex flex-col items-center gap-2 py-10 text-center"
							style={{ color: theme.colors.textDim }}
						>
							<Clock className="w-7 h-7 opacity-40" />
							<div className="text-sm">No snoozed tabs</div>
							<div className="text-xs max-w-xs">
								Snooze a tab from its hover menu to hide it until later. It comes back with a
								notification you have to dismiss.
							</div>
						</div>
					) : (
						<div className="flex flex-col gap-1.5">
							{items.map(({ entry, sessionId, sessionName }) => {
								const label = getSnoozedTabLabel(entry);
								const overdue = entry.wakeAt <= Date.now();
								// One icon map for every mixed-kind list, so a parked file here and
								// a parked file in the closed-tab history never disagree.
								const KindIcon = getTabKindIcon(entry.type);

								return (
									<div
										key={entry.id}
										className="rounded px-3 py-2.5"
										style={{
											backgroundColor: theme.colors.bgActivity,
											border: `1px solid ${theme.colors.border}`,
										}}
									>
										<div className="flex items-start gap-3 phone:flex-col phone:gap-1">
											<div className="flex-1 min-w-0 select-text phone:w-full">
												<div className="flex items-center gap-1.5 min-w-0">
													<KindIcon
														className="w-3.5 h-3.5 shrink-0"
														style={{ color: getTabKindColor(entry.type, theme) }}
														aria-hidden
													/>
													<div
														className="text-sm truncate"
														style={{ color: theme.colors.textMain }}
														title={label}
													>
														{label}
													</div>
													{/* A group's row says how much is parked; a single tab is
													    self-evidently one thing and gets no badge. */}
													{isSnoozedGroup(entry) && (
														<CountBadge
															count={entry.members.length}
															label="panel"
															theme={theme}
															data-testid="snoozed-group-panel-count"
														/>
													)}
												</div>

												<div
													className="flex items-center gap-1.5 text-xs mt-0.5"
													style={{ color: theme.colors.textDim }}
												>
													<span className="truncate">{sessionName}</span>
													<span>·</span>
													<span
														className="whitespace-nowrap"
														style={{ color: overdue ? theme.colors.warning : undefined }}
													>
														{formatSnoozeTarget(entry.wakeAt)} (
														{formatSnoozeCountdown(entry.wakeAt)})
													</span>
												</div>

												{entry.note && (
													<div
														className="flex items-start gap-1.5 text-xs mt-1.5"
														style={{ color: theme.colors.textDim }}
													>
														<StickyNote className="w-3 h-3 shrink-0 mt-0.5" />
														<span className="italic min-w-0 break-words">{entry.note}</span>
													</div>
												)}

												{/* A queued prompt is the row's most consequential fact - it
												    means unsnoozing starts a turn - so it is shown here rather
												    than only inside the reschedule dialog. */}
												{entry.wakePrompt && (
													<div
														className="flex items-start gap-1.5 text-xs mt-1.5"
														style={{ color: theme.colors.accent }}
														title="Sent to the agent when this tab comes back"
													>
														<Play className="w-3 h-3 shrink-0 mt-0.5" />
														<span className="min-w-0 break-words">{entry.wakePrompt}</span>
													</div>
												)}
											</div>

											{/* Row actions */}
											<div className="flex items-center gap-1 shrink-0 phone:self-end">
												<button
													type="button"
													onClick={() => handleUnsnooze(sessionId, entry.id)}
													title="Unsnooze now"
													className="p-1.5 rounded hover:bg-white/10 transition-colors"
													style={{ color: theme.colors.textDim }}
												>
													<RotateCcw className="w-3.5 h-3.5" />
												</button>
												<button
													type="button"
													onClick={() => setEditing({ sessionId, snoozeId: entry.id })}
													title="Change snooze time"
													className="p-1.5 rounded hover:bg-white/10 transition-colors"
													style={{ color: theme.colors.textDim }}
												>
													<CalendarClock className="w-3.5 h-3.5" />
												</button>
												<button
													type="button"
													onClick={() => handleDismiss(sessionId, entry.id)}
													title="Dismiss - discard this tab entirely"
													className="p-1.5 rounded hover:bg-white/10 transition-colors"
													style={{ color: theme.colors.textDim }}
												>
													<X className="w-3.5 h-3.5" />
												</button>
											</div>
										</div>
									</div>
								);
							})}
						</div>
					)}
				</div>
			</Modal>

			{historyOpen && (
				<SnoozeHistoryModal
					theme={theme}
					onClose={() => setHistoryOpen(false)}
					onJumpToTab={handleHistoryJump}
				/>
			)}

			{editingItem && (
				<SnoozeTabModal
					theme={theme}
					tabLabel={getSnoozedTabLabel(editingItem.entry)}
					initialWakeAt={editingItem.entry.wakeAt}
					initialNote={editingItem.entry.note}
					initialWakePrompt={editingItem.entry.wakePrompt}
					canRunWakePrompt={canSnoozeRunWakePrompt(editingItem.entry)}
					onClose={() => setEditing(null)}
					onConfirm={handleReschedule}
				/>
			)}
		</>
	);
}
