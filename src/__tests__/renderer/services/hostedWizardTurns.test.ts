/**
 * The inline wizard of each kind of agent: a hosted agent's conversation and document turns run on
 * its host, and only there.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { generateInlineDocuments } from '../../../renderer/services/inlineWizardDocumentGeneration';
import {
	endInlineWizardConversation,
	sendWizardMessage,
	startInlineWizardConversation,
} from '../../../renderer/services/inlineWizardConversation';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { BridgeTransportError } from '../../../shared/bridgeError';
import { AGENT_MODES, createModeSession, type AgentMode } from '../../helpers/mockSession';

const maestro = window.maestro as any;
const ANSWER = JSON.stringify({ confidence: 90, ready: true, message: 'Ready to plan.' });

const useAgent = (mode: AgentMode) => {
	useSettingsStore.setState({ federationHostedAgents: true });
	useSessionStore.setState({ sessions: [createModeSession(mode, { id: 'agent-1' })] });
};

const conversation = () =>
	startInlineWizardConversation({
		ownerAgentId: 'agent-1',
		agentType: 'claude-code',
		directoryPath: '/project',
		projectName: 'Docs',
		mode: 'new',
		sessionCustomModel: 'opus',
	});

const generate = (signal?: AbortSignal) =>
	generateInlineDocuments({
		sessionId: 'agent-1',
		agentType: 'claude-code',
		directoryPath: '/project',
		projectName: 'Docs',
		conversationHistory: [],
		mode: 'new',
		autoRunFolderPath: '/project/.maestro/playbooks',
		signal,
	});

describe('the inline wizard of a hosted agent', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		maestro.agents.get.mockResolvedValue({
			id: 'claude-code',
			available: true,
			command: 'claude',
			args: [],
		});
		maestro.process.spawn.mockResolvedValue(undefined);
		maestro.process.kill.mockResolvedValue(true);
		maestro.autorun.watchFolder.mockResolvedValue({ success: true });
		maestro.autorun.unwatchFolder.mockResolvedValue({ success: true });
		maestro.autorun.listDocs.mockResolvedValue({ success: true, tree: [] });
		maestro.federation.turnStart.mockReset().mockResolvedValue(undefined);
		maestro.federation.turnCancel.mockReset().mockResolvedValue(true);
		maestro.federation.turnWait
			.mockReset()
			.mockResolvedValue({ status: 'completed', answer: ANSWER, agentSessionId: 's1' });
		useAgent('hosted');
	});

	it('runs a discovery turn on the host, read-only, and reads its answer', async () => {
		// The provider need not be installed on the computer that only looks at the agent.
		maestro.agents.get.mockResolvedValue(null);
		maestro.federation.turnWait.mockResolvedValueOnce({ status: 'running' });
		const result = await sendWizardMessage(conversation(), 'Hello', []);
		expect(result).toMatchObject({
			success: true,
			response: { ready: true, message: 'Ready to plan.' },
			agentSessionId: 's1',
		});
		expect(maestro.federation.turnStart).toHaveBeenCalledExactlyOnceWith(
			'agent-1',
			expect.any(String),
			expect.objectContaining({ permissionMode: 'readonly', model: 'opus' })
		);
		expect(maestro.process.spawn).not.toHaveBeenCalled();
	});

	it.each(AGENT_MODES.filter((mode) => mode !== 'hosted'))(
		'runs the turn of a %s agent from here as before',
		async (mode) => {
			useAgent(mode);
			const session = conversation();
			const sent = sendWizardMessage(session, 'Hello', []);
			await vi.waitFor(() => expect(maestro.process.spawn).toHaveBeenCalled(), { interval: 5 });
			maestro.process.onExit.mock.calls[0][0](session.sessionId, 0);
			await sent;
			expect(maestro.federation.turnStart).not.toHaveBeenCalled();
		}
	);

	it('asks for the answer again, and never for the turn, after a dropped browser socket', async () => {
		const dropped = new BridgeTransportError(
			'The connection closed.',
			'BRIDGE_DISCONNECTED',
			'unknown'
		);
		maestro.federation.turnStart.mockRejectedValue(dropped);
		maestro.federation.turnWait.mockRejectedValueOnce(dropped);
		vi.useFakeTimers();
		try {
			const sent = sendWizardMessage(conversation(), 'Hello', []);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(await sent).toMatchObject({ success: true });
		} finally {
			vi.useRealTimers();
		}
		expect(maestro.federation.turnStart).toHaveBeenCalledTimes(1);
		const [turnId] = maestro.federation.turnWait.mock.calls[0];
		expect(maestro.federation.turnStart.mock.calls[0][1]).toBe(turnId);
	});

	it("shows the host's refusal and does not run the turn here", async () => {
		maestro.federation.turnWait.mockResolvedValue({
			status: 'failed',
			started: false,
			error: 'This host is too old. Update Maestro on it.',
		});
		expect(await sendWizardMessage(conversation(), 'Hello', [])).toMatchObject({
			success: false,
			error: expect.stringContaining('Update Maestro'),
		});
		expect(maestro.process.spawn).not.toHaveBeenCalled();
	});

	it('stops the turn on the host when the wizard ends', async () => {
		maestro.federation.turnWait.mockReturnValue(new Promise(() => {}));
		const session = conversation();
		const sent = sendWizardMessage(session, 'Hello', []);
		await vi.waitFor(() => expect(maestro.federation.turnWait).toHaveBeenCalled(), { interval: 5 });
		await endInlineWizardConversation(session);
		expect(await sent).toMatchObject({ success: false });
		expect(maestro.federation.turnCancel).toHaveBeenCalledExactlyOnceWith(
			maestro.federation.turnStart.mock.calls[0][1]
		);
		expect(maestro.process.kill).not.toHaveBeenCalled();
	});

	it('writes the documents on the host, and stops there when generation is cancelled', async () => {
		maestro.federation.turnWait.mockReturnValue(new Promise(() => {}));
		const controller = new AbortController();
		const generated = generate(controller.signal);
		await vi.waitFor(() => expect(maestro.federation.turnWait).toHaveBeenCalled(), { interval: 5 });
		expect(maestro.federation.turnStart.mock.calls[0]).toEqual([
			'agent-1',
			expect.any(String),
			expect.objectContaining({ permissionMode: 'full' }),
		]);
		controller.abort();
		expect(await generated).toMatchObject({ success: false });
		expect(maestro.federation.turnCancel).toHaveBeenCalledTimes(1);
		expect(maestro.process.spawn).not.toHaveBeenCalled();
		expect(maestro.process.kill).not.toHaveBeenCalled();
	});
});
