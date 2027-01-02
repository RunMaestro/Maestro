/**
 * useTabExportHandlers - extracted from App.tsx
 *
 * Provides handlers for tab content export operations:
 *   - Copy tab context to clipboard
 *   - Export tab as HTML file
 *   - Publish tab as GitHub Gist
 *
 * Reads from: sessionStore (sessions, activeSessionId), tabStore, modalStore
 */

import { useCallback } from 'react';
import type { Session, Theme, AITab } from '../../types';
import { useTabStore } from '../../stores/tabStore';
import { formatLogsForClipboard, hasThinkingEntries } from '../../utils/contextExtractor';
import { notifyToast } from '../../stores/notificationStore';
import { flashCopiedToClipboard } from '../../utils/flashCopiedToClipboard';
import { safeClipboardWrite } from '../../utils/clipboard';
import { logger } from '../../utils/logger';
import { projectTabProvider, resolveTabNativeProvider } from '../../utils/providerTabSessions';
import { useModalStore } from '../../stores/modalStore';
import { isTranscriptParked } from '../../../shared/parkedTranscript';
import { TRANSCRIPT_NOT_LOADED } from '../../services/parkedTranscripts';

// ============================================================================
// Dependencies interface
// ============================================================================

export interface UseTabExportHandlersDeps {
	/** Ref to latest sessions array */
	sessionsRef: React.RefObject<Session[]>;
	/** Ref to latest active session ID */
	activeSessionIdRef: React.RefObject<string | null>;
	/** Ref to latest theme */
	themeRef: React.RefObject<Theme>;
	/** Open the gist publish modal (local App.tsx state) */
	setGistPublishModalOpen: (open: boolean) => void;
}

// ============================================================================
// Return type
// ============================================================================

export interface CopyContextOptions {
	/** Include reasoning/thinking blocks in the copied text. Defaults to false. */
	includeThinking?: boolean;
}

export interface PublishTextAsGistOptions {
	/**
	 * Exact gist filename. Defaults to `<stem>_buffer.txt`, which suits a
	 * terminal scrollback but not a real file - a file publishes under its own
	 * name so the gist keeps its extension (and GitHub's syntax highlighting).
	 */
	filename?: string;
	/**
	 * Absolute path of the file this content came from. When set, the published
	 * URL is remembered against that path, so the file preview toolbar and the
	 * file tab menu both show it as published afterwards.
	 */
	filePath?: string;
}

export interface UseTabExportHandlersReturn {
	/**
	 * Copy tab conversation to clipboard.
	 * Pass `{ includeThinking: true }` to include reasoning/thinking blocks.
	 */
	handleCopyContext: (tabId: string, options?: CopyContextOptions) => void;
	/** Export tab as HTML file download */
	handleExportHtml: (tabId: string) => Promise<void>;
	/** Open Gist publish modal with tab content */
	handlePublishTabGist: (tabId: string) => void;
	/** Copy arbitrary text (e.g. a terminal buffer) to the clipboard with a toast. */
	handleCopyText: (text: string, subject?: string) => void;
	/** Queue arbitrary text for the Gist publish modal and open it. */
	handlePublishTextAsGist: (
		text: string,
		filenameStem: string,
		options?: PublishTextAsGistOptions
	) => void;
	/** Queue arbitrary text for transfer via the Send to Agent modal. */
	handleSendTextToAgent: (text: string, sourceName: string) => void;
}

// ============================================================================
// Hook implementation
// ============================================================================

export function useTabExportHandlers(deps: UseTabExportHandlersDeps): UseTabExportHandlersReturn {
	const { sessionsRef, activeSessionIdRef, themeRef, setGistPublishModalOpen } = deps;

	/**
	 * Resolve the active session and the specified tab.
	 * Returns null if session/tab is missing or tab has no logs.
	 */
	const resolveSessionAndTab = (tabId: string): { session: Session; tab: AITab } | null => {
		const currentSession = sessionsRef.current?.find((s) => s.id === activeSessionIdRef.current);
		if (!currentSession) return null;
		const tab = currentSession.aiTabs.find((t) => t.id === tabId);
		if (tab && isTranscriptParked(tab)) {
			// An export of the rows in memory would pass for the whole conversation.
			notifyToast({ type: 'error', title: 'Not Exported', message: TRANSCRIPT_NOT_LOADED });
			return null;
		}
		if (!tab || !tab.logs || tab.logs.length === 0) return null;
		return { session: currentSession, tab };
	};

	const handleCopyContext = useCallback((tabId: string, options?: CopyContextOptions) => {
		const resolved = resolveSessionAndTab(tabId);
		if (!resolved) return;

		const includeThinking = options?.includeThinking ?? false;
		// Only claim "with reasoning" when the tab actually has reasoning entries -
		// the flag alone isn't enough, since a caller could opt in to thinking on
		// a tab whose reasoning blocks have all been cleared.
		const hadThinking = includeThinking && hasThinkingEntries(resolved.tab.logs);
		const text = formatLogsForClipboard(resolved.tab.logs, { includeThinking });
		if (!text.trim()) {
			notifyToast({
				type: 'warning',
				title: 'Nothing to Copy',
				message: 'No user or assistant messages to copy.',
			});
			return;
		}

		// safeClipboardWrite, not navigator.clipboard: the async Clipboard API is
		// undefined over plain HTTP, which is how web-desktop is usually reached on
		// a plain LAN address, so the bare call threw before it ever copied.
		void safeClipboardWrite(text).then((copied) => {
			if (copied) {
				flashCopiedToClipboard(
					undefined,
					hadThinking ? 'Conversation Copied (with reasoning)' : 'Conversation Copied'
				);
				return;
			}
			logger.error('Failed to copy context: clipboard unavailable');
			notifyToast({
				type: 'error',
				title: 'Copy Failed',
				message: 'Failed to copy context to clipboard.',
			});
		});
	}, []);

	const handleExportHtml = useCallback(async (tabId: string) => {
		const resolved = resolveSessionAndTab(tabId);
		if (!resolved) return;

		if (!themeRef.current) return;

		try {
			const native = projectTabProvider(
				resolved.session,
				resolved.tab,
				resolveTabNativeProvider(resolved.tab, resolved.session)
			);
			const { downloadTabExport } = await import('../../utils/tabExport');
			await downloadTabExport(
				native.tab!,
				{
					name: resolved.session.name,
					cwd: resolved.session.cwd,
					toolType: native.agent.toolType,
				},
				themeRef.current
			);
			notifyToast({
				type: 'success',
				title: 'Export Complete',
				message: 'Conversation exported as HTML.',
			});
		} catch (err) {
			logger.error('Failed to export tab:', undefined, err);
			notifyToast({
				type: 'error',
				title: 'Export Failed',
				message: 'Failed to export conversation as HTML.',
			});
		}
	}, []);

	const handlePublishTabGist = useCallback((tabId: string) => {
		const resolved = resolveSessionAndTab(tabId);
		if (!resolved) return;

		// Convert logs to markdown-like text format
		const content = formatLogsForClipboard(resolved.tab.logs);
		if (!content.trim()) {
			notifyToast({
				type: 'warning',
				title: 'Nothing to Publish',
				message: 'No user or assistant messages to publish.',
			});
			return;
		}

		// Generate filename based on tab name or session ID
		const tabName =
			resolved.tab.name || (resolved.tab.agentSessionId?.slice(0, 8) ?? 'conversation');
		const filename = `${tabName.replace(/[^a-zA-Z0-9-_]/g, '_')}_context.md`;

		// Set content (with raw logs so the modal can re-format on toggle) and open the modal
		useTabStore.getState().setTabGistContent({ filename, content, sourceLogs: resolved.tab.logs });
		setGistPublishModalOpen(true);
	}, []);

	const handleCopyText = useCallback((text: string, subject = 'Buffer') => {
		if (!text.trim()) {
			notifyToast({
				type: 'warning',
				title: 'Nothing to Copy',
				message: `${subject} is empty.`,
			});
			return;
		}

		void safeClipboardWrite(text).then((copied) => {
			if (copied) {
				flashCopiedToClipboard(undefined, `${subject} Copied`);
				return;
			}
			logger.error('Failed to copy text: clipboard unavailable');
			notifyToast({
				type: 'error',
				title: 'Copy Failed',
				message: `Failed to copy ${subject.toLowerCase()} to clipboard.`,
			});
		});
	}, []);

	const handlePublishTextAsGist = useCallback(
		(text: string, filenameStem: string, options?: PublishTextAsGistOptions) => {
			if (!text.trim()) {
				notifyToast({
					type: 'warning',
					title: 'Nothing to Publish',
					message: 'Buffer is empty.',
				});
				return;
			}
			const safeStem = filenameStem.replace(/[^a-zA-Z0-9-_]/g, '_') || 'terminal';
			const filename = options?.filename || `${safeStem}_buffer.txt`;
			useTabStore
				.getState()
				.setTabGistContent({ filename, content: text, filePath: options?.filePath });
			setGistPublishModalOpen(true);
		},
		[]
	);

	const handleSendTextToAgent = useCallback((text: string, sourceName: string) => {
		if (!text.trim()) {
			notifyToast({
				type: 'warning',
				title: 'Nothing to Send',
				message: 'Buffer is empty.',
			});
			return;
		}
		useTabStore.getState().setPendingTerminalBufferSend({ content: text, sourceName });
		useModalStore.getState().openModal('sendToAgent');
	}, []);

	return {
		handleCopyContext,
		handleExportHtml,
		handlePublishTabGist,
		handleCopyText,
		handlePublishTextAsGist,
		handleSendTextToAgent,
	};
}
