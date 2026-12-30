/**
 * The one delete every Delete path runs (the message's button, `maestro-cli tab delete-message`, a
 * Federation client of this desktop). A hosted agent's message is deleted on its host, never here
 * alone; a local one leaves the provider session first. Either way the tab names what left.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {} from '../../../renderer/global';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import type { LogEntry } from '../../../renderer/types';

vi.mock('../../../renderer/services/hostedTurns', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/services/hostedTurns')>()),
	hostedTargetOf: vi.fn(() => undefined),
	isHostTab: vi.fn(() => true),
}));
vi.mock('../../../renderer/services/peerMirror', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/services/peerMirror')>()),
	actOnMirroredAgentQuietly: vi.fn(),
}));

import {
	deleteTabMessage,
	runRemoteDeleteMessage,
} from '../../../renderer/services/messageDeletion';
import { hostedTargetOf } from '../../../renderer/services/hostedTurns';
import { runShellCommand } from '../../../renderer/services/shellCommand';
import { SHELL_DELETE_REFUSAL } from '../../../shared/chatShellCommands';
import { actOnMirroredAgentQuietly } from '../../../renderer/services/peerMirror';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';

const entry = (id: string, source: LogEntry['source'], text = id): LogEntry => ({
	id,
	source,
	text,
	timestamp: 1,
});

function seed() {
	const tab = createMockAITab({
		id: 't1',
		agentSessionId: 'sess-1',
		logs: [entry('m1', 'user', 'first'), entry('r1', 'ai'), entry('m2', 'user', 'second')],
	});
	useSessionStore.setState({
		sessions: [
			createMockSession({
				id: 'a1',
				cwd: '/project',
				aiTabs: [tab],
				activeTabId: 't1',
				aiCommandHistory: ['first', 'second'],
			}),
		],
	});
}

const tabOf = () => useSessionStore.getState().sessions[0].aiTabs[0];

beforeEach(() => {
	vi.mocked(hostedTargetOf).mockReturnValue(undefined);
	vi.mocked(actOnMirroredAgentQuietly).mockReset();
	vi.mocked(window.maestro.agentSessions.deleteMessagePair).mockReset();
	vi.mocked(window.maestro.agentSessions.deleteMessagePair).mockResolvedValue({ success: true });
	seed();
});

describe('deleteTabMessage', () => {
	it('forgets the stored hand-off rows of the turn it deletes, so a reopen cannot show them', async () => {
		const forget = vi.mocked(window.maestro.agentSessions.removeHandoffRows);
		forget.mockClear();
		const pill = { ...entry('p1', 'system'), delegation: { kind: 'dispatch' } } as LogEntry;
		useSessionStore.getState().updateAiTab('a1', 't1', (tab) => ({
			...tab,
			logs: [tab.logs[0], pill, ...tab.logs.slice(1)],
		}));

		await deleteTabMessage('a1', 't1', 'm1');

		expect(forget).toHaveBeenCalledWith('sess-1', ['p1']);
	});

	it('deletes a local message from the provider session, then from the tab, and names what left', async () => {
		expect(await deleteTabMessage('a1', 't1', 'm1')).toEqual({
			ok: true,
			removedIds: ['m1', 'r1'],
		});
		expect(window.maestro.agentSessions.deleteMessagePair).toHaveBeenCalledWith(
			'claude-code',
			'/project',
			'sess-1',
			'm1',
			'first',
			undefined,
			'a1'
		);
		expect(tabOf().logs.map((log) => log.id)).toEqual(['m2']);
		expect(tabOf().deletedEntryIds).toEqual(['m1', 'r1']);
		expect(useSessionStore.getState().sessions[0].aiCommandHistory).toEqual(['second']);
	});

	it('looks for the newest message by its provider id, and keeps it in recall, when asked to', async () => {
		await deleteTabMessage('a1', 't1', 'm1', {
			providerMessageId: 'provider-uuid',
			newest: true,
			keepRecall: true,
		});
		expect(window.maestro.agentSessions.deleteMessagePair).toHaveBeenCalledWith(
			'claude-code',
			'/project',
			'sess-1',
			'provider-uuid',
			'first',
			undefined,
			'a1',
			{ newest: true }
		);
		expect(useSessionStore.getState().sessions[0].aiCommandHistory).toEqual(['first', 'second']);
	});

	it('lets go of a provider session the delete emptied, which could not be resumed', async () => {
		vi.mocked(window.maestro.agentSessions.deleteMessagePair).mockResolvedValue({
			success: true,
			emptied: true,
		});
		await deleteTabMessage('a1', 't1', 'm1');
		expect(tabOf().agentSessionId).toBeNull();
	});

	it('keeps the message when the provider refuses, and says it is still in the context', async () => {
		vi.mocked(window.maestro.agentSessions.deleteMessagePair).mockResolvedValue({
			success: false,
			error: 'disk full',
		});
		const outcome = await deleteTabMessage('a1', 't1', 'm1');
		expect(outcome).toMatchObject({ ok: false, color: 'red' });
		expect(!outcome.ok && outcome.message).toBe("It remains in the agent's context. disk full");
		expect(tabOf().logs).toHaveLength(3);
	});

	it('refuses to delete the card of a command that still runs here', async () => {
		vi.mocked(window.maestro.process.runCommand).mockReturnValue(new Promise(() => {}));
		const session = useSessionStore.getState().sessions[0];
		void runShellCommand({ session, tabId: 't1', command: 'npm test', logId: 'c1', reveal: false });
		expect(await deleteTabMessage('a1', 't1', 'c1')).toMatchObject({
			ok: false,
			message: SHELL_DELETE_REFUSAL,
		});
		// Nor inside the span of a message it was run after.
		expect(await deleteTabMessage('a1', 't1', 'm2')).toMatchObject({ ok: false });
		expect(tabOf().logs.map((log) => log.id)).toEqual(['m1', 'r1', 'm2', 'c1']);
		expect(window.maestro.agentSessions.deleteMessagePair).not.toHaveBeenCalled();
	});

	it("deletes a hosted agent's command card on its host too, so no computer draws it again", async () => {
		const act = vi.fn(async () => ({
			ok: true,
			result: { kind: 'delete-message', tabId: 't1', removedIds: ['c1'] },
		}));
		(window.maestro as unknown as Record<string, unknown>).federation = { act };
		useSessionStore.getState().updateAiTab('a1', 't1', (tab) => ({
			...tab,
			logs: [
				{
					...entry('c1', 'stdout'),
					shellCommand: { command: 'ls', cwd: '/', status: 'finished' as const },
				},
			],
		}));
		vi.mocked(hostedTargetOf).mockReturnValue({
			peerId: 'box',
			agentId: 'h1',
			tabPeer: { remoteId: 'r1' },
		});
		useSettingsStore.setState({ federationHostedAgents: true });
		expect(await deleteTabMessage('a1', 't1', 'c1')).toEqual({ ok: true, removedIds: ['c1'] });
		expect(act).toHaveBeenCalledWith(
			{ remoteId: 'r1' },
			'h1',
			expect.objectContaining({ kind: 'delete-message', messageId: 'c1' })
		);
		expect(tabOf()).toMatchObject({ logs: [], deletedEntryIds: ['c1'] });
		useSettingsStore.setState({ federationHostedAgents: false });
		delete (window.maestro as unknown as Record<string, unknown>).federation;
	});

	it("deletes a hosted agent's message on its host, never in a provider session here", async () => {
		vi.mocked(hostedTargetOf).mockReturnValue({ peerId: 'box', agentId: 'h1', tabPeer: '' });
		vi.mocked(actOnMirroredAgentQuietly).mockResolvedValue({
			result: { kind: 'delete-message', tabId: 't1', removedIds: ['m1', 'r1', 'host-only'] },
		});

		const outcome = await deleteTabMessage('a1', 't1', 'm1');

		expect(actOnMirroredAgentQuietly).toHaveBeenCalledWith('', 'h1', {
			kind: 'delete-message',
			tabId: 't1',
			messageId: 'm1',
		});
		expect(window.maestro.agentSessions.deleteMessagePair).not.toHaveBeenCalled();
		expect(outcome).toEqual({ ok: true, removedIds: ['m1', 'r1', 'host-only'] });
		expect(tabOf().logs.map((log) => log.id)).toEqual(['m2']);
		// Until the host's record names them, the tab's own list keeps the host's read from drawing them.
		expect(tabOf().deletedEntryIds).toEqual(['m1', 'r1', 'host-only']);
	});

	it('asks the host for a hosted message this machine never drew (the CLI, an unopened tab)', async () => {
		vi.mocked(hostedTargetOf).mockReturnValue({ peerId: 'box', agentId: 'h1', tabPeer: '' });
		vi.mocked(actOnMirroredAgentQuietly).mockResolvedValue({
			result: { kind: 'delete-message', tabId: 't1', removedIds: ['host-m', 'host-r'] },
		});

		const outcome = await deleteTabMessage('a1', 't1', 'host-m');

		expect(actOnMirroredAgentQuietly).toHaveBeenCalledWith('', 'h1', {
			kind: 'delete-message',
			tabId: 't1',
			messageId: 'host-m',
		});
		expect(outcome).toEqual({ ok: true, removedIds: ['host-m', 'host-r'] });
		expect(tabOf().logs).toHaveLength(3);
		expect(tabOf().deletedEntryIds).toEqual(['host-m', 'host-r']);
		expect(useSessionStore.getState().sessions[0].aiCommandHistory).toEqual(['first', 'second']);
	});

	it('keeps a hosted message the host did not delete, with the reason', async () => {
		vi.mocked(hostedTargetOf).mockReturnValue({ peerId: 'box', agentId: 'h1', tabPeer: '' });
		vi.mocked(actOnMirroredAgentQuietly).mockResolvedValue({
			error: 'This host cannot delete a message.',
		});
		const outcome = await deleteTabMessage('a1', 't1', 'm1');
		expect(!outcome.ok && outcome.message).toBe(
			"It remains in the agent's context. This host cannot delete a message."
		);
		expect(tabOf().logs).toHaveLength(3);
		expect(tabOf().deletedEntryIds).toBeUndefined();
	});

	it('refuses an entry that is not a message the person sent', async () => {
		const outcome = await deleteTabMessage('a1', 't1', 'r1');
		expect(outcome.ok).toBe(false);
		expect(window.maestro.agentSessions.deleteMessagePair).not.toHaveBeenCalled();
	});
});

describe('runRemoteDeleteMessage', () => {
	it('answers a CLI or a Federation client with the removed ids, or the reason', async () => {
		expect(
			await runRemoteDeleteMessage({
				action: 'delete',
				sessionId: 'a1',
				tabId: 't1',
				messageId: 'm1',
			})
		).toEqual({ success: true, removedIds: ['m1', 'r1'] });
		const missing = await runRemoteDeleteMessage({
			action: 'delete',
			sessionId: 'a1',
			tabId: 't1',
			messageId: 'gone',
		});
		expect(missing).toEqual({
			success: false,
			error: 'Message was not deleted. No message gone in this tab.',
		});
	});
});
