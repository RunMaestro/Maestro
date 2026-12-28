import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Trash2, X, History, ArrowLeft, PencilLine } from 'lucide-react';
import type { Session, Theme } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { Modal } from './ui/Modal';
import { GhostIconButton } from './ui/GhostIconButton';
import { FeedbackChatView } from './FeedbackChatView';
import { FeedbackDraftsList } from './FeedbackDraftsList';
import { FeedbackIssueHistoryList } from './FeedbackIssueHistoryList';
import {
	isRestartPaused,
	useFeedbackDraftStore,
	useRestartPauseInert,
} from '../stores/feedbackDraftStore';
import { useFeedbackIssueHistoryStore } from '../stores/feedbackIssueHistoryStore';
import { useUIStore } from '../stores/uiStore';
import { notifyCenterFlash } from '../stores/centerFlashStore';

interface FeedbackModalProps {
	theme: Theme;
	sessions: Session[];
	onClose: () => void;
	onSwitchToSession: (sessionId: string) => void;
}

const FEEDBACK_BUTTON_SELECTOR = '[data-feedback-button]';
const ANIMATION_MS = 260;

/**
 * Tell the user their conversation survived. Parking is silent otherwise, and a
 * modal that vanishes without a word reads exactly like the discard it replaced.
 */
function flashDraftKept(): void {
	notifyCenterFlash({
		message: 'Feedback kept',
		detail: 'Still running - reopen it from the Feedback button',
	});
}

type AnimPhase = 'open' | 'minimizing' | 'minimized' | 'restoring';

interface MinimizeAnchor {
	dx: number;
	dy: number;
	scale: number;
}

function readMinimizeAnchor(card: HTMLDivElement | null): MinimizeAnchor | null {
	if (!card) return null;
	const button = document.querySelector<HTMLElement>(FEEDBACK_BUTTON_SELECTOR);
	if (!button) return null;
	const cardRect = card.getBoundingClientRect();
	const btnRect = button.getBoundingClientRect();
	if (cardRect.width === 0 || btnRect.width === 0) return null;
	const dx = btnRect.left + btnRect.width / 2 - (cardRect.left + cardRect.width / 2);
	const dy = btnRect.top + btnRect.height / 2 - (cardRect.top + cardRect.height / 2);
	const scale = Math.max(0.04, btnRect.width / cardRect.width);
	return { dx, dy, scale };
}

export function FeedbackModal({ theme, sessions, onClose, onSwitchToSession }: FeedbackModalProps) {
	const [width, setWidth] = useState(462);
	const [phase, setPhase] = useState<AnimPhase>('open');
	const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
	const cardRef = useRef<HTMLDivElement>(null);
	const mountedRef = useRef(false);
	const restoreGenerationRef = useRef(0);
	const [showDrafts, setShowDrafts] = useState(false);
	const [showHistory, setShowHistory] = useState(false);
	const [resumeNonce, setResumeNonce] = useState(0);

	const isMinimized = useFeedbackDraftStore((s) => s.isMinimized);
	const hasDraft = useFeedbackDraftStore((s) => s.hasDraft);
	const setMinimized = useFeedbackDraftStore((s) => s.setMinimized);
	const setLeftSidebarOpen = useUIStore((s) => s.setLeftSidebarOpen);
	const drafts = useFeedbackDraftStore((s) => s.drafts);
	const resumeDraftId = useFeedbackDraftStore((s) => s.resumeDraftId);
	const issues = useFeedbackIssueHistoryStore((s) => s.issues);
	const openIssueCount = issues.filter((i) => i.state === 'open').length;

	// Refresh persisted drafts when the modal mounts so the Drafts list is fresh.
	useEffect(() => {
		void useFeedbackDraftStore.getState().loadDrafts();
	}, []);

	// Load submitted-issue history on mount so the history badge is populated.
	useEffect(() => {
		void useFeedbackIssueHistoryStore.getState().loadIssues();
	}, []);

	const handleToggleHistory = useCallback(() => {
		setShowHistory((v) => {
			const next = !v;
			if (next) {
				setShowDrafts(false);
				void useFeedbackIssueHistoryStore.getState().refreshStates();
			}
			return next;
		});
	}, []);

	const handleDeleteIssue = useCallback((issueNumber: number) => {
		void useFeedbackIssueHistoryStore.getState().deleteIssue(issueNumber);
	}, []);

	// --- Apply / clear animation transforms on the card ---
	const applyTransform = useCallback((anchor: MinimizeAnchor | null, animate: boolean) => {
		const card = cardRef.current;
		const overlay = card?.parentElement as HTMLElement | null;
		if (!card) return;
		const transition = animate
			? `transform ${ANIMATION_MS}ms cubic-bezier(0.4, 0, 0.2, 1), opacity ${ANIMATION_MS}ms ease`
			: 'none';
		card.style.transition = transition;
		card.style.transformOrigin = 'center center';
		card.style.willChange = 'transform, opacity';
		if (anchor) {
			card.style.transform = `translate(${anchor.dx}px, ${anchor.dy}px) scale(${anchor.scale})`;
			card.style.opacity = '0';
		} else {
			card.style.transform = '';
			card.style.opacity = '';
		}
		if (overlay) {
			overlay.style.transition = animate ? `opacity ${ANIMATION_MS}ms ease` : 'none';
			overlay.style.background = anchor ? 'transparent' : '';
		}
	}, []);

	// A restart started in another window pauses this window's draft once it
	// has been checked. Until the restart commits or lifts the pause, nothing
	// here may save, delete, switch or close that draft: the header and the
	// drafts list go inert, and each action below also checks the pause, since
	// Escape, a backdrop click or an earlier click's reply reach it directly.
	// An action that saves first checks again once the save lands, because the
	// pause can start in between: the text is on disk by then, so staying open
	// loses nothing and the user can act again once the pause lifts.
	const headerActionsRef = useRestartPauseInert<HTMLDivElement>();
	const draftsListRef = useRestartPauseInert<HTMLDivElement>();

	// Save & Close or Discard can unmount the modal while an earlier action still
	// waits on its save, or a minimize on a frame or the animation. Set in the
	// effect body, not only cleared, because StrictMode runs the cleanup once right
	// after mounting.
	useLayoutEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	// --- Minimize handler ---
	// Resolves once the modal is put away (true) or has stopped short of that
	// (false), so a caller only says the feedback was kept when it was.
	const handleMinimize = useCallback(async (): Promise<boolean> => {
		if (isRestartPaused()) return false;
		const generation = restoreGenerationRef.current;
		// Persist the in-flight draft so it survives an app restart, not just the
		// in-memory minimized state. If the write fails, do NOT minimize (which
		// would hide the failure); keep the modal open so the error surfaces.
		const { activeDraft, saveDraft } = useFeedbackDraftStore.getState();
		if (activeDraft) {
			const savedId = await saveDraft(activeDraft);
			if (savedId === null || isRestartPaused() || !mountedRef.current) return false;
			// Another close put the modal away meanwhile, and the user has reopened it.
			if (restoreGenerationRef.current !== generation) return false;
		}

		// Make sure the Feedback button is in the DOM so we have a target.
		setLeftSidebarOpen(true);

		return new Promise((resolve) => {
			// Defer to next frame to give the sidebar a chance to render before we
			// measure the button's position.
			requestAnimationFrame(() => {
				// A closed modal left minimized would swallow the next click on Feedback.
				// One that another close has put away stays as it is, reopened or not.
				if (
					!mountedRef.current ||
					isRestartPaused() ||
					restoreGenerationRef.current !== generation ||
					useFeedbackDraftStore.getState().isMinimized
				) {
					resolve(false);
					return;
				}
				// Drop focus first so the (soon disabled) layer doesn't hold focus
				// inside an invisible modal.
				(document.activeElement as HTMLElement | null)?.blur?.();
				const anchor = readMinimizeAnchor(cardRef.current);
				if (!anchor) {
					// No button to anchor to - fall back to instant minimize.
					setPhase('minimized');
					setMinimized(true);
					resolve(true);
					return;
				}
				setPhase('minimizing');
				// Force layout, then transition.
				applyTransform(null, false);
				requestAnimationFrame(() => {
					applyTransform(anchor, true);
					window.setTimeout(() => {
						// The user has reopened it: the restore owns the card now.
						if (!mountedRef.current || restoreGenerationRef.current !== generation) {
							resolve(false);
							return;
						}
						// Unless an earlier close has already put the modal away, a pause brings
						// it back. Cleared here too: with two closes animating, the first may
						// have set `open` already, and the layout effect below runs on a change.
						if (isRestartPaused() && !useFeedbackDraftStore.getState().isMinimized) {
							setPhase('open');
							applyTransform(null, false);
							resolve(false);
							return;
						}
						setPhase('minimized');
						setMinimized(true);
						applyTransform(null, false);
						resolve(true);
					}, ANIMATION_MS);
				});
			});
		});
	}, [applyTransform, setLeftSidebarOpen, setMinimized]);

	// --- Restore animation when store flips isMinimized → false while we're
	//     still mounted (e.g. user clicked the sidebar Feedback button) ---
	useEffect(() => {
		if (isMinimized) return;
		if (phase !== 'minimized') return;
		restoreGenerationRef.current += 1;
		// Make sure the sidebar is visible so the animation has somewhere to
		// originate from.
		setLeftSidebarOpen(true);
		requestAnimationFrame(() => {
			const anchor = readMinimizeAnchor(cardRef.current);
			setPhase('restoring');
			// Jump to button position without animation, then transition back.
			applyTransform(anchor, false);
			requestAnimationFrame(() => {
				applyTransform(null, true);
				window.setTimeout(() => {
					// Closed again before this ended: `open` would show it while minimized.
					if (useFeedbackDraftStore.getState().isMinimized) return;
					applyTransform(null, false);
					setPhase('open');
				}, ANIMATION_MS);
			});
		});
	}, [isMinimized, phase, applyTransform, setLeftSidebarOpen]);

	// --- Reset card styles whenever we land in a stable phase ---
	useLayoutEffect(() => {
		if (phase === 'open') {
			applyTransform(null, false);
		}
	}, [phase, applyTransform]);

	// --- Close handler ---
	//
	// Closing NEVER discards a conversation. The agent turn lives on this
	// component's mount: unmounting kills the process and drops the reply, so a
	// user who clicked away mid-answer used to lose it. When there is work in
	// progress, X / Escape / backdrop-click all park the modal exactly like
	// Minimize does - the conversation keeps running in the background and the
	// sidebar Feedback button carries the draft indicator. Discarding is now its
	// own explicit action (the trash button below), never a side effect of
	// wanting to look at something else.
	const handleCloseRequest = useCallback(() => {
		if (isRestartPaused()) return;
		if (hasDraft) {
			void handleMinimize().then((putAway) => {
				if (putAway) flashDraftKept();
			});
			return;
		}
		onClose();
	}, [hasDraft, handleMinimize, onClose]);

	const handleDiscardRequest = useCallback(() => {
		setConfirmCloseOpen(true);
	}, []);

	const handleSaveAndClose = useCallback(async () => {
		if (isRestartPaused()) return;
		setConfirmCloseOpen(false);
		const generation = restoreGenerationRef.current;
		const { activeDraft, saveDraft } = useFeedbackDraftStore.getState();
		if (activeDraft) {
			const savedId = await saveDraft(activeDraft);
			// Persist failed: keep the modal open (the editor surfaces the error)
			// instead of closing and losing the in-memory draft.
			if (savedId === null || isRestartPaused() || !mountedRef.current) return;
			// An X put the modal away meanwhile, and the user has reopened it.
			if (restoreGenerationRef.current !== generation) return;
		}
		onClose();
	}, [onClose]);

	const handleDiscard = useCallback(() => {
		// "Discard" abandons the unsaved in-progress edits and closes. It must NOT
		// delete an already-saved draft: a resumed draft keeps its last saved
		// state, and deletion is an explicit action from the Drafts list.
		if (isRestartPaused()) return;
		setConfirmCloseOpen(false);
		onClose();
	}, [onClose]);

	const handleResume = useCallback(async (id: string) => {
		if (isRestartPaused()) return;
		const generation = restoreGenerationRef.current;
		const { activeDraft, activeDraftId, saveDraft } = useFeedbackDraftStore.getState();
		// Clicking the already-active draft is a no-op: remounting the editor from
		// the persisted copy would silently discard the user's unsaved in-progress
		// edits, so leave the live editor untouched and just close the list.
		if (activeDraftId === id) {
			setShowDrafts(false);
			return;
		}
		// Preserve any unsaved in-progress editor before we unmount it to resume a
		// different draft, so switching drafts never silently discards work.
		if (activeDraft) {
			const savedId = await saveDraft(activeDraft);
			if (savedId === null) {
				// Saving the current draft failed; stay on the editor and surface
				// the error rather than dropping the user's work.
				setShowDrafts(false);
				return;
			}
			if (isRestartPaused() || !mountedRef.current) return;
			// An X put the modal away meanwhile. Switching now would change the draft
			// in a modal the user has reopened, or bring a minimized one back: the
			// editor it remounts resets the store, `isMinimized` included.
			if (
				restoreGenerationRef.current !== generation ||
				useFeedbackDraftStore.getState().isMinimized
			) {
				return;
			}
		}
		setShowDrafts(false);
		useFeedbackDraftStore.getState().requestResume(id);
		setResumeNonce((n) => n + 1);
	}, []);

	const handleDeleteDraft = useCallback((id: string) => {
		if (isRestartPaused()) return;
		void useFeedbackDraftStore.getState().deleteDraft(id);
	}, []);

	const isHidden = phase === 'minimized';

	return (
		<>
			<div
				style={{
					opacity: isHidden ? 0 : 1,
					pointerEvents: isHidden ? 'none' : 'auto',
					transition: isHidden ? 'none' : undefined,
				}}
				aria-hidden={isHidden}
				// Opacity alone leaves the editor in the Tab order and able to take focus
				// when a reply arrives.
				{...(isHidden && { inert: '' as unknown as boolean })}
			>
				<Modal
					theme={theme}
					title="Send Feedback"
					modalId="feedback"
					priority={MODAL_PRIORITIES.FEEDBACK}
					onClose={handleCloseRequest}
					width={width}
					maxHeight="85vh"
					allowOverflow
					// Clicking outside is the gesture users reach for when they want to
					// go look at something else. It used to be a dead click; now it
					// parks the conversation like every other exit.
					closeOnBackdropClick
					contentClassName="flex-1 flex flex-col min-h-0 p-0"
					cardRef={cardRef}
					layerOptions={{ enabled: !isHidden }}
					customHeader={
						<div
							className="p-4 border-b flex items-center justify-between shrink-0"
							style={{ borderColor: theme.colors.border }}
						>
							<h2 className="text-sm font-bold" style={{ color: theme.colors.textMain }}>
								Send Feedback
							</h2>
							<div ref={headerActionsRef} className="flex items-center gap-1">
								{hasDraft && (
									<GhostIconButton
										onClick={handleDiscardRequest}
										ariaLabel="Discard feedback"
										color={theme.colors.textDim}
										title="Discard this feedback"
									>
										<Trash2 className="w-4 h-4" />
									</GhostIconButton>
								)}
								<GhostIconButton
									onClick={() => {
										setShowHistory(false);
										setShowDrafts((v) => !v);
									}}
									ariaLabel="View saved drafts"
									color={showDrafts ? theme.colors.accent : theme.colors.textDim}
									title="Saved drafts"
								>
									<span className="relative inline-flex">
										<PencilLine className="w-4 h-4" />
										{drafts.length > 0 && (
											<span
												className="absolute -top-2 -right-2 text-3xs font-bold rounded-full px-1 leading-tight"
												style={{
													backgroundColor: theme.colors.accent,
													color: theme.colors.accentForeground,
												}}
											>
												{drafts.length}
											</span>
										)}
									</span>
								</GhostIconButton>
								<GhostIconButton
									onClick={handleToggleHistory}
									ariaLabel="View submitted issues"
									color={showHistory ? theme.colors.accent : theme.colors.textDim}
									title="Submitted issues"
								>
									<span className="relative inline-flex">
										<History className="w-4 h-4" />
										{openIssueCount > 0 && (
											<span
												className="absolute -top-2 -right-2 text-3xs font-bold rounded-full px-1 leading-tight"
												style={{
													backgroundColor: theme.colors.success,
													color: theme.colors.accentForeground,
												}}
											>
												{openIssueCount}
											</span>
										)}
									</span>
								</GhostIconButton>
								{/* No separate Minimize button: with a draft, X already parks the
								    conversation exactly like Minimize did (handleCloseRequest). */}
								<GhostIconButton
									onClick={handleCloseRequest}
									ariaLabel="Close modal"
									color={theme.colors.textDim}
									title={hasDraft ? 'Close (keeps your draft running)' : 'Close'}
								>
									<X className="w-4 h-4" />
								</GhostIconButton>
							</div>
						</div>
					}
				>
					<div className="relative flex-1 flex flex-col min-h-0">
						<FeedbackChatView
							key={resumeNonce}
							theme={theme}
							sessions={sessions}
							onCancel={handleCloseRequest}
							onWidthChange={setWidth}
							resumeDraftId={resumeDraftId}
							onRequestMinimize={handleMinimize}
							onSubmitSuccess={(sessionId) => {
								onSwitchToSession(sessionId);
								onClose();
							}}
						/>
						{showDrafts && (
							<div
								ref={draftsListRef}
								className="absolute inset-0 z-10 flex flex-col"
								style={{ backgroundColor: theme.colors.bgSidebar }}
							>
								<div
									className="flex items-center gap-2 p-3 border-b shrink-0"
									style={{ borderColor: theme.colors.border }}
								>
									<GhostIconButton
										onClick={() => setShowDrafts(false)}
										ariaLabel="Back to feedback"
										color={theme.colors.textDim}
										title="Back"
									>
										<ArrowLeft className="w-4 h-4" />
									</GhostIconButton>
									<span className="text-xs font-bold" style={{ color: theme.colors.textMain }}>
										Saved Drafts
									</span>
								</div>
								<div className="flex-1 min-h-0 overflow-y-auto">
									<FeedbackDraftsList
										theme={theme}
										drafts={drafts}
										onResume={handleResume}
										onDelete={handleDeleteDraft}
									/>
								</div>
							</div>
						)}
						{showHistory && (
							<div
								className="absolute inset-0 z-10 flex flex-col"
								style={{ backgroundColor: theme.colors.bgSidebar }}
							>
								<div
									className="flex items-center gap-2 p-3 border-b shrink-0"
									style={{ borderColor: theme.colors.border }}
								>
									<GhostIconButton
										onClick={() => setShowHistory(false)}
										ariaLabel="Back to feedback"
										color={theme.colors.textDim}
										title="Back"
									>
										<ArrowLeft className="w-4 h-4" />
									</GhostIconButton>
									<span className="text-xs font-bold" style={{ color: theme.colors.textMain }}>
										Submitted Issues
									</span>
								</div>
								<div className="flex-1 min-h-0 overflow-y-auto">
									<FeedbackIssueHistoryList
										theme={theme}
										issues={issues}
										onDelete={handleDeleteIssue}
									/>
								</div>
							</div>
						)}
					</div>
				</Modal>
			</div>
			{confirmCloseOpen && (
				<Modal
					theme={theme}
					title="Save this draft?"
					priority={MODAL_PRIORITIES.CONFIRM}
					onClose={() => setConfirmCloseOpen(false)}
					width={460}
					zIndex={10000}
					footer={
						<>
							<button
								type="button"
								onClick={handleDiscard}
								className="px-4 py-1.5 rounded border transition-colors hover:bg-white/5 text-sm"
								style={{ borderColor: theme.colors.border, color: theme.colors.error }}
							>
								Discard
							</button>
							<div className="flex-1" />
							<button
								type="button"
								onClick={() => setConfirmCloseOpen(false)}
								className="px-4 py-1.5 rounded border transition-colors hover:bg-white/5 text-sm"
								style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
							>
								Keep editing
							</button>
							<button
								type="button"
								onClick={handleSaveAndClose}
								className="px-4 py-1.5 rounded transition-colors hover:opacity-90 text-sm"
								style={{
									backgroundColor: theme.colors.accent,
									color: theme.colors.accentForeground,
								}}
							>
								Save & Close
							</button>
						</>
					}
				>
					<p className="leading-relaxed text-sm" style={{ color: theme.colors.textMain }}>
						Keep your in-progress feedback as a resumable draft, or discard it. Saved drafts can be
						resumed from the Drafts list later.
					</p>
				</Modal>
			)}
		</>
	);
}
