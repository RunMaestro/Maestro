/**
 * `navigate_command`, answered in the renderer: the keyboard's own walks and
 * filters, each answering with where the window landed.
 *
 * Pinned here: `where` reads the tab really in front (by kind and name), the
 * filter verbs drive the two stores to the asked state rather than flipping
 * them blindly, a walk reports `moved` from what actually changed, and a window
 * without App's agent walk says so instead of claiming a move.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetAllStores } from '../../helpers/resetStores';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab, createMockTerminalTab } from '../../helpers/mockTab';
import {
	readNavigateLocation,
	registerCycleAgent,
	runNavigateCommand,
} from '../../../renderer/services/interfaceNavigation';
import { registerGoToUnread } from '../../../renderer/services/unreadNavigation';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useUIStore } from '../../../renderer/stores/uiStore';

const BACKEND = createMockSession({
	id: 'a-backend',
	name: 'Backend',
	aiTabs: [createMockAITab({ id: 't-auth', name: 'Auth bug' })],
	activeTabId: 't-auth',
	terminalTabs: [createMockTerminalTab({ id: 'term-1', name: 'Build' })],
});
const DOCS = createMockSession({
	id: 'a-docs',
	name: 'Docs',
	aiTabs: [createMockAITab({ id: 't-readme', name: 'Readme' })],
	activeTabId: 't-readme',
});

beforeEach(() => {
	resetAllStores();
	useSessionStore.setState({ sessions: [BACKEND, DOCS], activeSessionId: 'a-backend' });
});

afterEach(() => {
	registerCycleAgent(null);
	registerGoToUnread(null);
});

describe('readNavigateLocation', () => {
	it('names the agent and the AI tab in front', () => {
		expect(readNavigateLocation()).toEqual({
			agentId: 'a-backend',
			agentName: 'Backend',
			tabId: 't-auth',
			tabName: 'Auth bug',
			tabKind: 'ai',
		});
	});

	it('names a terminal tab when the agent is in terminal mode', () => {
		useSessionStore.setState({
			sessions: [{ ...BACKEND, inputMode: 'terminal', activeTerminalTabId: 'term-1' }, DOCS],
		});
		expect(readNavigateLocation()).toMatchObject({ tabId: 'term-1', tabKind: 'terminal' });
	});

	it('is all nulls with no agent', () => {
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
		expect(readNavigateLocation().agentId).toBeNull();
	});
});

describe('runNavigateCommand: unread filters', () => {
	it('drives both filters on, then one off, to the state asked', () => {
		const on = runNavigateCommand({ action: 'unread-filter', scope: 'both', mode: 'on' });
		expect(on.filters).toEqual({ agents: true, tabs: true });

		// "On" again is not a flip: asking for the state twice leaves it there.
		runNavigateCommand({ action: 'unread-filter', scope: 'both', mode: 'on' });
		expect(useUIStore.getState().showUnreadOnly).toBe(true);

		const off = runNavigateCommand({ action: 'unread-filter', scope: 'tabs', mode: 'off' });
		expect(off.filters).toEqual({ agents: true, tabs: false });
	});

	it('toggles one filter without touching the other', () => {
		runNavigateCommand({ action: 'unread-filter', scope: 'agents', mode: 'toggle' });
		expect(useUIStore.getState()).toMatchObject({
			showUnreadAgentsOnly: true,
			showUnreadOnly: false,
		});
	});

	it('completes a half-filtered view when both are toggled', () => {
		useUIStore.setState({ showUnreadAgentsOnly: true, showUnreadOnly: false });
		const result = runNavigateCommand({ action: 'unread-filter', scope: 'both', mode: 'toggle' });
		expect(result.filters).toEqual({ agents: true, tabs: true });
	});
});

describe('runNavigateCommand: walks', () => {
	it('reports an agent walk as moved only when the agent changed', () => {
		registerCycleAgent(() => useSessionStore.setState({ activeSessionId: 'a-docs' }));
		const moved = runNavigateCommand({ action: 'agent', direction: 'next' });
		expect(moved).toMatchObject({ success: true, moved: true });
		expect(moved.location).toMatchObject({ agentName: 'Docs', tabName: 'Readme' });

		registerCycleAgent(() => {});
		expect(runNavigateCommand({ action: 'agent', direction: 'previous' }).moved).toBe(false);
	});

	it('refuses an agent walk in a window without App, instead of claiming one', () => {
		expect(runNavigateCommand({ action: 'agent', direction: 'next' })).toMatchObject({
			success: false,
		});
	});

	it('walks unread through the registered walk and reports whether it jumped', () => {
		expect(runNavigateCommand({ action: 'unread', direction: 'next' }).moved).toBe(false);
		registerGoToUnread(() => ({ jumped: true, agentSessionId: 'a-docs' }));
		expect(runNavigateCommand({ action: 'unread', direction: 'next' }).moved).toBe(true);
	});

	it('answers where without moving', () => {
		expect(runNavigateCommand({ action: 'where' })).toMatchObject({
			success: true,
			moved: false,
			filters: { agents: false, tabs: false },
		});
	});
});
