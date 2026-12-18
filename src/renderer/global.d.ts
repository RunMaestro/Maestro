/* eslint-disable @typescript-eslint/no-unused-vars */
/**
 * Global type declarations for the renderer process.
 *
 * `MaestroAPI` is derived directly from `src/main/preload/index.ts` so the
 * renderer contract stays in sync with the preload bridge. Add narrow overrides
 * here ONLY where renderer-specific types genuinely differ from the preload
 * pass-through bridge.
 */

import type { PreloadMaestroApi } from '../main/preload/index';
import type { LogEntry, Session } from './types';
import type { SessionRuntimeSnapshot, SessionTranscriptPatch } from '../shared/sessionTranscript';

// Vite raw imports for .md files
declare module '*.md?raw' {
	const content: string;
	export default content;
}

interface HTMLWebViewElement extends HTMLElement {
	src: string;
	partition: string;
	canGoBack: () => boolean;
	canGoForward: () => boolean;
	goBack: () => void;
	goForward: () => void;
	reload: () => void;
	stop: () => void;
	getURL: () => string;
	getTitle: () => string;
	isLoading: () => boolean;
	getWebContentsId?: () => number;
}

declare namespace JSX {
	interface IntrinsicElements {
		webview: React.DetailedHTMLProps<React.HTMLAttributes<HTMLElement>, HTMLElement> & {
			allowpopups?: boolean | 'true' | 'false';
			partition?: string;
			src?: string;
			useragent?: string;
		};
	}
}

type MaestroAPI = Omit<PreloadMaestroApi, 'sessions'> & {
	// Renderer-typed session persistence bridge: main/preload cannot import
	// renderer `Session` or `LogEntry` types directly.
	sessions: Omit<
		PreloadMaestroApi['sessions'],
		| 'getAll'
		| 'getBootstrap'
		| 'getDeferredContent'
		| 'getFileTabContent'
		| 'setAll'
		| 'setMany'
		| 'publishTranscript'
		| 'onTranscriptSync'
		| 'onLifecycleSync'
	> & {
		getAll: () => Promise<any[]>;
		getBootstrap: () => Promise<(Session & { transcriptSnapshots?: SessionRuntimeSnapshot[] })[]>;
		getDeferredContent: (
			sessionId: string,
			tabId: string | null,
			includeCommands: boolean
		) => Promise<{
			logs?: LogEntry[];
			shellLogs?: LogEntry[];
			agentCommands?: NonNullable<Session['agentCommands']>;
			agentCommandsScope?: string;
			aiCommandHistory?: string[];
			transcriptSnapshots?: SessionRuntimeSnapshot[];
		}>;
		getFileTabContent: (
			sessionId: string,
			tabId: string
		) => Promise<{
			content: string;
			editContent?: string;
			lastModified?: number;
			path?: string;
		} | null>;
		setAll: (sessions: any[], baselines?: any[]) => Promise<boolean>;
		setMany: (updates: any[], removeIds?: string[], baselines?: any[]) => Promise<boolean>;
		publishTranscript: (
			patch: SessionTranscriptPatch<LogEntry>,
			requestId?: string
		) => Promise<boolean>;
		onTranscriptSync: (handler: (patch: SessionTranscriptPatch<LogEntry>) => void) => () => void;
		onLifecycleSync: (
			handler: (payload: {
				added: any[];
				removedIds: string[];
				updated?: any[];
				baselines?: any[];
			}) => void
		) => () => void;
	};
};

declare global {
	interface Window {
		maestro: MaestroAPI;
		maestroTest?: {
			addToast: (
				type: 'success' | 'info' | 'warning' | 'error',
				title: string,
				message: string
			) => void;
			showPromptTooLong: (usageStats: any) => void;
		};
	}
}

export {};
