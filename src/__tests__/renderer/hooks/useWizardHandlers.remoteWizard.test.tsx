/** A wizard that runs on the desktop, driven from the web interface. */
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useWizardHandlers } from '../../../renderer/hooks/wizard/useWizardHandlers';
import type { UseWizardHandlersDeps } from '../../../renderer/hooks/wizard/useWizardHandlers';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import type { AITab } from '../../../renderer/types';
import type { WizardRemoteAction } from '../../../shared/wizardRemote';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import { resetStores } from '../../helpers/resetStores';
import { createMockMaestro } from '../../setup-maestro-mock';

let web = false;
vi.mock('../../../renderer/utils/runtimeContext', async (importOriginal) => ({
	...(await importOriginal<object>()),
	isWebDesktop: () => web,
}));

type Listener = (
	sessionId: string,
	tabId: string,
	action: WizardRemoteAction,
	channel: string
) => void;
let fromWeb: Listener | undefined;
let respond: ReturnType<typeof vi.fn>;
let controlWizard: ReturnType<typeof vi.fn>;

const doc = { filename: 'Phase-01.md', content: '- [ ] a', taskCount: 1 };
const live = {
	isActive: true,
	isWaiting: false,
	isGeneratingDocs: false,
	mode: 'new',
	confidence: 40,
	ready: false,
	conversationHistory: [{ id: 'm1', role: 'user', content: 'Plan it', timestamp: 1 }],
	generatedDocuments: [doc],
	subfolderPath: '/docs/plan',
	subfolderName: 'plan',
	error: null,
};

function render(state: object | undefined) {
	const context = {
		isWizardActive: Boolean(state),
		wizardActiveTabs: new Map(
			state ? [['wiz', { sessionId: 'session-1', isGeneratingDocs: false }]] : []
		),
		getStateForTab: vi.fn((tabId: string) => (tabId === 'wiz' ? state : undefined)),
		isWizardActiveForTab: vi.fn((tabId: string) => tabId === 'wiz' && Boolean(state)),
		selectWizardTab: vi.fn(),
		startWizard: vi.fn(),
		endWizard: vi.fn().mockResolvedValue(null),
		sendMessage: vi.fn().mockResolvedValue(undefined),
		generateDocuments: vi.fn().mockResolvedValue(undefined),
		cancelTurn: vi.fn().mockResolvedValue(undefined),
		retryLastMessage: vi.fn().mockResolvedValue(undefined),
		clearError: vi.fn(),
		setCrewCompatible: vi.fn(),
	};
	const setInput = vi.fn();
	const deps = {
		inlineWizardContext: context,
		wizardContext: { state: { isOpen: false }, completeWizard: vi.fn(), clearResumeState: vi.fn() },
		spawnBackgroundSynopsis: vi.fn(),
		addHistoryEntry: vi.fn(),
		startBatchRun: vi.fn(),
		handleAutoRunRefreshRef: { current: vi.fn() },
		setInputValueRef: { current: setInput },
		inputRef: { current: null },
	} as unknown as UseWizardHandlersDeps;
	return { ...renderHook(() => useWizardHandlers(deps)), context, setInput };
}

const wizTab = () => useSessionStore.getState().sessions[0].aiTabs.find((tab) => tab.id === 'wiz')!;

beforeEach(() => {
	web = false;
	fromWeb = undefined;
	respond = vi.fn();
	controlWizard = vi.fn().mockResolvedValue({ success: true });
	resetStores(useSessionStore, useModalStore);
	const base = createMockMaestro();
	(window as unknown as { maestro: unknown }).maestro = {
		...base,
		process: {
			...base.process,
			onRemoteControlWizard: (listener: Listener) => {
				fromWeb = listener;
				return () => {};
			},
			sendRemoteAutoRunResponse: respond,
		},
		web: { ...base.web, controlWizard },
	};
});

function open(activeTabId: string, wizardState?: object) {
	useSessionStore.setState({
		sessions: [
			createMockSession({
				id: 'session-1',
				toolType: 'claude-code',
				activeTabId,
				aiTabs: [
					createMockAITab({ id: 'chat' }),
					createMockAITab({ id: 'wiz', wizardState: wizardState as AITab['wizardState'] }),
				],
			}),
		],
		activeSessionId: 'session-1',
	});
}

describe('the desktop that runs the wizard', () => {
	it('keeps the drawn state of a wizard on a background tab current for its web clients', () => {
		open('chat');
		render(live);
		expect(wizTab().wizardState).toMatchObject({ isActive: true, confidence: 40 });
	});

	it('runs a web client action on the named tab, not on the one in front', () => {
		open('chat');
		const { context, setInput } = render(live);
		act(() => fromWeb!('session-1', 'wiz', { action: 'send', content: 'More tests' }, 'r1'));
		expect(context.sendMessage).toHaveBeenCalledWith(
			'More tests',
			undefined,
			expect.any(Object),
			'wiz'
		);
		expect(respond).toHaveBeenLastCalledWith('r1', { success: true });

		act(() => fromWeb!('session-1', 'wiz', { action: 'stop' }, 'r2'));
		expect(context.cancelTurn).toHaveBeenCalledWith('wiz');

		act(() => fromWeb!('session-1', 'wiz', { action: 'complete', startAutoRun: true }, 'r3'));
		expect(context.endWizard).toHaveBeenCalledWith('wiz');
		expect(wizTab().wizardState).toBeUndefined();
		expect(wizTab().name).toBe('plan');
		// The person at the desktop keeps their draft and their screen.
		expect(setInput).not.toHaveBeenCalled();
	});

	it('refuses a message while the wizard works, and any action once it has ended', () => {
		open('chat');
		const busy = render({ ...live, isWaiting: true });
		act(() => fromWeb!('session-1', 'wiz', { action: 'send', content: 'Again' }, 'r1'));
		expect(busy.context.sendMessage).not.toHaveBeenCalled();
		expect(respond).toHaveBeenLastCalledWith('r1', expect.objectContaining({ success: false }));
		busy.unmount();

		open('chat');
		const ended = render(undefined);
		act(() => fromWeb!('session-1', 'wiz', { action: 'generate' }, 'r2'));
		expect(ended.context.generateDocuments).not.toHaveBeenCalled();
		expect(respond).toHaveBeenLastCalledWith('r2', expect.objectContaining({ success: false }));
	});

	it('ends the wizard behind a tab that was closed first', () => {
		open('chat');
		const { context } = render(live);
		act(() =>
			useSessionStore.getState().setSessions((sessions) =>
				sessions.map((session) => ({
					...session,
					aiTabs: session.aiTabs.filter((tab) => tab.id !== 'wiz'),
				}))
			)
		);
		act(() => fromWeb!('session-1', 'wiz', { action: 'exit' }, 'r1'));
		expect(context.endWizard).toHaveBeenCalledWith('wiz');
		expect(respond).toHaveBeenLastCalledWith('r1', { success: true });
	});
});

describe('the web client that shows it', () => {
	beforeEach(() => {
		web = true;
		open('wiz', { ...live, mirrored: true });
	});

	it('draws the wizard as active and sends every action to the desktop', async () => {
		const { result, context } = render(undefined);
		expect(result.current.isWizardActiveForCurrentTab).toBe(true);
		expect(wizTab().wizardState?.mirrored).toBe(true);
		await act(async () => {
			await result.current.sendWizardMessageWithThinking('Hello');
			result.current.handleWizardLetsGo();
			result.current.handleStopWizardTurn('wiz');
			result.current.handleExitWizard();
		});
		expect(controlWizard.mock.calls.map(([, tabId, action]) => [tabId, action.action])).toEqual([
			['wiz', 'send'],
			['wiz', 'generate'],
			['wiz', 'stop'],
			['wiz', 'exit'],
		]);
		expect(context.sendMessage).not.toHaveBeenCalled();
		expect(context.endWizard).not.toHaveBeenCalled();
	});

	it('puts a refused message back in the composer', async () => {
		controlWizard.mockResolvedValue({ success: false, error: 'Busy' });
		const { result, setInput } = render(undefined);
		await act(async () => {
			await result.current.sendWizardMessageWithThinking('Hello', ['img']);
		});
		expect(setInput).toHaveBeenCalledWith('Hello');
		expect(wizTab().stagedImages).toEqual(['img']);
	});
});
