import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
	openOrCreateQuickChat,
	clearQuickChatActiveTab,
	switchQuickChatProvider,
	buildPromoteToAgentPrompt,
} from '../../../renderer/utils/quickChat';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import type { Session } from '../../../renderer/types';

describe('quickChat utilities', () => {
	beforeEach(() => {
		useSessionStore.setState({
			sessions: [],
			activeSessionId: '',
		});
		useGroupChatStore.setState({
			activeGroupChatId: null,
		});
		useUIStore.setState({
			activeFocus: 'sidebar',
			focusRequest: null,
		});
		useSettingsStore.setState({
			lastUsedAgentId: 'antigravity',
			lastUsedAgentModel: {},
			defaultShowThinking: 'on',
		});

		(window as any).maestro = {
			...(window as any).maestro,
			fs: {
				...(window as any).maestro?.fs,
				getQuickChatDir: vi.fn().mockResolvedValue('/tmp/maestro-quick-chat'),
			},
			agents: {
				...(window as any).maestro?.agents,
				detect: vi.fn().mockResolvedValue([
					{ id: 'antigravity', available: true },
					{ id: 'claude-code', available: true },
				]),
			},
			settings: {
				...(window as any).maestro?.settings,
				set: vi.fn().mockResolvedValue(undefined),
			},
		};
	});

	it('creates a singleton Quick Chat session in the temp directory and reuses it', async () => {
		const created = await openOrCreateQuickChat();

		expect(created.isQuickChat).toBe(true);
		expect(created.name).toBe('Quick Chat');
		expect(created.cwd).toBe('/tmp/maestro-quick-chat');
		expect(created.toolType).toBe('antigravity');
		expect(created.aiTabs).toHaveLength(1);
		expect(created.aiTabs[0].saveToHistory).toBe(false);
		expect(useSessionStore.getState().activeSessionId).toBe(created.id);
		expect(useUIStore.getState().activeFocus).toBe('main');
		expect(useUIStore.getState().focusRequest).toEqual({
			tab: { type: 'ai', id: created.aiTabs[0].id },
		});

		useUIStore.setState({ activeFocus: 'sidebar', focusRequest: null });
		const reopened = await openOrCreateQuickChat();
		expect(reopened.id).toBe(created.id);
		expect(useSessionStore.getState().sessions.filter((s) => s.isQuickChat)).toHaveLength(1);
		expect(useUIStore.getState().activeFocus).toBe('main');
		expect(useUIStore.getState().focusRequest).toEqual({
			tab: { type: 'ai', id: created.aiTabs[0].id },
		});
	});

	it('opens a fresh tab when createFreshTab is true and the active tab has messages', async () => {
		const session = await openOrCreateQuickChat();
		useSessionStore.getState().setSessions((prev) =>
			prev.map((s) =>
				s.id === session.id
					? {
							...s,
							aiTabs: s.aiTabs.map((t) => ({
								...t,
								logs: [
									{ id: 'log-1', timestamp: Date.now(), source: 'user', text: 'Quick question' },
								],
							})),
						}
					: s
			)
		);

		await openOrCreateQuickChat({ createFreshTab: true });

		const updated = useSessionStore.getState().sessions.find((s) => s.id === session.id)!;
		expect(updated.aiTabs).toHaveLength(2);
		expect(updated.activeTabId).toBe(updated.aiTabs[1].id);
		expect(updated.aiTabs[1].logs).toHaveLength(0);
	});

	it('clears the active Quick Chat tab cleanly in one click', async () => {
		const session = await openOrCreateQuickChat();
		useSessionStore.getState().setSessions((prev) =>
			prev.map((s) =>
				s.id === session.id
					? {
							...s,
							aiTabs: s.aiTabs.map((t) => ({
								...t,
								agentSessionId: 'conv-123',
								name: 'Old temp question',
								logs: [{ id: 'log-1', timestamp: Date.now(), source: 'user', text: 'Hi' }],
								inputValue: 'draft',
							})),
						}
					: s
			)
		);

		clearQuickChatActiveTab(session.id);

		const updated = useSessionStore.getState().sessions.find((s) => s.id === session.id)!;
		expect(updated.aiTabs[0].logs).toHaveLength(0);
		expect(updated.aiTabs[0].agentSessionId).toBeNull();
		expect(updated.aiTabs[0].name).toBeNull();
		expect(updated.aiTabs[0].inputValue).toBe('');
		expect(useUIStore.getState().focusRequest).toEqual({
			tab: { type: 'ai', id: updated.aiTabs[0].id },
		});
	});

	it('switches provider and resets active tab provider session id', async () => {
		const session = await openOrCreateQuickChat();
		useSessionStore.getState().setSessions((prev) =>
			prev.map((s) =>
				s.id === session.id
					? {
							...s,
							aiTabs: s.aiTabs.map((t) => ({ ...t, agentSessionId: 'conv-123' })),
						}
					: s
			)
		);

		switchQuickChatProvider(session.id, 'claude-code');

		const updated = useSessionStore.getState().sessions.find((s) => s.id === session.id)!;
		expect(updated.toolType).toBe('claude-code');
		expect(updated.aiTabs[0].agentSessionId).toBeNull();
	});

	it('builds a clean seed prompt when promoting a Quick Chat conversation to a project agent', async () => {
		const session = await openOrCreateQuickChat();
		const populated: Session = {
			...session,
			aiTabs: [
				{
					...session.aiTabs[0],
					logs: [
						{
							id: '1',
							timestamp: 1,
							source: 'user',
							text: 'How do I structure a FastAPI service?',
						},
						{
							id: '2',
							timestamp: 2,
							source: 'stdout',
							text: 'Use routers, schemas, and services.',
						},
					],
				},
			],
		};

		const prompt = buildPromoteToAgentPrompt(populated);
		expect(prompt).toContain('Continue this work as a dedicated project agent');
		expect(prompt).toContain('User: How do I structure a FastAPI service?');
		expect(prompt).toContain('Assistant: Use routers, schemas, and services.');
	});
});
