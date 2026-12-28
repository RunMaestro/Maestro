import { vi } from 'vitest';
import type { AITab, FilePreviewTab, Session, TerminalTab } from '../../../../../renderer/types';
import type { BrowserTab } from '../../../../../shared/browserPage';
import { useModalStore } from '../../../../../renderer/stores/modalStore';
import { useSessionStore } from '../../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../../renderer/stores/settingsStore';
import {
	createMockAITab as createBaseMockAITab,
	createMockBrowserTab as createBaseMockBrowserTab,
	createMockFileTab as createBaseMockFileTab,
	createMockTerminalTab as createBaseMockTerminalTab,
	setupSessionWithTabs,
} from '../../../../helpers/mockTab';
import { clearLiveDraft } from '../../../../../renderer/utils/liveDraftStore';

export function createMockAITab(overrides: Partial<AITab> = {}): AITab {
	const id = overrides.id ?? `tab-${Math.random().toString(36).slice(2, 8)}`;
	return createBaseMockAITab({
		id,
		hasUnread: false,
		isAtBottom: true,
		...overrides,
	});
}

export function createMockFileTab(overrides: Partial<FilePreviewTab> = {}): FilePreviewTab {
	const id = overrides.id ?? `file-${Math.random().toString(36).slice(2, 8)}`;
	return createBaseMockFileTab({
		id,
		path: overrides.path ?? `/test/${id}.ts`,
		name: overrides.name ?? id,
		isLoading: false,
		...overrides,
	});
}

export function createMockBrowserTab(overrides: Partial<BrowserTab> = {}): BrowserTab {
	const id = overrides.id ?? `browser-${Math.random().toString(36).slice(2, 8)}`;
	return createBaseMockBrowserTab({ id, ...overrides });
}

export function createMockTerminalTab(overrides: Partial<TerminalTab> = {}): TerminalTab {
	const id = overrides.id ?? `terminal-${Math.random().toString(36).slice(2, 8)}`;
	return createBaseMockTerminalTab({ id, cwd: '/repo', ...overrides });
}

export function setupSession(overrides: Partial<Session> = {}): string {
	const aiTabs = overrides.aiTabs ?? [createMockAITab({ id: 'ai-1' })];
	const filePreviewTabs = overrides.filePreviewTabs ?? [];
	const sessionId = setupSessionWithTabs(
		aiTabs,
		filePreviewTabs,
		overrides.activeTabId,
		overrides.activeFileTabId,
		{
			inputMode: 'ai',
			...overrides,
		}
	);
	useSessionStore.setState({ groups: [] });
	return sessionId;
}

export function getSession(): Session {
	const state = useSessionStore.getState();
	const session = state.sessions.find((s) => s.id === state.activeSessionId);
	if (!session) {
		throw new Error('Expected active session');
	}
	return session;
}

export function resetTabHandlerStores(): void {
	useSessionStore.setState({
		sessions: [],
		activeSessionId: '',
		groups: [],
	});
	useModalStore.setState({
		modals: new Map(),
	});
	useSettingsStore.setState({
		defaultSaveToHistory: true,
		defaultShowThinking: undefined,
		fileTabAutoRefreshEnabled: false,
		browserHomeUrl: '',
		enterToSendAI: true,
	} as any);
	clearLiveDraft('ai-1');
	clearLiveDraft('ai-2');
	clearLiveDraft('ai-3');
	vi.clearAllMocks();
	vi.mocked(window.maestro.fs.readFile).mockResolvedValue('file content');
	vi.mocked(window.maestro.fs.stat).mockResolvedValue({
		size: 100,
		createdAt: new Date().toISOString(),
		modifiedAt: new Date().toISOString(),
	} as any);
}
