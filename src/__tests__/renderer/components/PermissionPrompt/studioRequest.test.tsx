import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PermissionPrompt } from '../../../../renderer/components/PermissionPrompt/PermissionPrompt';
import { StudioRequestDock } from '../../../../renderer/components/PermissionPrompt/StudioRequest';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { useNotificationStore } from '../../../../renderer/stores/notificationStore';
import {
	usePermissionRequestStore,
	type PermissionRequestUI,
} from '../../../../renderer/stores/permissionRequestStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { useUIStore } from '../../../../renderer/stores/uiStore';
import type * as WindowContextModule from '../../../../renderer/contexts/WindowContext';
import { createMockSession } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';
import { mockTheme } from '../../../helpers/mockTheme';

let ownsSession: ((sessionId: string) => boolean) | undefined;
vi.mock('../../../../renderer/contexts/WindowContext', async (importOriginal) => ({
	...(await importOriginal<typeof WindowContextModule>()),
	useWindowContextOptional: () => ownsSession && { ownsSession },
}));

const session = createMockSession({
	id: 'agent',
	name: 'Fix invoices',
	toolType: 'claude-code',
	cwd: '/work/billing',
	aiTabs: [createMockAITab({ id: 'tab' })],
	activeTabId: 'tab',
});
const request = (requestId: string, command: string, tabId = 'tab'): PermissionRequestUI => ({
	requestId,
	sessionId: `agent-ai-${tabId}`,
	toolName: 'Bash',
	input: { command },
	createdAt: Date.now(),
});
const respond = vi.fn(async () => true);
const show = (threadOpen: boolean) =>
	render(
		<LayerStackProvider>
			<PermissionPrompt theme={mockTheme} />
			{threadOpen && <StudioRequestDock theme={mockTheme} session={session} tabId="tab" />}
		</LayerStackProvider>
	);
const ask = (...requests: PermissionRequestUI[]) =>
	act(() => requests.forEach((r) => usePermissionRequestStore.getState().enqueue(r)));

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['performance'] });
	Object.assign(window.maestro.process, { respondPermission: respond });
	useSettingsStore.setState((s) => ({
		encoreFeatures: { ...s.encoreFeatures, studio: true },
	}));
	useSessionStore.setState({ sessions: [session], activeSessionId: 'agent' });
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.clearAllMocks();
	ownsSession = undefined;
	usePermissionRequestStore.setState({ queue: [], inline: new Set(), focusRequestId: null });
	useNotificationStore.setState({ toasts: [] });
	useUIStore.setState({ leftSidebarOpen: true });
	useSettingsStore.setState((s) => ({
		encoreFeatures: { ...s.encoreFeatures, studio: false },
	}));
});

it('asks inside the open thread, without a dialog, a notice or the focus', () => {
	show(true);
	ask(request('a', 'git push --force'));
	expect(screen.queryByRole('dialog')).toBeNull();
	expect(screen.getByText('git push --force')).toBeTruthy();
	expect(screen.getByText(/High risk/)).toBeTruthy();
	expect(document.activeElement).toBe(document.body);
	expect(useNotificationStore.getState().toasts).toEqual([]);
});

it('does not approve the request that takes the place of an answered one mid double click', () => {
	show(true);
	ask(request('a', 'npm test'), request('b', 'rm -rf build'));
	vi.advanceTimersByTime(1000);
	fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
	fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
	expect(respond.mock.calls).toEqual([['a', { behavior: 'allow' }]]);

	vi.advanceTimersByTime(1000);
	fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
	expect(respond).toHaveBeenLastCalledWith('b', { behavior: 'allow' });
});

it('sends the note with a refusal', () => {
	show(true);
	ask(request('a', 'git push'));
	fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Open a pull request' } });
	fireEvent.click(screen.getByRole('button', { name: 'Deny and send' }));
	expect(respond).toHaveBeenCalledWith('a', {
		behavior: 'deny',
		message: 'Denied by the user, who said to do this instead: Open a pull request',
	});
});

it('announces a request whose thread is not open once, and drops the notice when it is answered', () => {
	useUIStore.setState({ leftSidebarOpen: false });
	show(false);
	ask(request('a', 'npm test'));
	expect(screen.queryByRole('dialog')).toBeNull();
	expect(useNotificationStore.getState().toasts.map((t) => t.title)).toEqual([
		'Fix invoices needs you',
	]);
	act(() => usePermissionRequestStore.getState().retainPending([]));
	expect(useNotificationStore.getState().toasts).toEqual([]);
});

it('leaves the popup to the open Left Bar, and raises it when the bar is folded away', () => {
	show(false);
	ask(request('a', 'npm test'));
	expect(useNotificationStore.getState().toasts).toEqual([]);
	act(() => useUIStore.setState({ leftSidebarOpen: false }));
	expect(useNotificationStore.getState().toasts.map((t) => t.title)).toEqual([
		'Fix invoices needs you',
	]);
	act(() => useUIStore.setState({ leftSidebarOpen: true }));
	expect(useNotificationStore.getState().toasts).toEqual([]);
});

it('asks in a dialog for a thread that another window holds', () => {
	ownsSession = () => false;
	show(false);
	ask(request('a', 'npm test'));
	expect(screen.getByRole('dialog', { name: 'Permission request' })).toBeTruthy();
	expect(screen.getByText('Fix invoices, in billing')).toBeTruthy();
	expect(useNotificationStore.getState().toasts).toEqual([]);
	vi.advanceTimersByTime(1000);
	fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
	expect(respond).toHaveBeenCalledWith('a', { behavior: 'allow' });
});

it.each([
	['its own thread, with a system notification while they are elsewhere', true, false, 1],
	['its own thread, without one while they look at it', true, true, 0],
	['the dialog, without one while they look at it', false, true, 0],
])('sounds and records a request shown in %s', (_case, inThread, focused, shown) => {
	if (!inThread) ownsSession = () => false;
	vi.spyOn(document, 'hasFocus').mockReturnValue(focused);
	const speak = vi.fn(async () => ({}));
	const notify = vi.fn(async () => ({}));
	Object.assign(window.maestro.notification, { speak, show: notify });
	useNotificationStore.setState((s) => ({
		history: [],
		config: {
			...s.config,
			audioFeedbackEnabled: true,
			audioFeedbackCommand: 'say',
			osNotificationsEnabled: true,
			historyEnabled: true,
		},
	}));
	show(inThread);
	ask(request('a', 'npm test'));
	const { toasts, history } = useNotificationStore.getState();
	expect(toasts).toEqual([]);
	expect(history.map((entry) => entry.title)).toEqual(['Fix invoices needs you']);
	expect(speak).toHaveBeenCalledTimes(1);
	expect(notify).toHaveBeenCalledTimes(shown);
	useNotificationStore.setState(useNotificationStore.getInitialState());
});

it('falls back to a dialog for a request no thread can show', () => {
	show(true);
	ask(request('a', 'npm test', 'closed-tab'));
	expect(screen.getByRole('dialog', { name: 'Permission request' })).toBeTruthy();
	expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Deny' }));
});
