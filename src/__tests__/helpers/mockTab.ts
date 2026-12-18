/**
 * Shared test factories for tab mocks.
 *
 * Use these factories in tests instead of hand-rolling local `createMockTab`
 * or `createMockAITab` helpers. The defaults cover all required fields on
 * `AITab` / `FilePreviewTab`; pass overrides for any fields your test exercises.
 *
 * If your test depends on a specific default (e.g. a non-null `agentSessionId`
 * or pre-seeded `logs`), pass it explicitly via `overrides` at the call site
 * rather than adding project-wide drift to the defaults below.
 */

import type {
	AITab,
	FilePreviewTab,
	Group,
	Session,
	StagedDesignPick,
	TerminalTab,
} from '../../renderer/types';
import type { BrowserTab } from '../../shared/browserPage';
import { useSessionStore } from '../../renderer/stores/sessionStore';
import { createMockSession } from './mockSession';
import type { SketchTab } from '../../shared/sketch/types';

/**
 * Create a mock `AITab` with sensible defaults for all required fields.
 *
 * Defaults: idle state, null agentSessionId, null name, empty logs,
 * empty inputValue, empty stagedImages, fresh createdAt timestamp.
 *
 * Tests that need a specific non-default value should pass it via `overrides`.
 */
export function createMockAITab(overrides: Partial<AITab> = {}): AITab {
	return {
		id: 'tab-1',
		agentSessionId: null,
		name: null,
		starred: false,
		logs: [],
		inputValue: '',
		stagedImages: [],
		createdAt: Date.now(),
		state: 'idle',
		...overrides,
	} as AITab;
}

/**
 * Create a mock `StagedDesignPick`: a Design Mode chip staged on an AI tab's
 * composer (`AITab.stagedDesignPicks`).
 *
 * Defaults: an element chip with a short label, the one-word block `BLOCK`,
 * no note, and no screenshot.
 */
export function createMockDesignPick(overrides: Partial<StagedDesignPick> = {}): StagedDesignPick {
	return {
		id: 'pick-1',
		kind: 'element',
		label: 'button.cta "Sign up"',
		url: 'https://example.com',
		note: '',
		text: 'BLOCK',
		screenshot: null,
		createdAt: 1,
		...overrides,
	};
}

/**
 * Create a mock `FilePreviewTab` with sensible defaults for all required fields.
 */
export function createMockFileTab(overrides: Partial<FilePreviewTab> = {}): FilePreviewTab {
	return {
		id: 'file-tab-1',
		path: '/test/file.ts',
		name: 'file',
		extension: '.ts',
		content: '// test content',
		scrollTop: 0,
		searchQuery: '',
		editMode: false,
		editContent: undefined,
		createdAt: Date.now(),
		lastModified: Date.now(),
		...overrides,
	} as FilePreviewTab;
}

/**
 * Create a mock Sketch Book `SketchTab`. Pass a distinct `id` and `sketchId`
 * when a test holds more than one.
 */
export function createMockSketchTab(overrides: Partial<SketchTab> = {}): SketchTab {
	return {
		id: 'sketch-tab-1',
		sketchId: 'sketch-1',
		name: 'Whiteboard',
		createdAt: Date.now(),
		...overrides,
	};
}

/**
 * Create a mock `BrowserTab` with sensible defaults for all required fields.
 */
export function createMockBrowserTab(overrides: Partial<BrowserTab> = {}): BrowserTab {
	return {
		id: 'browser-tab-1',
		url: 'https://example.com/',
		title: 'Example',
		createdAt: Date.now(),
		canGoBack: false,
		canGoForward: false,
		isLoading: false,
		favicon: null,
		...overrides,
	};
}

/**
 * Create a mock `TerminalTab` with sensible defaults for all required fields.
 */
export function createMockTerminalTab(overrides: Partial<TerminalTab> = {}): TerminalTab {
	return {
		id: 'terminal-tab-1',
		name: null,
		shellType: 'zsh',
		pid: 0,
		cwd: '/test/project',
		createdAt: Date.now(),
		state: 'idle',
		...overrides,
	};
}

/**
 * Create a mock `Group` with sensible defaults for all required fields.
 */
export function createMockGroup(overrides: Partial<Group> = {}): Group {
	return {
		id: 'group-1',
		name: 'Test Group',
		emoji: '📁',
		collapsed: false,
		...overrides,
	};
}

/**
 * Seed `useSessionStore` with a single active session populated with the given
 * AI tabs and optional file tabs (plus any extra `Session` overrides).
 * Returns the seeded session ID.
 */
export function setupSessionWithTabs(
	tabs: AITab[],
	fileTabs: FilePreviewTab[] = [],
	activeTabId?: string,
	activeFileTabId?: string | null,
	overrides: Partial<Session> = {}
): string {
	const sessionId = overrides.id ?? 'test-session';
	const browserTabs = overrides.browserTabs ?? [];
	const terminalTabs = overrides.terminalTabs ?? [];
	const unifiedTabOrder = overrides.unifiedTabOrder ?? [
		...tabs.map((t) => ({ type: 'ai' as const, id: t.id })),
		...fileTabs.map((t) => ({ type: 'file' as const, id: t.id })),
		...browserTabs.map((t) => ({ type: 'browser' as const, id: t.id })),
		...terminalTabs.map((t) => ({ type: 'terminal' as const, id: t.id })),
	];

	const session = createMockSession({
		id: sessionId,
		aiTabs: tabs,
		activeTabId: activeTabId ?? tabs[0]?.id ?? '',
		filePreviewTabs: fileTabs,
		activeFileTabId: activeFileTabId ?? null,
		browserTabs,
		activeBrowserTabId: overrides.activeBrowserTabId ?? null,
		terminalTabs,
		activeTerminalTabId: overrides.activeTerminalTabId ?? null,
		unifiedTabOrder,
		closedTabHistory: [],
		unifiedClosedTabHistory: [],
		...overrides,
	});

	useSessionStore.setState({
		sessions: [session],
		activeSessionId: sessionId,
	});

	return sessionId;
}
