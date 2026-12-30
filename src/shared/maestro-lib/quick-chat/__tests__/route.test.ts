/**
 * Quick Chat's router with a host of plain functions: no desktop, no store, no model. The desktop's
 * own binding is tested in `renderer/services/quickChatRouter.test.ts`, and the scoring in
 * `shared/quickChatRouting.test.ts`.
 */

import { describe, expect, it, vi } from 'vitest';

import type { RouteLogLike } from '../../../quickChatRouting';
import type { NativeSessionBinding } from '../../agents/providerSwap';
import type { ClosedConversation } from '../conversations';
import { QUICK_CHAT_FOLLOW_UP_TIMEOUT_MS } from '../follow-up';
import {
	createQuickChatRouter,
	QUICK_CHAT_MODEL_TIMEOUT_MS,
	type RoutableAgent,
	type RoutableTab,
	type RouteCandidate,
	type QuickChatRouteContext,
} from '../route';

const said = (text: string): RouteLogLike => ({ source: 'user', text });

const tab = (id: string, text: string, patch: Partial<RoutableTab> = {}): RoutableTab => ({
	id,
	name: null,
	logs: [said(text)],
	createdAt: 1,
	agentSessionId: null,
	...patch,
});

const PACKAGE = 'where is my amazon package';
const BUILD = 'why does the windows build fail';
const packageTab = (patch?: Partial<RoutableTab>) => tab('package', PACKAGE, patch);
const buildTab = (patch?: Partial<RoutableTab>) => tab('build', BUILD, patch);

const taxes: ClosedConversation = {
	provider: 'claude-code',
	agentSessionId: 's-taxes',
	ownerAgentId: 'agent',
	name: 'Taxes',
	text: 'file my quarterly taxes',
	lastActiveAt: 1,
};
const ABOUT_TAXES = 'did my quarterly taxes get filed';

const boundTo = (accountRef: string): NativeSessionBinding => ({
	version: 1,
	state: 'bound',
	provider: 'grok',
	nativeSessionId: 's-taxes',
	accountRef,
	host: { kind: 'local', identity: 'machine' },
	cwd: '/project',
});

const NO_CHAT: QuickChatRouteContext = { currentTabId: null, ownedTabIds: new Set() };
const chatIn = (currentTabId: string): QuickChatRouteContext => ({
	currentTabId,
	ownedTabIds: new Set(),
});

function routerOn(agent: Partial<RoutableAgent>, closed: ClosedConversation[] = []) {
	const host = {
		transcript: vi.fn(
			async (_agent: RoutableAgent, _tabId: string): Promise<RouteLogLike[] | undefined> =>
				undefined
		),
		closedConversations: vi.fn(async () => closed),
		promptTemplate: vi.fn(async (): Promise<string | null> => '{{CONVERSATIONS}}\n{{MESSAGE}}'),
		ask: vi.fn(async (_agent: RoutableAgent, _prompt: string, _timeoutMs: number) => 'NEW'),
		reportUnreadable: vi.fn(),
		log: { warn: vi.fn() },
	};
	const router = createQuickChatRouter<RoutableAgent>(host);
	return {
		host,
		route: (message: string, context = NO_CHAT) =>
			router.route(
				{ id: 'agent', toolType: 'claude-code', aiTabs: [], ...agent },
				message,
				context
			),
		pick: router.pick,
	};
}

describe('createQuickChatRouter', () => {
	it('takes the tab the words name, without a model', async () => {
		const { host, route } = routerOn({ aiTabs: [buildTab(), packageTab()] });
		expect(await route('has my amazon package shipped')).toEqual({
			kind: 'open',
			tabId: 'package',
		});
		expect(host.ask).not.toHaveBeenCalled();
	});

	it('starts a new tab when nothing resembles the message', async () => {
		const { host, route } = routerOn({ aiTabs: [buildTab()] }, [taxes]);
		expect(await route('plan a birthday party')).toEqual({ kind: 'new' });
		expect(host.ask).not.toHaveBeenCalled();
	});

	it('reads the whole transcript, and the rows in memory when it cannot be read', async () => {
		const { host, route } = routerOn({ aiTabs: [tab('kept', 'thanks'), buildTab()] });
		host.transcript.mockImplementation(async (_agent, id) =>
			id === 'kept' ? [said(PACKAGE)] : undefined
		);
		expect(await route('has my amazon package shipped')).toEqual({ kind: 'open', tabId: 'kept' });
		expect(await route('is the windows build fixed')).toEqual({ kind: 'open', tabId: 'build' });
	});

	describe('which tabs are candidates', () => {
		const owned: QuickChatRouteContext = { currentTabId: null, ownedTabIds: new Set(['package']) };
		const open = { kind: 'open', tabId: 'package' };
		const none = { kind: 'new' };

		it.each<[string, Partial<RoutableTab>, QuickChatRouteContext, object]>([
			['a hidden tab', { hidden: true }, NO_CHAT, none],
			['a hidden tab the chat created', { hidden: true }, owned, open],
			['a busy tab', { state: 'busy' }, NO_CHAT, none],
			['a busy tab the chat created', { state: 'busy' }, owned, open],
			["the chat's own busy tab", { state: 'busy' }, chatIn('package'), open],
			['a tab running a wizard', { wizardState: { isActive: true } }, owned, none],
			['a tab whose wizard ended', { wizardState: { isActive: false } }, NO_CHAT, open],
		])('%s', async (_name, patch, context, expected) => {
			const { route } = routerOn({ aiTabs: [packageTab(patch), buildTab()] });
			expect(await route('has my amazon package shipped', context)).toEqual(expected);
		});
	});

	describe('a past conversation', () => {
		it('is chosen with what reopens it', async () => {
			const hosted = { ...taxes, hostTabId: 'host-tab' };
			const { route } = routerOn({ aiTabs: [buildTab()] }, [hosted]);
			const { text: _text, lastActiveAt: _lastActiveAt, ...reopen } = hosted;
			expect(await route(ABOUT_TAXES)).toEqual({ kind: 'closed', ...reopen });
		});

		const grok: ClosedConversation = {
			...taxes,
			provider: 'grok',
			nativeSessionBinding: boundTo('account-a'),
		};
		const live = (patch: Partial<RoutableTab>) => tab('live', 'thanks', patch);

		it.each<[string, Partial<RoutableAgent>, ClosedConversation, 'new' | 'closed']>([
			['an open tab', { aiTabs: [live({ agentSessionId: 's-taxes' })] }, taxes, 'new'],
			[
				'a tab closed mid-reply',
				{ orphanedThinkingTabs: [live({ agentSessionId: 's-taxes' })] },
				taxes,
				'new',
			],
			[
				'a tab now on another provider',
				{
					aiTabs: [
						live({
							tabProvider: 'codex',
							providerSessions: { 'claude-code': { agentSessionId: 's-taxes' } },
						}),
					],
				},
				taxes,
				'new',
			],
			[
				'the same id on another provider',
				{ aiTabs: [live({ tabProvider: 'codex', agentSessionId: 's-taxes' })] },
				taxes,
				'closed',
			],
			[
				"another agent's conversation of the same id",
				{ aiTabs: [live({ agentSessionId: 's-taxes' })] },
				{ ...taxes, ownerAgentId: 'another-agent' },
				'closed',
			],
			[
				'a tab proven to hold it',
				{
					toolType: 'grok',
					aiTabs: [live({ agentSessionId: 's-taxes', nativeSessionBinding: boundTo('account-a') })],
				},
				grok,
				'new',
			],
			[
				'the same id under another account',
				{
					toolType: 'grok',
					aiTabs: [live({ agentSessionId: 's-taxes', nativeSessionBinding: boundTo('account-b') })],
				},
				grok,
				'closed',
			],
		])('with %s: %4$s', async (_name, agent, conversation, expected) => {
			const { route } = routerOn(agent, [conversation]);
			expect((await route(ABOUT_TAXES)).kind).toBe(expected);
		});

		it('is left out when it cannot be read: the open tabs still route', async () => {
			const { host, route } = routerOn({ aiTabs: [packageTab(), buildTab()] });
			const failure = new Error('History is locked');
			host.closedConversations.mockRejectedValue(failure);
			expect(await route('has my amazon package shipped')).toEqual({
				kind: 'open',
				tabId: 'package',
			});
			expect(host.reportUnreadable).toHaveBeenCalledWith(failure);
		});
	});

	describe('a close call', () => {
		const FOLLOW_UP = 'and when does it arrive';
		const SHARED = 'my amazon refund and the windows licence';
		const agent = { aiTabs: [packageTab(), buildTab()] };

		it.each<[string, string, QuickChatRouteContext, object]>([
			['the number it chose', '2', chatIn('build'), { kind: 'open', tabId: 'package' }],
			['NEW', 'NEW', chatIn('build'), { kind: 'new' }],
			['a number it was not offered', '9', chatIn('build'), { kind: 'open', tabId: 'build' }],
			['a sentence', 'The first one', chatIn('build'), { kind: 'open', tabId: 'build' }],
			['a sentence, with no chat in progress', 'The first one', NO_CHAT, { kind: 'new' }],
		])('answered with %s', async (_name, answer, context, expected) => {
			const { host, route } = routerOn(agent);
			host.ask.mockResolvedValue(answer);
			expect(await route(SHARED, context)).toEqual(expected);
			expect(host.ask).toHaveBeenCalledOnce();
		});

		it('stays with the chat in progress when the model fails, and logs why', async () => {
			const { host, route } = routerOn(agent);
			const failure = new Error('timed out');
			host.ask.mockRejectedValue(failure);
			expect(await route(FOLLOW_UP, chatIn('build'))).toEqual({ kind: 'open', tabId: 'build' });
			expect(host.log.warn).toHaveBeenCalledWith(expect.any(String), undefined, failure);
		});

		it.each<[string, () => Promise<string | null>]>([
			['is missing', async () => null],
			['cannot be read', () => Promise.reject(new Error('no such file'))],
		])('asks nothing when the prompt %s', async (_name, template) => {
			const { host, route } = routerOn(agent);
			host.promptTemplate.mockImplementation(template);
			expect(await route(FOLLOW_UP, chatIn('build'))).toEqual({ kind: 'open', tabId: 'build' });
			expect(host.ask).not.toHaveBeenCalled();
		});

		it("asks on the provider of the chat's own tab, else the agent's", async () => {
			const { host, route } = routerOn({
				aiTabs: [packageTab(), buildTab({ tabProvider: 'codex' })],
			});
			await route(SHARED, chatIn('build'));
			await route(SHARED);
			expect(host.ask.mock.calls.map(([asked]) => asked.toolType)).toEqual([
				'codex',
				'claude-code',
			]);
		});

		it('gives the model the full time limit', async () => {
			const { host, route } = routerOn(agent);
			await route(SHARED);
			expect(host.ask.mock.calls[0][2]).toBe(QUICK_CHAT_MODEL_TIMEOUT_MS);
		});
	});

	describe('which question a message follows up on', () => {
		const asked = (key: string, text: string): RouteCandidate => ({
			key,
			kind: 'open',
			title: '',
			text,
			lastActiveAt: 1,
			current: false,
		});
		const questions = [asked('q1', PACKAGE), asked('q2', BUILD)];
		const pickOn = (answer: () => Promise<string>, message = 'why?') => {
			const { host, pick } = routerOn({});
			host.ask.mockImplementation(answer);
			const agent: RoutableAgent = { id: 'agent', toolType: 'codex', aiTabs: [] };
			return {
				host,
				agent,
				picked: pick(agent, message, questions, QUICK_CHAT_FOLLOW_UP_TIMEOUT_MS),
			};
		};

		it.each<[string, string, number | 'new' | null]>([
			['its number', '2', 1],
			['NEW', 'NEW', 'new'],
			['a number it was not offered', '3', null],
			['a sentence', 'The second one', null],
		])('answered with %s', async (_name, answer, expected) => {
			expect(await pickOn(async () => answer).picked).toBe(expected);
		});

		it('asks as the given agent, with every question and the short time limit', async () => {
			const { host, agent, picked } = pickOn(async () => '1', 'and when does it arrive');
			await picked;
			const [askedAs, prompt, timeoutMs] = host.ask.mock.calls[0];
			expect(askedAs).toBe(agent);
			for (const text of [PACKAGE, BUILD, 'and when does it arrive'])
				expect(prompt).toContain(text);
			expect(timeoutMs).toBe(QUICK_CHAT_FOLLOW_UP_TIMEOUT_MS);
		});

		it('has no answer when the model is too slow, and logs why', async () => {
			const failure = new Error('timed out');
			const { host, picked } = pickOn(() => Promise.reject(failure));
			expect(await picked).toBeNull();
			expect(host.log.warn).toHaveBeenCalledWith(expect.any(String), undefined, failure);
		});
	});
});
