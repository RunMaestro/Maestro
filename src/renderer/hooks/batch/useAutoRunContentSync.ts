import { useState, useRef, useEffect, useCallback } from 'react';
import {
	reportAutoRunSaveFailure,
	writeAutoRunDocument,
} from '../../services/autoRunDocumentWrite';
import { reconcileDiskContent } from '../../utils/autoRunDraft';
import { selectSessionById, useSessionStore } from '../../stores/sessionStore';
import { isPairedStationRemoteId, isPairedStationSession } from '../../../shared/executionTarget';

export interface UseAutoRunContentSyncParams {
	content: string;
	sessionId: string;
	selectedFile: string | null;
	contentVersion?: number;
	folderPath: string | null;
	sshRemoteId?: string;
	externalLocalContent?: string;
	onExternalLocalContentChange?: (content: string) => void;
	externalSavedContent?: string;
	onExternalSavedContentChange?: (content: string) => void;
	/**
	 * A run is driving the document, so a disk change replaces the draft outright
	 * (the editor is read-only and must track the agent's progress).
	 */
	diskWins?: boolean;
	/** Paired Zero-SSH station sessions cannot save to hub-local disk. */
	isPairedStation?: boolean;
}

export interface UseAutoRunContentSyncReturn {
	localContent: string;
	setLocalContent: (content: string) => void;
	savedContent: string;
	setSavedContent: (content: string) => void;
	isDirty: boolean;
	/** Resolves to whether the text is on disk. A failure has already been shown to the user. */
	handleSave: () => Promise<boolean>;
	handleRevert: () => void;
}

export function useAutoRunContentSync({
	content,
	sessionId,
	selectedFile,
	contentVersion = 0,
	folderPath,
	sshRemoteId,
	externalLocalContent,
	onExternalLocalContentChange,
	externalSavedContent,
	onExternalSavedContentChange,
	diskWins = false,
	isPairedStation = false,
}: UseAutoRunContentSyncParams): UseAutoRunContentSyncReturn {
	// Local content state for responsive typing
	// Always use internal state for immediate feedback, but sync with external state when provided
	// On initial mount, prefer external state if provided (for restoring draft from shared state)
	const [internalLocalContent, setInternalLocalContent] = useState(
		externalLocalContent !== undefined ? externalLocalContent : content
	);

	// Use refs for external callbacks to ensure stable callback identity
	const externalLocalContentChangeRef = useRef(onExternalLocalContentChange);
	externalLocalContentChangeRef.current = onExternalLocalContentChange;

	// Sync internal state FROM external state when external state changes
	// This handles: opening expanded modal with existing draft, or panel receiving updates from modal
	const prevExternalLocalContentRef = useRef(externalLocalContent);
	useEffect(() => {
		if (
			externalLocalContent !== undefined &&
			externalLocalContent !== prevExternalLocalContentRef.current &&
			externalLocalContent !== internalLocalContent
		) {
			setInternalLocalContent(externalLocalContent);
		}
		prevExternalLocalContentRef.current = externalLocalContent;
	}, [externalLocalContent, internalLocalContent]);

	// Always use internal state for display (provides immediate feedback)
	const localContent = internalLocalContent;

	const setLocalContent = useCallback((newContent: string) => {
		// Always update internal state for immediate feedback
		setInternalLocalContent(newContent);
		// Also propagate to external callback if provided (for sharing with expanded modal)
		if (externalLocalContentChangeRef.current) {
			externalLocalContentChangeRef.current(newContent);
		}
	}, []); // Empty deps - uses ref for external callback

	// Track the saved content to detect dirty state (unsaved changes)
	// On initial mount, prefer external state if provided
	const [internalSavedContent, setInternalSavedContent] = useState(
		externalSavedContent !== undefined ? externalSavedContent : content
	);

	// Use refs for external callbacks to ensure stable callback identity
	const externalSavedContentChangeRef = useRef(onExternalSavedContentChange);
	externalSavedContentChangeRef.current = onExternalSavedContentChange;

	// Sync internal saved state FROM external state when external state changes
	const prevExternalSavedContentRef = useRef(externalSavedContent);
	useEffect(() => {
		if (
			externalSavedContent !== undefined &&
			externalSavedContent !== prevExternalSavedContentRef.current &&
			externalSavedContent !== internalSavedContent
		) {
			setInternalSavedContent(externalSavedContent);
		}
		prevExternalSavedContentRef.current = externalSavedContent;
	}, [externalSavedContent, internalSavedContent]);

	// Always use internal state for saved content comparison
	const savedContent = internalSavedContent;

	const setSavedContent = useCallback((newContent: string) => {
		// Always update internal state
		setInternalSavedContent(newContent);
		// Also propagate to external callback if provided
		if (externalSavedContentChangeRef.current) {
			externalSavedContentChangeRef.current(newContent);
		}
	}, []); // Empty deps - uses ref for external callback

	// Dirty state: true when localContent differs from savedContent
	const isDirty = localContent !== savedContent;

	// Track previous session/document to detect switches
	const prevSessionIdRef = useRef(sessionId);
	const prevSelectedFileRef = useRef(selectedFile);
	const prevContentVersionRef = useRef(contentVersion);

	// Sync local content when session/document changes or external file changes
	useEffect(() => {
		const sessionChanged = sessionId !== prevSessionIdRef.current;
		const documentChanged = selectedFile !== prevSelectedFileRef.current;
		const versionChanged = contentVersion !== prevContentVersionRef.current;
		if (!sessionChanged && !documentChanged && !versionChanged) return;

		prevSessionIdRef.current = sessionId;
		prevSelectedFileRef.current = selectedFile;
		prevContentVersionRef.current = contentVersion;

		if (sessionChanged || documentChanged) {
			// A different document: the old draft belongs to the old one.
			setLocalContent(content);
			setSavedContent(content);
			return;
		}

		// Same document, fresh read from disk (watcher tick, own-save echo, agent
		// write). Never let it silently eat what the user typed since the save.
		const next = reconcileDiskContent({
			draft: localContent,
			saved: savedContent,
			incoming: content,
			diskWins,
		});
		if (next.draft !== localContent) setLocalContent(next.draft);
		if (next.saved !== savedContent) setSavedContent(next.saved);
	}, [
		sessionId,
		selectedFile,
		contentVersion,
		content,
		localContent,
		savedContent,
		diskWins,
		setLocalContent,
		setSavedContent,
	]);

	// Save function - writes to disk
	// Note: We do NOT call handleContentChange here because it would update the
	// activeSession's content, which may be a different session than the one we're
	// editing (during rapid session switches). The file watcher will pick up the
	// change and update the correct session's content.
	const handleSave = useCallback(async () => {
		const session = selectSessionById(sessionId)(useSessionStore.getState());
		if (!isDirty) return true;
		if (
			isPairedStation ||
			isPairedStationRemoteId(sshRemoteId) ||
			isPairedStationSession(session)
		) {
			reportAutoRunSaveFailure(
				selectedFile ?? 'Document',
				'This agent runs on a paired computer. Edit the document there.'
			);
			return false;
		}
		if (!folderPath || !selectedFile) {
			reportAutoRunSaveFailure(selectedFile ?? 'Document', 'No Auto Run document is open.');
			return false;
		}

		const saved = await writeAutoRunDocument(folderPath, selectedFile, localContent, sshRemoteId);
		if (saved) setSavedContent(localContent);
		return saved;
	}, [
		sessionId,
		folderPath,
		selectedFile,
		localContent,
		isDirty,
		isPairedStation,
		setSavedContent,
		sshRemoteId,
	]);

	// Revert function - discard changes
	const handleRevert = useCallback(() => {
		setLocalContent(savedContent);
	}, [savedContent, setLocalContent]);

	return {
		localContent,
		setLocalContent,
		savedContent,
		setSavedContent,
		isDirty,
		handleSave,
		handleRevert,
	};
}
