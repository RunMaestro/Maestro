import { useRef, useEffect, useCallback } from 'react';
import type { BatchRunState, RightPanelTab } from '../../types';
import { useUIStore } from '../../stores/uiStore';

export interface UseAutoRunAutoFollowDeps {
	currentSessionBatchState: BatchRunState | null | undefined;
	onAutoRunSelectDocument: (filename: string) => void | Promise<void>;
	selectedFile: string | null;
	setActiveRightTab: (tab: RightPanelTab) => void;
	rightPanelOpen: boolean;
	setRightPanelOpen?: (open: boolean) => void;
	onAutoRunModeChange?: (mode: 'edit' | 'preview') => void;
	currentMode?: 'edit' | 'preview';
	/**
	 * The editor holds edits not yet saved. A goal run's Plan Doc opens even
	 * with auto-follow off, but never by throwing such a draft away.
	 */
	hasUnsavedDraft?: boolean;
}

/**
 * The document a running batch is on: the current playbook document, or a
 * goal run's Plan Doc (a goal run has no playbook documents).
 */
export function activeRunDocument(state: BatchRunState | null | undefined): string | undefined {
	if (!state?.isRunning) return undefined;
	if (state.goalMode) return state.goalPlanDocument;
	return state.documents?.[state.currentDocumentIndex ?? -1];
}

export interface UseAutoRunAutoFollowReturn {
	autoFollowEnabled: boolean;
	setAutoFollowEnabled: (enabled: boolean) => void;
}

export function useAutoRunAutoFollow(deps: UseAutoRunAutoFollowDeps): UseAutoRunAutoFollowReturn {
	const {
		currentSessionBatchState,
		onAutoRunSelectDocument,
		selectedFile,
		setActiveRightTab,
		rightPanelOpen,
		setRightPanelOpen,
		onAutoRunModeChange,
		currentMode,
		hasUnsavedDraft = false,
	} = deps;

	const autoFollowEnabled = useUIStore((s) => s.autoFollowEnabled);
	const setAutoFollowStoreRaw = useUIStore((s) => s.setAutoFollowEnabled);
	const prevBatchDocIndexRef = useRef<number>(-1);
	const prevIsRunningRef = useRef<boolean>(false);
	const prevGoalPlanDocumentRef = useRef<string | undefined>(undefined);

	// Wrap setAutoFollowEnabled to immediately jump to active task when toggling on during a running batch
	const setAutoFollowEnabled = useCallback(
		(enabled: boolean) => {
			setAutoFollowStoreRaw(enabled);
			if (enabled && currentSessionBatchState?.isRunning) {
				const activeDoc = activeRunDocument(currentSessionBatchState);
				if (activeDoc && activeDoc !== selectedFile) {
					onAutoRunSelectDocument(activeDoc);
				}
				setActiveRightTab('autorun');
				if (!rightPanelOpen) {
					setRightPanelOpen?.(true);
				}
				// A goal run's Plan Doc is there to be edited, so it stays in edit mode.
				if (currentMode === 'edit' && !currentSessionBatchState.goalMode) {
					onAutoRunModeChange?.('preview');
				}
			}
		},
		[
			setAutoFollowStoreRaw,
			currentSessionBatchState,
			selectedFile,
			onAutoRunSelectDocument,
			setActiveRightTab,
			rightPanelOpen,
			setRightPanelOpen,
			onAutoRunModeChange,
			currentMode,
		]
	);

	useEffect(() => {
		const isRunning = currentSessionBatchState?.isRunning ?? false;
		const currentDocumentIndex = currentSessionBatchState?.currentDocumentIndex ?? -1;
		const isGoalRun = currentSessionBatchState?.goalMode ?? false;
		const goalPlanDocument = isRunning ? currentSessionBatchState?.goalPlanDocument : undefined;

		// Detect batch start
		const batchJustStarted = isRunning && !prevIsRunningRef.current;

		// Detect document transition
		const docChanged = currentDocumentIndex !== prevBatchDocIndexRef.current;

		// A goal run names its Plan Doc a moment after it starts (the runner
		// creates the file first), so its arrival is the goal run's "start".
		const goalPlanArrived =
			goalPlanDocument !== undefined && goalPlanDocument !== prevGoalPlanDocumentRef.current;

		// Auto-follow on batch start or document transition (only while running).
		// The live Plan Doc also opens when a goal run starts, auto-follow or not:
		// it is the run's only document and the place the human steers it.
		// Without auto-follow it only swaps the panel's document (no tab switch,
		// no panel opening), and never over an unsaved draft.
		const followRun = autoFollowEnabled && isRunning && (batchJustStarted || docChanged);
		const openGoalPlan = goalPlanArrived && (autoFollowEnabled || !hasUnsavedDraft);
		if (followRun || openGoalPlan) {
			const activeDoc = activeRunDocument(currentSessionBatchState);
			if (activeDoc && activeDoc !== selectedFile) {
				onAutoRunSelectDocument(activeDoc);
			}
		}

		// On batch start with auto-follow: switch to autorun tab, open panel, switch to preview mode
		if (autoFollowEnabled && batchJustStarted) {
			setActiveRightTab('autorun');
			if (!rightPanelOpen) {
				setRightPanelOpen?.(true);
			}
			// Switch to preview mode so the user sees rendered markdown with scrolling
			// tasks. A goal run's Plan Doc is there to be edited, so it stays put.
			if (currentMode === 'edit' && !isGoalRun) {
				onAutoRunModeChange?.('preview');
			}
		}

		// Reset on batch end
		if (!isRunning) {
			prevBatchDocIndexRef.current = -1;
		} else {
			prevBatchDocIndexRef.current = currentDocumentIndex ?? -1;
		}
		prevIsRunningRef.current = !!isRunning;
		prevGoalPlanDocumentRef.current = goalPlanDocument;
	}, [
		currentSessionBatchState,
		autoFollowEnabled,
		hasUnsavedDraft,
		onAutoRunSelectDocument,
		selectedFile,
		setActiveRightTab,
		rightPanelOpen,
		setRightPanelOpen,
		onAutoRunModeChange,
		currentMode,
	]);

	return { autoFollowEnabled, setAutoFollowEnabled };
}
