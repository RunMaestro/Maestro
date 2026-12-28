/**
 * Slash command discovery keeps one list per tab provider scope. A local Claude
 * probe that already ran must not count as done for a tab that was switched to
 * another provider and back: that tab has no Claude list any more, so skipping
 * the probe left it without Claude's built-in slash commands.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useWizardHandlers } from '../../../renderer/hooks/wizard/useWizardHandlers';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import type { ToolType } from '../../../renderer/types';

const SESSION_ID = 'session-probe';
const TAB_ID = 'tab-probe';

function setTabProvider(provider: ToolType | undefined) {
	useSessionStore.setState((state) => ({
		sessions: state.sessions.map((session) =>
			session.id === SESSION_ID
				? {
						...session,
						aiTabs: session.aiTabs.map((tab) =>
							tab.id === TAB_ID ? { ...tab, tabProvider: provider } : tab
						),
					}
				: session
		),
	}));
}

// Neither bridge call is in the shared maestro mock, so this suite installs its own.
const discoverSlashCommands = vi.fn(async (toolType: string) => [
	{ name: toolType === 'codex' ? 'review' : 'compact' },
]);
const getCommands = vi.fn(async () => []);

/** A wizard context whose every member is an inert function: this suite never opens a wizard. */
function inertContext<T extends object>(known: T): T {
	const stubs = new Map<PropertyKey, unknown>();
	return new Proxy(known, {
		get: (target, key) => {
			if (key in target) return target[key as keyof T];
			if (!stubs.has(key)) stubs.set(key, vi.fn());
			return stubs.get(key);
		},
	});
}

function probesFor(provider: ToolType): number {
	return discoverSlashCommands.mock.calls.filter(([toolType]) => toolType === provider).length;
}

describe('useWizardHandlers slash command probe', () => {
	beforeEach(() => {
		discoverSlashCommands.mockClear();
		getCommands.mockClear();
		Object.assign(window.maestro.agents, { discoverSlashCommands });
		Object.assign(window.maestro.claude, { getCommands });
		const session = createMockSession({
			id: SESSION_ID,
			toolType: 'claude-code',
			aiTabs: [createMockAITab({ id: TAB_ID })],
			activeTabId: TAB_ID,
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: SESSION_ID });
	});

	it('probes Claude again when a tab returns to Claude from another provider', async () => {
		renderHook(() =>
			useWizardHandlers({
				slashCommandOpen: true,
				inlineWizardContext: inertContext({ wizardActiveTabs: new Map() }) as never,
				wizardContext: inertContext({ state: {} }) as never,
				spawnBackgroundSynopsis: vi.fn() as never,
				addHistoryEntry: vi.fn() as never,
				startBatchRun: vi.fn() as never,
				handleAutoRunRefreshRef: { current: null } as never,
				setInputValueRef: { current: null } as never,
				inputRef: { current: null } as never,
			} as never)
		);
		await waitFor(() => expect(probesFor('claude-code')).toBe(1), { interval: 5 });

		act(() => setTabProvider('codex'));
		await waitFor(() => expect(probesFor('codex')).toBe(1), { interval: 5 });

		act(() => setTabProvider(undefined));
		await waitFor(() => expect(probesFor('claude-code')).toBe(2), { interval: 5 });
	});
});
