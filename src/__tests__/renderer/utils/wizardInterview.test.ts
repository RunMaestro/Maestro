/**
 * Both wizard interviews, for every provider a user can pick, checked on the
 * arguments the main process really launches.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const agentsGet = vi.fn();
const spawn = vi.fn();
const listener = () => vi.fn(() => vi.fn());

vi.stubGlobal('window', {
	maestro: {
		agents: { get: agentsGet, getConfig: async () => ({}) },
		process: {
			spawn,
			kill: vi.fn().mockResolvedValue(undefined),
			onData: listener(),
			onExit: listener(),
			onStderr: listener(),
			onThinkingChunk: listener(),
			onToolExecution: listener(),
			onAgentError: listener(),
			onSessionId: listener(),
		},
		autorun: { listDocuments: vi.fn().mockResolvedValue([]) },
	},
});

import { AGENT_DEFINITIONS } from '../../../main/agents/definitions';
import { buildAgentArgs } from '../../../main/utils/agent-args';
import { conversationManager } from '../../../renderer/components/Wizard/services/conversationManager';
import {
	sendWizardMessage,
	startInlineWizardConversation,
} from '../../../renderer/services/inlineWizardConversation';
import { PICKABLE_AGENT_IDS } from '../../../shared/agentMetadata';

const CWD = '/test/project';

const interviews = {
	onboarding: async (agentType: any) => {
		await conversationManager.startConversation({
			agentType,
			directoryPath: CWD,
			projectName: 'Test',
		});
		void conversationManager.sendMessage('Hello', [], {});
	},
	inline: async (agentType: any) => {
		const session = await startInlineWizardConversation({
			agentType,
			directoryPath: CWD,
			projectName: 'Test',
			mode: 'ask',
		});
		void sendWizardMessage(session, 'Hello', [], {});
	},
};

async function launchArgs(agent: any, interview: keyof typeof interviews): Promise<string[]> {
	agentsGet.mockResolvedValue({ ...agent, available: true });
	await interviews[interview](agent.id);
	await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
	const { args, prompt, cwd, readOnlyMode, permissionMode, yoloMode } = spawn.mock.calls[0][0];
	return buildAgentArgs(agent, {
		baseArgs: args,
		prompt,
		cwd,
		readOnlyMode,
		permissionMode,
		yoloMode,
	});
}

const providers = PICKABLE_AGENT_IDS.map((id) => AGENT_DEFINITIONS.find((def) => def.id === id)!);
const names = Object.keys(interviews) as Array<keyof typeof interviews>;
const cases = (enforced: boolean) =>
	providers
		.filter((def) => (def.readOnlyCliEnforced === true) === enforced)
		.flatMap((def) => names.map((name) => [def.id, name, def] as const));

/** Grok needs its bypass flag to run headless, and plan mode wins over it. */
const KEEPS_BYPASS_FLAG = new Set(['grok']);

describe('wizard interviews', () => {
	beforeEach(() => {
		conversationManager.endConversation();
		agentsGet.mockReset();
		spawn.mockReset().mockResolvedValue(undefined);
	});

	it.each(cases(true))('%s: the %s interview is read-only', async (id, name, def) => {
		const args = await launchArgs(def, name);
		for (const arg of def.readOnlyArgs!) expect(args).toContain(arg);
		if (KEEPS_BYPASS_FLAG.has(id)) return;
		const bypass = [
			...(def.batchModeArgs ?? []),
			...(def.fullAccessArgs ?? []),
			...(def.yoloModeArgs ?? []),
		].filter((arg) => !def.readOnlyArgs!.includes(arg));
		expect(args.filter((arg) => bypass.includes(arg))).toEqual([]);
	});

	it.each(cases(false))(
		'%s enforces no read-only mode, so the %s interview keeps its launch flags',
		async (_id, name, def) => {
			const args = await launchArgs(def, name);
			for (const arg of def.batchModeArgs ?? []) expect(args).toContain(arg);
		}
	);

	it('covers both kinds of provider', () => {
		expect(new Set(cases(false).map(([id]) => id))).toEqual(new Set(['acp', 'hermes']));
		expect(cases(true).length + cases(false).length).toBe(providers.length * 2);
	});
});
