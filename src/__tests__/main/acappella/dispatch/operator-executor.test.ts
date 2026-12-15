/**
 * The Operator's executor: each action reaches the renderer through a channel a
 * click or `maestro-cli` already uses, and says back one short line.
 *
 * What is pinned here: a go-to is a navigation (empty prompt, so nothing is
 * ever sent), Next Unread says so honestly when there is nothing, and a surface
 * whose Encore Feature is off is refused by name instead of opened.
 */

import { describe, expect, it, vi } from 'vitest';

// The bridge is faked per test; these keep Electron out of the module graph.
vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../../main/utils/safe-send', () => ({
	isWebContentsAvailable: (win: unknown) => !!win,
}));
vi.mock('../../../../main/web-server/callbacks/remoteRequest', () => ({
	requestFromRenderer: vi.fn(),
}));

import { createVoiceOperatorExecutor } from '../../../../main/acappella/dispatch/operator-executor';
import { VoiceDispatchError } from '../../../../main/acappella/voice-session-service';
import type { RosterAgent } from '../../../../shared/acappella/protocol';
import type { RouteDecision } from '../../../../shared/acappella/route-decision';

const ROSTER: RosterAgent[] = [
	{
		sessionId: 'a-backend',
		name: 'Backend',
		agentType: 'claude-code',
		cwd: '/repo',
		tabs: [
			{ id: 't-auth', name: 'Auth bug', lastActiveAt: null },
			{ id: 't-blank', name: null, lastActiveAt: null },
		],
	},
];

function setup(options: { encore?: Record<string, boolean>; jump?: unknown } = {}) {
	const navigate = vi.fn(async (decision: RouteDecision) => ({
		agentSessionId: 'a-backend',
		agentName: 'Backend',
		tabId: decision.tabId ?? (decision.tabAction === 'new' ? 't-new' : 't-auth'),
		...(decision.tabAction === 'new' ? {} : { tabName: 'Auth bug' }),
		action:
			decision.tabAction === 'new'
				? ('created' as const)
				: decision.tabAction === 'recall'
					? ('recalled' as const)
					: ('focused' as const),
		promptSent: false,
	}));
	const bridge = {
		goToUnread: vi.fn(async () => (options.jump ?? { jumped: false }) as never),
		openSurface: vi.fn(),
	};
	const operate = createVoiceOperatorExecutor({
		navigate,
		bridge,
		getEncoreFeatures: () => options.encore ?? {},
	});
	return { operate, navigate, bridge };
}

describe('createVoiceOperatorExecutor: go-to', () => {
	it('navigates with an empty prompt, so nothing reaches the agent', async () => {
		const { operate, navigate } = setup();
		const result = await operate({ kind: 'go-to', sessionId: 'a-backend' }, { roster: ROSTER });

		expect(navigate).toHaveBeenCalledWith(
			{ target: { sessionId: 'a-backend' }, tabAction: 'current', prompt: '', confidence: 1 },
			ROSTER
		);
		expect(result).toMatchObject({ ok: true, spoken: 'Backend, Auth bug.' });
		expect(result.landing).toMatchObject({ agentSessionId: 'a-backend', tabId: 't-auth' });
	});

	it('recalls a named tab and opens a fresh one, by the same navigator', async () => {
		const { operate, navigate } = setup();
		await operate({ kind: 'go-to', sessionId: 'a-backend', tabId: 't-auth' }, { roster: ROSTER });
		expect(navigate.mock.calls[0][0]).toMatchObject({
			tabAction: 'recall',
			tabId: 't-auth',
			prompt: '',
		});

		const created = await operate(
			{ kind: 'go-to', sessionId: 'a-backend', newTab: true, tabName: 'Perf' },
			{ roster: ROSTER }
		);
		expect(navigate.mock.calls[1][0]).toMatchObject({
			tabAction: 'new',
			tabName: 'Perf',
			prompt: '',
		});
		expect(created.spoken).toBe('New tab on Backend.');
	});

	it('lets a navigator failure reach the session service', async () => {
		const { operate, navigate } = setup();
		navigate.mockRejectedValueOnce(new VoiceDispatchError('The tab is gone'));
		await expect(
			operate({ kind: 'go-to', sessionId: 'a-backend', tabId: 't-gone' }, { roster: ROSTER })
		).rejects.toBeInstanceOf(VoiceDispatchError);
	});
});

describe('createVoiceOperatorExecutor: unread', () => {
	it('says there is nothing unread rather than claiming a move', async () => {
		const { operate, bridge } = setup({ jump: { jumped: false } });
		const result = await operate({ kind: 'unread', direction: 'previous' }, { roster: ROSTER });
		expect(bridge.goToUnread).toHaveBeenCalledWith('previous');
		expect(result).toEqual({ ok: false, spoken: 'Nothing unread.' });
	});

	it('names where it landed from the roster', async () => {
		const { operate } = setup({
			jump: { jumped: true, agentSessionId: 'a-backend', tabId: 't-auth' },
		});
		const result = await operate({ kind: 'unread', direction: 'next' }, { roster: ROSTER });
		expect(result).toMatchObject({ ok: true, spoken: 'Backend, Auth bug.' });
		expect(result.landing).toMatchObject({ tabId: 't-auth', action: 'focused' });
	});

	it('names only the agent for an unnamed tab or an agent-level jump', async () => {
		const unnamed = setup({
			jump: { jumped: true, agentSessionId: 'a-backend', tabId: 't-blank' },
		});
		expect(
			(await unnamed.operate({ kind: 'unread', direction: 'next' }, { roster: ROSTER })).spoken
		).toBe('Backend.');

		const agentOnly = setup({ jump: { jumped: true, agentSessionId: 'a-backend' } });
		expect(
			await agentOnly.operate({ kind: 'unread', direction: 'next' }, { roster: ROSTER })
		).toEqual({ ok: true, spoken: 'Backend.' });
	});
});

describe('createVoiceOperatorExecutor: open-surface', () => {
	it('opens a surface over the maestro-cli open channel', async () => {
		const { operate, bridge } = setup();
		const result = await operate({ kind: 'open-surface', surface: 'settings' }, { roster: ROSTER });
		expect(bridge.openSurface).toHaveBeenCalledWith({ surface: 'settings' });
		expect(result).toEqual({ ok: true, spoken: 'Opening Settings.' });
	});

	it('refuses a surface whose Encore Feature is off, and says how to turn it on', async () => {
		const { operate, bridge } = setup({ encore: { maestroCue: false } });
		const result = await operate({ kind: 'open-surface', surface: 'cue' }, { roster: ROSTER });
		expect(bridge.openSurface).not.toHaveBeenCalled();
		expect(result.ok).toBe(false);
		expect(result.spoken).toContain('Maestro Cue');
		expect(result.spoken).not.toContain('→');
	});

	it('opens it once the feature is on', async () => {
		const { operate, bridge } = setup({ encore: { maestroCue: true } });
		await operate({ kind: 'open-surface', surface: 'cue' }, { roster: ROSTER });
		expect(bridge.openSurface).toHaveBeenCalledWith({ surface: 'cue' });
	});

	it('fails by name for a surface that does not exist', async () => {
		const { operate } = setup();
		await expect(
			operate({ kind: 'open-surface', surface: 'nowhere' }, { roster: ROSTER })
		).rejects.toBeInstanceOf(VoiceDispatchError);
	});
});
