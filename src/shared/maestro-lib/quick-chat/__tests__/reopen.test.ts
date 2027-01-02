/**
 * Reopening a closed conversation with a host of plain functions: no desktop, no store, no
 * transcript on disk. The desktop's own binding is tested in
 * `renderer/services/quickChatRouter.test.ts`.
 */

import { describe, expect, it, vi } from 'vitest';

import type { NativeSessionBinding } from '../../agents/providerSwap';
import { SessionResumeRefusedError } from '../../agents/session-resume';
import {
	reopenConversation,
	type ConversationLocation,
	type ConversationReopenHost,
	type ConversationToRead,
	type ConversationToReopen,
	type ReopeningAgent,
} from '../reopen';

interface Transcript {
	messages: string[];
	nativeSessionBinding?: NativeSessionBinding;
}

const boundTo = (accountRef: string, nativeSessionId = 's-taxes'): NativeSessionBinding => ({
	version: 1,
	state: 'bound',
	provider: 'grok',
	nativeSessionId,
	accountRef,
	host: { kind: 'local', identity: 'machine' },
	cwd: '/project',
});

const taxes: ConversationToReopen = { agentSessionId: 's-taxes', name: 'Taxes' };
/** The same conversation, recorded with the account and host it belongs to. */
const ownedTaxes: ConversationToReopen = {
	...taxes,
	ownerAgentId: 'agent',
	nativeSessionBinding: boundTo('mine'),
};
const taxesTab = (id: string, nativeSessionBinding?: NativeSessionBinding) => ({
	id,
	agentSessionId: 's-taxes',
	nativeSessionBinding,
});

function agentOn(patch: Partial<ReopeningAgent> = {}) {
	let record: ReopeningAgent | undefined = {
		id: 'agent',
		toolType: 'claude-code',
		cwd: '/project',
		aiTabs: [{ id: 'build', agentSessionId: 's-build' }],
		...patch,
	};
	const host = {
		agent: vi.fn(() => record),
		location: vi.fn((): ConversationLocation | undefined => ({
			projectRoot: '/remote/project',
			sshRemoteId: 'server',
		})),
		read: vi.fn(
			async ({ nativeSessionBinding }: ConversationToRead): Promise<Transcript | null> => ({
				messages: ['what can I deduct?'],
				nativeSessionBinding,
			})
		),
		update: vi.fn((_agentId: string, change: (agent: ReopeningAgent) => ReopeningAgent) => {
			if (record) record = change(record);
		}),
		addTab: vi.fn<ConversationReopenHost<ReopeningAgent, Transcript>['addTab']>(
			(agent, _conversation, { provider, agentSessionId }) => ({
				tabId: 'reopened',
				agent: {
					...agent,
					aiTabs: [...agent.aiTabs, { id: 'reopened', tabProvider: provider, agentSessionId }],
				},
			})
		),
		log: { warn: vi.fn() },
	} satisfies ConversationReopenHost<ReopeningAgent, Transcript>;
	const onCreated = vi.fn();
	return {
		host,
		onCreated,
		record: () => record,
		/** Change the agent while its transcript is being read. */
		duringRead(change: (agent: ReopeningAgent) => ReopeningAgent | undefined) {
			host.read.mockImplementationOnce(async ({ nativeSessionBinding }) => {
				record = record && change(record);
				return { messages: ['what can I deduct?'], nativeSessionBinding };
			});
		},
		reopen: (conversation: ConversationToReopen, isCurrent?: () => boolean) =>
			reopenConversation(host, 'agent', conversation, { isCurrent, onCreated }),
	};
}

describe('reopenConversation', () => {
	it('reads the conversation where the agent keeps it and adds it as a tab', async () => {
		const { host, onCreated, record, reopen } = agentOn();
		expect(await reopen(taxes)).toBe('reopened');
		expect(host.read).toHaveBeenCalledExactlyOnceWith({
			projectRoot: '/remote/project',
			sshRemoteId: 'server',
			provider: 'claude-code',
			agentSessionId: 's-taxes',
			name: 'Taxes',
			ownerAgentId: undefined,
			nativeSessionBinding: undefined,
		});
		expect(record()?.aiTabs.map((tab) => tab.id)).toEqual(['build', 'reopened']);
		expect(onCreated).toHaveBeenCalledExactlyOnceWith('reopened');
	});

	it('keeps the verified owner on the tab, in the slot of its own provider', async () => {
		const { record, reopen } = agentOn({ toolType: 'grok' });
		expect(await reopen(ownedTaxes)).toBe('reopened');
		expect(record()?.aiTabs[1]).toMatchObject({
			tabProvider: 'grok',
			nativeSessionBinding: boundTo('mine'),
		});
	});

	it('does nothing for an agent that is gone', async () => {
		const { host, reopen } = agentOn();
		host.agent.mockReturnValue(undefined);
		expect(await reopen(taxes)).toBeNull();
		expect(host.read).not.toHaveBeenCalled();
	});

	it.each<[string, ConversationToReopen]>([
		['recorded by another agent', { ...taxes, ownerAgentId: 'other' }],
		['owned, with no agent recorded', { ...ownedTaxes, ownerAgentId: undefined }],
		['owned by nobody known', { ...ownedTaxes, nativeSessionBinding: undefined }],
		[
			'owned, as another conversation',
			{ ...ownedTaxes, nativeSessionBinding: boundTo('mine', 's-other') },
		],
	])('refuses a conversation %s, before reading it', async (_case, conversation) => {
		const { host, reopen } = agentOn({
			toolType: conversation.ownerAgentId === 'other' ? 'claude-code' : 'grok',
		});
		await expect(reopen(conversation)).rejects.toBeInstanceOf(SessionResumeRefusedError);
		expect(host.read).not.toHaveBeenCalled();
		expect(host.update).not.toHaveBeenCalled();
	});

	describe.each<[string, (agent: ReturnType<typeof agentOn>) => void]>([
		['the agent has no project folder', ({ host }) => host.location.mockReturnValue(undefined)],
		['the transcript cannot be read', ({ host }) => host.read.mockRejectedValue(new Error('EIO'))],
		['no message is left', ({ host }) => host.read.mockResolvedValue(null)],
		['the tab cannot be added', ({ host }) => host.addTab.mockReturnValue(null)],
	])('when %s', (_case, arrange) => {
		it('leaves an unowned conversation to a new tab', async () => {
			const agent = agentOn();
			arrange(agent);
			expect(await agent.reopen(taxes)).toBeNull();
			expect(agent.onCreated).not.toHaveBeenCalled();
		});

		it('refuses an owned one, so nothing starts in its place', async () => {
			const agent = agentOn({ toolType: 'grok' });
			arrange(agent);
			await expect(agent.reopen(ownedTaxes)).rejects.toBeInstanceOf(SessionResumeRefusedError);
			expect(agent.onCreated).not.toHaveBeenCalled();
		});
	});

	it('refuses a Grok conversation on an agent that runs another provider', async () => {
		const { host, reopen } = agentOn();
		host.location.mockReturnValue(undefined);
		const grok = { ...taxes, provider: 'grok' as const, ownerAgentId: 'agent' };
		await expect(reopen(grok)).rejects.toBeInstanceOf(SessionResumeRefusedError);
	});

	it('leaves a conversation never translated to this provider to a new tab', async () => {
		const { host, reopen } = agentOn({
			providerTranslationHistoryMappings: [
				{ tabId: 'history:s-taxes', sourceSessionId: 's-taxes', destinationSessionId: null },
			],
		});
		expect(await reopen(taxes)).toBeNull();
		expect(host.read).not.toHaveBeenCalled();
		expect(host.log.warn).toHaveBeenCalledOnce();
	});

	it('refuses when the host refuses the read, owned or not', async () => {
		const { host, reopen } = agentOn();
		const refusal = new SessionResumeRefusedError('Not yours');
		host.read.mockRejectedValue(refusal);
		await expect(reopen(taxes)).rejects.toBe(refusal);
	});

	it('refuses a transcript that was read under another account', async () => {
		const { host, record, reopen } = agentOn({ toolType: 'grok' });
		const before = record();
		host.read.mockResolvedValue({ messages: ['hi'], nativeSessionBinding: boundTo('theirs') });
		await expect(reopen(ownedTaxes)).rejects.toBeInstanceOf(SessionResumeRefusedError);
		expect(record()).toBe(before);
	});

	it('holds the owner it was given when the record changes during the read', async () => {
		const { duringRead, record, reopen } = agentOn({ toolType: 'grok' });
		const recorded = { ...ownedTaxes, nativeSessionBinding: boundTo('mine') };
		duringRead((agent) => {
			Object.assign(recorded.nativeSessionBinding, { accountRef: 'theirs' });
			return agent;
		});
		expect(await reopen(recorded)).toBe('reopened');
		expect(record()?.aiTabs[1]).toMatchObject({ nativeSessionBinding: boundTo('mine') });
	});

	it.each<[string, (agent: ReopeningAgent) => ReopeningAgent | undefined]>([
		['moves to another folder', (agent) => ({ ...agent, cwd: '/elsewhere' })],
		['changes account', (agent) => ({ ...agent, customEnvVars: { CLAUDE_CONFIG_DIR: '/b' } })],
		['changes provider', (agent) => ({ ...agent, toolType: 'codex' })],
		['is removed', () => undefined],
	])('refuses when the agent %s during the read', async (_case, change) => {
		const { duringRead, onCreated, reopen } = agentOn();
		duringRead(change);
		await expect(reopen(taxes)).rejects.toBeInstanceOf(SessionResumeRefusedError);
		expect(onCreated).not.toHaveBeenCalled();
	});

	it('keeps to the provider the record names when the agent changes its default', async () => {
		const { duringRead, record, reopen } = agentOn();
		duringRead((agent) => ({ ...agent, toolType: 'opencode' }));
		expect(await reopen({ ...taxes, provider: 'codex' })).toBe('reopened');
		expect(record()?.aiTabs[1]).toMatchObject({ tabProvider: 'codex', agentSessionId: 's-taxes' });
	});

	it('returns the tab that already holds the conversation, even one opened during the read', async () => {
		const { duringRead, host, onCreated, reopen } = agentOn();
		duringRead((agent) => ({ ...agent, aiTabs: [...agent.aiTabs, taxesTab('opened')] }));
		expect(await reopen(taxes)).toBe('opened');
		expect(await reopen(taxes)).toBe('opened');
		expect(host.addTab).not.toHaveBeenCalled();
		expect(onCreated).not.toHaveBeenCalled();
	});

	it("does not take another account's tab for the conversation", async () => {
		const { record, reopen } = agentOn({
			toolType: 'grok',
			aiTabs: [taxesTab('theirs', boundTo('theirs'))],
		});
		expect(await reopen(ownedTaxes)).toBe('reopened');
		expect(record()?.aiTabs.map((tab) => tab.id)).toEqual(['theirs', 'reopened']);
	});

	it('refuses when the tab that held it is closed during the read', async () => {
		const { duringRead, reopen } = agentOn({ aiTabs: [taxesTab('held')] });
		duringRead((agent) => ({ ...agent, aiTabs: [] }));
		await expect(reopen(taxes)).rejects.toBeInstanceOf(SessionResumeRefusedError);
	});

	it('opens no second tab for a conversation still answering in a closed one', async () => {
		const unowned = agentOn({ orphanedThinkingTabs: [taxesTab('closed')] });
		expect(await unowned.reopen(taxes)).toBeNull();
		expect(unowned.host.addTab).not.toHaveBeenCalled();

		const owned = agentOn({
			toolType: 'grok',
			orphanedThinkingTabs: [taxesTab('closed', boundTo('mine'))],
		});
		await expect(owned.reopen(ownedTaxes)).rejects.toBeInstanceOf(SessionResumeRefusedError);
		expect(owned.host.addTab).not.toHaveBeenCalled();
	});

	it('writes nothing once the tab is no longer wanted', async () => {
		const { onCreated, record, reopen } = agentOn({ toolType: 'grok' });
		const before = record();
		expect(await reopen(ownedTaxes, () => false)).toBeNull();
		expect(record()).toBe(before);
		expect(onCreated).not.toHaveBeenCalled();
	});
});
