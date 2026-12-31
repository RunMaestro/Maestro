import { useEffect, useRef, useCallback, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
	X,
	Minimize2,
	Eye,
	Edit,
	Play,
	Square,
	Save,
	RotateCcw,
	LayoutGrid,
	AlertTriangle,
} from 'lucide-react';
import { GhostIconButton } from '../ui/GhostIconButton';
import { Spinner } from '../ui/Spinner';
import type { Theme, BatchRunState, SessionState, Shortcut } from '../../types';
import { getStatusForeground } from '../../../shared/colorContrast';
import { useIsTopLayer } from '../../hooks/ui/useIsTopLayer';
import { useModalLayer } from '../../hooks/ui/useModalLayer';
import { useResizableModal } from '../../hooks/ui/useResizableModal';
import { useAutoRunErrorPaused } from '../../hooks/batch/useAutoRunPause';
import { useEventListener } from '../../hooks/utils/useEventListener';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { AutoRun } from './AutoRun';
import { AutoRunGoalView } from './AutoRunGoalView';
import type { AutoRunHandle } from './types';
import type { DocumentTaskCount } from './AutoRunDocumentSelector';
import type { FileNode } from '../../types/fileTree';
import { ConfirmModal } from '../ConfirmModal';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { ResizeHandles } from '../ui/ResizeHandles';
import {
	MIRRORED_RUN_CONTROL_TITLE,
	useIsMirroredBatchRun,
} from '../../hooks/batch/useAutoRunStateMirror';
import {
	AutoFollowToggle,
	AutoRunDocumentProgress,
	AutoRunOverallProgress,
	AutoRunTurnPills,
} from './AutoRunRunProgress';
import { STOP_BUTTON_TEXT_COLOR } from '../ui/StopTurnButton';
import type { FileLinkClickOptions } from '../../utils/fileLinks/clickOptions';

interface AutoRunExpandedModalProps {
	theme: Theme;
	onClose: () => void;
	// Pass through all AutoRun props
	sessionId: string;
	sshRemoteId?: string; // SSH remote config ID - when set, all fs/autorun operations use SSH
	folderPath: string | null;
	selectedFile: string | null;
	documentList: string[];
	documentTree?: Array<{
		name: string;
		type: 'file' | 'folder';
		path: string;
		children?: unknown[];
	}>;
	// Project context for markdown file links (see AutoRunProps).
	projectFileTree?: FileNode[];
	projectRoot?: string;
	onOpenProjectFile?: (path: string, options?: FileLinkClickOptions) => void;
	content: string;
	onContentChange: (content: string) => void;
	contentVersion?: number;
	// Optional external draft content management (for sharing between panel and expanded modal)
	externalLocalContent?: string;
	onExternalLocalContentChange?: (content: string) => void;
	externalSavedContent?: string;
	onExternalSavedContentChange?: (content: string) => void;
	mode: 'edit' | 'preview';
	onModeChange: (mode: 'edit' | 'preview') => void;
	initialCursorPosition?: number;
	initialEditScrollPos?: number;
	initialPreviewScrollPos?: number;
	onStateChange?: (state: {
		mode: 'edit' | 'preview';
		cursorPosition: number;
		editScrollPos: number;
		previewScrollPos: number;
	}) => void;
	onOpenSetup: () => void;
	onRefresh: () => void;
	onSelectDocument: (filename: string) => void;
	onCreateDocument: (filename: string) => Promise<boolean>;
	isLoadingDocuments?: boolean;
	documentTaskCounts?: Map<string, DocumentTaskCount>; // Task counts per document
	batchRunState?: BatchRunState;
	onOpenBatchRunner?: () => void;
	onStopBatchRun?: (sessionId?: string) => void;
	// Error handling callbacks (Phase 5.10)
	onSkipCurrentDocument?: () => void;
	onAbortBatchOnError?: () => void;
	onResumeAfterError?: () => void;
	sessionState?: SessionState;
	shortcuts?: Record<string, Shortcut>;
	onOpenMarketplace?: () => void;
	autoFollowEnabled?: boolean;
	/**
	 * Playbook view: scoped to the running Auto Run. The document picker lists
	 * only the run's documents (in run order), and the run's progress strip and
	 * "Follow active task" toggle sit under the header. A goal run has no
	 * documents, so its goal and exit criteria take the document pane's place.
	 * Only passed while a run is in progress.
	 */
	playbookView?: AutoRunPlaybookViewProps;
}

export interface AutoRunPlaybookViewProps {
	errorPaused: boolean;
	onAutoFollowChange: (enabled: boolean) => void;
}

export function AutoRunExpandedModal({
	theme,
	onClose,
	mode: initialMode,
	onModeChange,
	onStateChange,
	batchRunState,
	onOpenBatchRunner,
	onStopBatchRun,
	// Error handling callbacks (Phase 5.10)
	onSkipCurrentDocument,
	onAbortBatchOnError,
	onResumeAfterError,
	sessionState,
	shortcuts,
	sessionId,
	onOpenMarketplace,
	autoFollowEnabled,
	playbookView,
	documentList,
	documentTree,
	...autoRunProps
}: AutoRunExpandedModalProps) {
	// Playbook view: only the run's own documents, flat and in run order (a run can
	// list the same document twice; the picker shows it once).
	const runDocuments = playbookView ? batchRunState?.documents : undefined;
	const scopedDocumentList = useMemo(
		() => (runDocuments ? Array.from(new Set(runDocuments)) : documentList),
		[runDocuments, documentList]
	);

	const goalRun = playbookView && batchRunState?.goalMode ? batchRunState : undefined;

	const onCloseRef = useRef(onClose);
	const handleCloseRef = useRef<() => void>(() => {});
	const autoRunRef = useRef<AutoRunHandle>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);
	onCloseRef.current = onClose;

	// Local mode state - independent from the right panel behind the modal
	const [localMode, setLocalMode] = useState<'edit' | 'preview'>(initialMode);

	// The cmd+e capture listener reads the mode and the setter through refs so it
	// registers once instead of re-subscribing on every mode flip - a listener
	// that tears down and re-adds mid-keystroke can miss the very event it exists
	// to catch. Assigned during render, so they are current by the time any event
	// fires.
	const localModeRef = useRef(localMode);
	localModeRef.current = localMode;
	const setModeRef = useRef<(mode: 'edit' | 'preview') => void>(() => {});

	// Wrap onStateChange to prevent mode from propagating to parent
	// This keeps the expanded modal's mode independent from the right panel
	const handleStateChange = useCallback(
		(state: {
			mode: 'edit' | 'preview';
			cursorPosition: number;
			editScrollPos: number;
			previewScrollPos: number;
		}) => {
			if (onStateChange) {
				// Pass through cursor and scroll positions, but keep the parent's current mode
				onStateChange({
					...state,
					mode: initialMode, // Don't propagate mode changes to parent
				});
			}
		},
		[onStateChange, initialMode]
	);

	const isRunActive = batchRunState?.isRunning || false;
	const isErrorPaused = useAutoRunErrorPaused(sessionId);
	// A run that is parked on an agent error or a MAESTRO:HITL gate is waiting on
	// the user, not driving the document, so editing opens back up. The Run/Stop
	// button still reads `isRunActive` - a paused run is stoppable, not startable.
	const isEditLocked = isRunActive && !isErrorPaused;
	const isAgentBusy = sessionState === 'busy' || sessionState === 'connecting';
	const isStopping = batchRunState?.isStopping || false;
	// Mirrored from another Maestro window: the document is still locked (that
	// window really is writing to it) but Stop cannot reach the loop from here.
	const isMirroredRun = useIsMirroredBatchRun(sessionId);
	const stopDisabled = isStopping || isMirroredRun;

	// Track dirty state from AutoRun component
	const [isDirty, setIsDirty] = useState(false);

	// Poll dirty state from AutoRun ref
	useEffect(() => {
		const interval = setInterval(() => {
			if (autoRunRef.current) {
				setIsDirty(autoRunRef.current.isDirty());
			}
		}, 100);
		return () => clearInterval(interval);
	}, []);

	// Save handler
	const handleSave = useCallback(async () => {
		if (!autoRunRef.current) return false;
		const saved = await autoRunRef.current.save();
		if (saved) setIsDirty(false);
		return saved;
	}, []);

	// Revert handler
	const handleRevert = useCallback(() => {
		if (autoRunRef.current) {
			autoRunRef.current.revert();
			setIsDirty(false);
		}
	}, []);

	// Unsaved changes confirmation state
	const [showUnsavedConfirm, setShowUnsavedConfirm] = useState(false);

	// Close handler that checks for unsaved changes
	const handleClose = useCallback(() => {
		if (isDirty) {
			setShowUnsavedConfirm(true);
		} else {
			onClose();
		}
	}, [isDirty, onClose]);
	handleCloseRef.current = handleClose;

	// Discard changes and close
	const handleDiscardAndClose = useCallback(() => {
		handleRevert();
		setShowUnsavedConfirm(false);
		onClose();
	}, [handleRevert, onClose]);

	const cardRef = useRef<HTMLDivElement>(null);
	useModalLayer(
		MODAL_PRIORITIES.AUTORUN_EXPANDED,
		undefined,
		() => {
			handleCloseRef.current();
		},
		{ containerRef: cardRef }
	);

	// Focus the AutoRun component on mount
	useEffect(() => {
		const timer = setTimeout(() => {
			autoRunRef.current?.focus();
		}, 50);
		return () => clearTimeout(timer);
	}, []);

	// Re-claim focus whenever this modal becomes the topmost layer again - e.g.
	// after the user opens PlayBook Exchange (or the doc selector) and dismisses
	// it. Without this, focus falls back to the body and Cmd+E starts targeting
	// the right-panel AutoRun behind us instead of the expanded view.
	const isTopLayer = useIsTopLayer(MODAL_PRIORITIES.AUTORUN_EXPANDED);
	useEffect(() => {
		if (!isTopLayer) return;
		// Wait a tick so the closing modal has finished tearing down its focus trap.
		const timer = setTimeout(() => {
			const active = document.activeElement as HTMLElement | null;
			// Only steal focus when it's idling on the body (or detached) - don't
			// yank it out of an input the user has deliberately focused.
			if (!active || active === document.body) {
				autoRunRef.current?.focus();
			}
		}, 0);
		return () => clearTimeout(timer);
	}, [isTopLayer]);

	// Modal-scoped shortcuts: cmd+s saves (when dirty); cmd+o opens the
	// document selector dropdown; cmd+e toggles edit/preview. Registered in the
	// capture phase so we run before the global keyboard handler in
	// useMainKeyboardHandler (which would otherwise treat cmd+o as
	// `agentSwitcher`, and cmd+e as the chat's raw-markdown toggle).
	//
	// cmd+e in particular MUST be claimed here rather than left to the AutoRun
	// component's own React onKeyDown. That handler only fires when focus is
	// inside its subtree, and this modal shares the app with a second, fully
	// mounted AutoRun in the right panel behind it. Whenever focus was anywhere
	// else - the body after dismissing a nested dialog, a toolbar button - the
	// keystroke sailed past both and landed on the global handler, which toggled
	// the main panel's markdown mode. The user saw a modal that ignored its own
	// shortcut while something changed behind it.
	//
	// A window-capture listener runs before any React handler, and only while
	// this modal is mounted, so the topmost surface wins by construction rather
	// than by whoever happens to hold focus.
	useEventListener(
		'keydown',
		(event) => {
			const e = event as KeyboardEvent;
			const metaPressed = e.metaKey || e.ctrlKey;
			if (!metaPressed || e.altKey) return;
			const key = e.key.toLowerCase();
			if (key === 's' && !e.shiftKey) {
				if (!isEditLocked && autoRunRef.current?.isDirty()) {
					e.preventDefault();
					e.stopPropagation();
					void handleSave();
				}
			} else if (key === 'o' && !e.shiftKey) {
				e.preventDefault();
				e.stopPropagation();
				autoRunRef.current?.openDocumentSelector();
			} else if (key === 'e' && !e.shiftKey) {
				// Swallowed even while locked: editing is disabled during a run,
				// but letting it through would toggle the main panel behind us,
				// which is the exact leak this closes. Cmd+Shift+E is a different
				// shortcut ("Edit Last Queued Message") and is left alone.
				e.preventDefault();
				e.stopPropagation();
				if (!isEditLocked && !goalRun) {
					setModeRef.current(localModeRef.current === 'edit' ? 'preview' : 'edit');
				}
			}
		},
		{ capture: true }
	);

	// Use the AutoRun's switchMode for scroll sync, falling back to local mode change
	const setMode = useCallback(
		(newMode: 'edit' | 'preview') => {
			if (autoRunRef.current?.switchMode) {
				autoRunRef.current.switchMode(newMode);
			} else {
				setLocalMode(newMode);
				onModeChange(newMode);
			}
		},
		[onModeChange]
	);
	setModeRef.current = setMode;

	const resizableModal = useResizableModal({
		resizeKey: 'auto-run-expanded',
		defaultSize: { width: 960, height: 720 },
		minSize: { width: 680, height: 460 },
		externalRef: cardRef,
	});

	return createPortal(
		<div
			className="fixed inset-0 z-[100] flex items-center justify-center"
			style={{ backgroundColor: 'rgba(0,0,0,0.7)' }}
			onClick={(e) => {
				if (e.target === e.currentTarget) {
					handleClose();
				}
			}}
		>
			{/* Modal - same size as PromptComposer for consistency */}
			<div
				ref={resizableModal.modalRef}
				role="dialog"
				aria-modal="true"
				aria-label="Auto Run"
				className="relative overflow-hidden rounded-xl border shadow-2xl flex flex-col"
				style={{
					...resizableModal.style,
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
				}}
				data-modal-resize-key="auto-run-expanded"
			>
				<ResizeHandles
					onResizeStart={resizableModal.onResizeStart}
					accentColor={theme.colors.accent}
					onResetSize={resizableModal.onResetSize}
					canReset={resizableModal.canReset}
				/>

				{/* Header with controls */}
				<div
					className="flex items-center justify-between px-4 py-3 border-b shrink-0 whitespace-nowrap phone:flex-wrap phone:gap-2 phone:px-3 phone:py-2"
					style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgActivity }}
				>
					{/* Left side - Title */}
					<h2 className="text-sm font-semibold" style={{ color: theme.colors.textMain }}>
						{playbookView ? 'Playbook' : 'Auto Run'}
					</h2>

					{/* Center - Mode controls. A phone gives them a row under the title. */}
					<div className="flex items-center gap-2 phone:order-last phone:basis-full phone:flex-wrap">
						{/* A goal run has no document to edit or preview. */}
						{!goalRun && (
							<>
								<button
									onClick={() => !isEditLocked && setMode('edit')}
									disabled={isEditLocked}
									className={`flex items-center gap-2 px-3 py-1.5 rounded text-xs font-medium transition-colors ${isEditLocked ? 'opacity-50 cursor-not-allowed' : ''}`}
									style={{
										color: theme.colors.accent,
										border: `1px solid ${theme.colors.accent}${localMode === 'edit' && !isEditLocked ? '' : '40'}`,
										backgroundColor: `${theme.colors.accent}${localMode === 'edit' && !isEditLocked ? '30' : '15'}`,
									}}
									title={isEditLocked ? 'Editing disabled while Auto Run active' : 'Edit document'}
								>
									<Edit className="w-3.5 h-3.5" />
									Edit
								</button>
								<button
									onClick={() => setMode('preview')}
									className="flex items-center gap-2 px-3 py-1.5 rounded text-xs font-medium transition-colors"
									style={{
										color: theme.colors.accent,
										border: `1px solid ${theme.colors.accent}${localMode === 'preview' || isEditLocked ? '' : '40'}`,
										backgroundColor: `${theme.colors.accent}${localMode === 'preview' || isEditLocked ? '30' : '15'}`,
									}}
									title="Preview document"
								>
									<Eye className="w-3.5 h-3.5" />
									Preview
								</button>
							</>
						)}
						{/* Image upload button - hidden for now, can be re-enabled when needed
            <button
              onClick={() => localMode === 'edit' && !isEditLocked && fileInputRef.current?.click()}
              disabled={localMode !== 'edit' || isEditLocked}
              className={`flex items-center justify-center w-8 h-8 rounded text-xs transition-colors ${
                localMode === 'edit' && !isEditLocked ? 'hover:opacity-80' : 'opacity-30 cursor-not-allowed'
              }`}
              style={{
                backgroundColor: 'transparent',
                color: theme.colors.textDim,
                border: `1px solid ${theme.colors.border}`
              }}
              title={localMode === 'edit' && !isEditLocked ? 'Add image (or paste from clipboard)' : 'Switch to Edit mode to add images'}
            >
              <Image className="w-3.5 h-3.5" />
            </button>
            */}
						<input ref={fileInputRef} type="file" accept="image/*" className="hidden" />
						{/* Save/Revert buttons - shown whenever the doc is dirty, in either mode */}
						{isDirty && !isEditLocked && (
							<>
								<div className="w-px h-4 mx-1" style={{ backgroundColor: theme.colors.border }} />
								<button
									onClick={handleRevert}
									className="flex items-center gap-1.5 px-2 py-1 rounded text-xs transition-colors hover:opacity-80"
									style={{
										backgroundColor: 'transparent',
										color: theme.colors.textDim,
										border: `1px solid ${theme.colors.border}`,
									}}
									title="Discard changes"
								>
									<RotateCcw className="w-3 h-3" />
									Revert
								</button>
								<button
									onClick={handleSave}
									className="group relative flex items-center gap-1.5 px-2 py-1 rounded text-xs transition-colors hover:opacity-80"
									style={{
										backgroundColor: theme.colors.accent,
										color: theme.colors.accentForeground,
										border: `1px solid ${theme.colors.accent}`,
									}}
									title="Save changes"
								>
									<Save className="w-3 h-3" />
									Save
									{/* Keyboard shortcut overlay on hover */}
									<span
										className="absolute -bottom-6 left-1/2 -translate-x-1/2 px-1.5 py-0.5 rounded text-2xs whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none"
										style={{
											backgroundColor: theme.colors.bgMain,
											color: theme.colors.textDim,
											border: `1px solid ${theme.colors.border}`,
										}}
									>
										{formatShortcutKeys(['Meta', 's'])}
									</span>
								</button>
							</>
						)}
						{/* Run / Stop button */}
						{isRunActive ? (
							<button
								onClick={() => !stopDisabled && onStopBatchRun?.(sessionId)}
								disabled={stopDisabled}
								className={`flex items-center gap-2 px-3 py-1.5 rounded text-xs transition-colors font-semibold ${stopDisabled ? 'cursor-not-allowed' : ''}`}
								style={{
									backgroundColor: isStopping ? theme.colors.warning : theme.colors.error,
									color: isStopping
										? getStatusForeground(theme.colors, 'warning')
										: STOP_BUTTON_TEXT_COLOR,
									border: `1px solid ${isStopping ? theme.colors.warning : theme.colors.error}`,
									opacity: isMirroredRun ? 0.6 : 1,
								}}
								title={
									isMirroredRun
										? MIRRORED_RUN_CONTROL_TITLE
										: isStopping
											? 'Stopping after current task...'
											: 'Stop auto-run'
								}
							>
								{isStopping ? <Spinner size={14} /> : <Square className="w-3.5 h-3.5" />}
								{isStopping ? 'Stopping' : 'Stop'}
							</button>
						) : (
							<button
								onClick={async () => {
									// The run reads the file, so text that did not reach it must not
									// start one. Ask the editor itself: `isDirty` here is polled.
									if (autoRunRef.current?.isDirty() && !(await handleSave())) return;
									onOpenBatchRunner?.();
								}}
								disabled={isAgentBusy}
								className={`flex items-center gap-2 px-3 py-1.5 rounded text-xs font-medium transition-colors ${isAgentBusy ? 'opacity-50 cursor-not-allowed' : ''}`}
								style={{
									color: theme.colors.accent,
									border: `1px solid ${theme.colors.accent}40`,
									backgroundColor: `${theme.colors.accent}15`,
								}}
								title={isAgentBusy ? 'Cannot run while agent is thinking' : 'Run auto-run on tasks'}
							>
								<Play className="w-3.5 h-3.5" />
								Run
							</button>
						)}
						{/* Playbook Exchange button - full name fits in the expanded header
						    (the right-panel AutoRun shortens it to "PlayBooks"). */}
						{onOpenMarketplace && !playbookView && (
							<button
								onClick={onOpenMarketplace}
								className="flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium transition-colors hover:bg-white/10"
								style={{
									color: theme.colors.accent,
									border: `1px solid ${theme.colors.accent}40`,
									backgroundColor: `${theme.colors.accent}15`,
								}}
								title="Browse Playbook Exchange - discover and share community playbooks"
							>
								<LayoutGrid className="w-3.5 h-3.5" />
								Playbook Exchange
							</button>
						)}
					</div>

					{/* Right side - Collapse/Close */}
					<div className="flex items-center gap-2">
						<button
							onClick={handleClose}
							className="flex phone:hidden items-center gap-1.5 px-2 py-1.5 rounded text-xs font-medium transition-colors hover:bg-white/10"
							style={{
								color: theme.colors.accent,
								border: `1px solid ${theme.colors.accent}40`,
								backgroundColor: `${theme.colors.accent}15`,
							}}
							title={`Collapse${shortcuts?.toggleAutoRunExpanded ? ` (${formatShortcutKeys(shortcuts.toggleAutoRunExpanded.keys)})` : ' (Esc)'}`}
						>
							<Minimize2 className="w-4 h-4" />
							Collapse
						</button>
						<GhostIconButton onClick={handleClose} title="Close (Esc)">
							<X className="w-5 h-5" style={{ color: theme.colors.textDim }} />
						</GhostIconButton>
					</div>
				</div>

				{/* Playbook view: the run's progress, the document it is on, the
				    model and effort in use, and the follow toggle. */}
				{playbookView && batchRunState && (
					<div
						className="px-4 pt-3 pb-2 border-b shrink-0"
						style={{ borderColor: theme.colors.border }}
					>
						<AutoRunOverallProgress
							theme={theme}
							batchState={batchRunState}
							errorPaused={playbookView.errorPaused}
							layout="row"
						/>
						<div className="flex items-center gap-4 min-w-0">
							<div className="flex-1 min-w-0">
								<AutoRunDocumentProgress theme={theme} batchState={batchRunState} />
							</div>
							<AutoRunTurnPills theme={theme} batchState={batchRunState} />
							{/* Goal runs iterate one goal, with no task list to follow. */}
							{!batchRunState.goalMode && (
								<AutoFollowToggle
									theme={theme}
									checked={!!autoFollowEnabled}
									onChange={playbookView.onAutoFollowChange}
								/>
							)}
						</div>
					</div>
				)}

				{/* AutoRun Content - hide top controls since they're in header */}
				<div className="flex-1 min-h-0 overflow-hidden p-4">
					{goalRun ? (
						<AutoRunGoalView
							theme={theme}
							batchState={goalRun}
							projectFileTree={autoRunProps.projectFileTree}
							projectRoot={autoRunProps.projectRoot}
							onOpenProjectFile={autoRunProps.onOpenProjectFile}
							sshRemoteId={autoRunProps.sshRemoteId}
						/>
					) : (
						<AutoRun
							ref={autoRunRef}
							theme={theme}
							mode={localMode}
							onModeChange={setLocalMode}
							onStateChange={handleStateChange}
							batchRunState={batchRunState}
							onOpenBatchRunner={onOpenBatchRunner}
							onStopBatchRun={onStopBatchRun}
							onSkipCurrentDocument={onSkipCurrentDocument}
							onAbortBatchOnError={onAbortBatchOnError}
							onResumeAfterError={onResumeAfterError}
							sessionState={sessionState}
							sessionId={sessionId}
							hideTopControls
							showLineNumbers
							autoFollowEnabled={autoFollowEnabled}
							documentList={scopedDocumentList}
							documentTree={playbookView ? undefined : documentTree}
							{...autoRunProps}
						/>
					)}
				</div>
			</div>

			{/* Unsaved changes confirmation */}
			{showUnsavedConfirm && (
				<ConfirmModal
					theme={theme}
					title="Unsaved Changes"
					headerIcon={<AlertTriangle className="w-4 h-4" style={{ color: theme.colors.warning }} />}
					message="You have unsaved changes to this Auto Run document. Discard changes and close?"
					onConfirm={handleDiscardAndClose}
					onClose={() => setShowUnsavedConfirm(false)}
					destructive={false}
					confirmLabel="Discard"
				/>
			)}
		</div>,
		document.body
	);
}
