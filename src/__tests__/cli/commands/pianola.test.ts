/**
 * @file pianola.test.ts
 * @description Tests for the Pianola CLI commands: Encore gating, read views,
 * and the watch loop (with the WebSocket client and dispatch mocked).
 */

import { describe, it, expect, vi, beforeEach, onTestFinished, type MockInstance } from 'vitest';
import { currentTurnMessages, type CurrentTurnRead } from '../../../shared/currentTurn';
import { classifyMessages } from '../../../shared/pianola/pianola-classifier';
import type { PianolaRule } from '../../../shared/pianola/types';

const { connectMock, sendCommandMock, disconnectMock, runDispatchMock } = vi.hoisted(() => ({
	connectMock: vi.fn(),
	sendCommandMock: vi.fn(),
	disconnectMock: vi.fn(),
	runDispatchMock: vi.fn(),
}));

vi.mock('../../../cli/services/storage', () => ({
	readSettingValue: vi.fn(),
	readSessions: vi.fn(() => []),
}));
vi.mock('../../../cli/services/pianola-store', () => ({
	readPianolaRules: vi.fn(() => []),
	readPianolaRulesResult: vi.fn(() => ({ rules: [], malformed: false })),
	appendPianolaDecision: vi.fn(),
	readPianolaDecisions: vi.fn(() => []),
	getPianolaProfile: vi.fn(() => ({ source: 'none', entry: null })),
	readPianolaSupervisorTargets: vi.fn(() => []),
}));
vi.mock('../../../cli/services/maestro-client', () => ({
	MaestroClient: class {
		connect = connectMock;
		sendCommand = sendCommandMock;
		disconnect = disconnectMock;
	},
}));
vi.mock('../../../cli/commands/dispatch', () => ({ runDispatch: runDispatchMock }));

import {
	buildPianolaHandoffPrompt,
	pianolaRules,
	pianolaLog,
	pianolaWatch,
	readPianolaScopeSnapshot,
} from '../../../cli/commands/pianola';
import {
	PIANOLA_WATCH_RETIRED_EXIT_CODE,
	WATCH_TAB_GONE_GRACE_MS,
} from '../../../shared/pianola/pianola-watcher';
import { readSessions, readSettingValue } from '../../../cli/services/storage';
import {
	readPianolaRules,
	readPianolaDecisions,
	appendPianolaDecision,
	readPianolaSupervisorTargets,
} from '../../../cli/services/pianola-store';
import { everythingSelection } from '../../../shared/pianola/pianola-everything';

function autoAnswerRule(): PianolaRule {
	return {
		id: 'rule-1',
		enabled: true,
		scope: 'global',
		match: { maxRisk: 'low', kinds: ['question'] },
		action: 'auto_answer',
		answer: 'Use tabs.',
		priority: 1,
		createdAt: 1,
		updatedAt: 1,
	};
}

function questionResponse(over: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		success: true,
		agentId: 'a1',
		messages: [
			{
				id: 'm1',
				role: 'assistant',
				source: 'ai',
				content: 'Should I name it count or total?',
				timestamp: '2026-01-01T00:00:00.000Z',
			},
		],
		...over,
	};
}

describe('pianola command gating', () => {
	let consoleSpy: MockInstance;
	let errorSpy: MockInstance;
	let exitSpy: MockInstance;

	beforeEach(() => {
		vi.clearAllMocks();
		consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
			throw new Error('__exit__');
		});
	});

	it('blocks rules when the pianola Encore flag is off', () => {
		vi.mocked(readSettingValue).mockReturnValue({ pianola: false });
		expect(() => pianolaRules({})).toThrow('__exit__');
		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('encore enable pianola'));
		expect(readPianolaRules).not.toHaveBeenCalled();
		expect(exitSpy).toHaveBeenCalledWith(1);
	});

	it('emits a JSON disabled error when --json is set', () => {
		vi.mocked(readSettingValue).mockReturnValue(undefined);
		expect(() => pianolaLog({ json: true })).toThrow('__exit__');
		const payload = JSON.parse(consoleSpy.mock.calls[0][0]);
		expect(payload).toMatchObject({ success: false, code: 'PIANOLA_DISABLED' });
	});

	it('lists rules when the flag is on', () => {
		vi.mocked(readSettingValue).mockReturnValue({ pianola: true });
		pianolaRules({});
		expect(readPianolaRules).toHaveBeenCalled();
		expect(consoleSpy).toHaveBeenCalledWith('No Pianola rules defined.');
	});

	it('shows the decision log when the flag is on', () => {
		vi.mocked(readSettingValue).mockReturnValue({ pianola: true });
		pianolaLog({});
		expect(readPianolaDecisions).toHaveBeenCalled();
		expect(consoleSpy).toHaveBeenCalledWith('No Pianola decisions recorded yet.');
	});
});

describe('pianola watch', () => {
	let exitSpy: MockInstance;

	beforeEach(() => {
		vi.clearAllMocks();
		vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
			throw new Error('__exit__');
		});
		connectMock.mockResolvedValue(undefined);
		disconnectMock.mockReturnValue(undefined);
		vi.mocked(readSettingValue).mockReturnValue({ pianola: true });
		vi.mocked(readPianolaRules).mockReturnValue([]);
	});

	it('refuses to run when the Encore flag is off, before connecting', async () => {
		vi.mocked(readSettingValue).mockReturnValue({ pianola: false });
		await expect(pianolaWatch('tab-1', { once: true })).rejects.toThrow('__exit__');
		expect(connectMock).not.toHaveBeenCalled();
	});

	it.each([undefined, 'fixture-manager'])(
		'escalates a question with no matching rule without dispatching (manager: %s)',
		async (manager) => {
			vi.stubEnv('MAESTRO_AGENT_ID', manager);
			onTestFinished(() => vi.unstubAllEnvs());
			sendCommandMock.mockResolvedValue(questionResponse());
			await pianolaWatch('tab-1', { once: true });
			expect(appendPianolaDecision).toHaveBeenCalledTimes(1);
			expect(runDispatchMock).not.toHaveBeenCalled();
			expect(disconnectMock).toHaveBeenCalled();
		}
	);

	it('does not reply to an agent that Auto Drive answers for', async () => {
		vi.mocked(readSessions).mockReturnValueOnce([
			{ id: 'a1', autoDrive: { enabled: true, instructions: 'If it is cheap, go ahead.' } },
		] as never);
		vi.mocked(readPianolaRules).mockReturnValue([autoAnswerRule()]);
		sendCommandMock.mockResolvedValue(questionResponse());
		await pianolaWatch('tab-1', { once: true });
		expect(runDispatchMock).not.toHaveBeenCalled();
		expect(appendPianolaDecision).toHaveBeenCalledTimes(1);
	});

	it('auto-answers via runDispatch when a rule matches', async () => {
		vi.mocked(readPianolaRules).mockReturnValue([autoAnswerRule()]);
		sendCommandMock.mockResolvedValue(questionResponse());
		runDispatchMock.mockResolvedValue({ success: true });
		await pianolaWatch('tab-1', { once: true });
		// A supervisor loop is not a consult: it opts out of the consult budget.
		expect(runDispatchMock).toHaveBeenCalledWith('a1', 'Use tabs.', {
			tab: 'tab-1',
			skipConsultBudget: true,
		});
		// Intent + outcome records.
		expect(appendPianolaDecision).toHaveBeenCalledTimes(2);
	});

	it.each([
		['only watches', { enabled: true }],
		['is paused', { enabled: false, drive: true }],
	])('answers nothing while Pianola %s all of Maestro', async (_what, standing) => {
		vi.mocked(readPianolaRules).mockReturnValue([autoAnswerRule()]);
		vi.mocked(readPianolaSupervisorTargets).mockReturnValueOnce([
			{
				id: 'all',
				kind: 'watch-scope',
				createdAt: 1,
				selection: everythingSelection(),
				managerAgentId: 'pianola',
				...standing,
			} as never,
		]);
		sendCommandMock.mockResolvedValue(questionResponse());
		await pianolaWatch('tab-1', { once: true });
		expect(runDispatchMock).not.toHaveBeenCalled();
		expect(vi.mocked(appendPianolaDecision).mock.calls[0][0]).toMatchObject({
			dispatched: false,
			decision: { action: 'escalate' },
		});
	});

	it('uses the --agent override as the dispatch target', async () => {
		vi.mocked(readPianolaRules).mockReturnValue([autoAnswerRule()]);
		sendCommandMock.mockResolvedValue(questionResponse({ agentId: 'a1' }));
		runDispatchMock.mockResolvedValue({ success: true });
		await pianolaWatch('tab-1', { once: true, agent: 'a2' });
		expect(runDispatchMock).toHaveBeenCalledWith('a2', 'Use tabs.', {
			tab: 'tab-1',
			skipConsultBudget: true,
		});
	});

	it('logs and exits the single run on a poll failure', async () => {
		sendCommandMock.mockRejectedValue(new Error('boom'));
		await pianolaWatch('tab-1', { once: true });
		expect(appendPianolaDecision).not.toHaveBeenCalled();
		expect(disconnectMock).toHaveBeenCalled();
	});

	it('retires with the retired exit code once the tab stays missing past the grace period', async () => {
		vi.useFakeTimers();
		try {
			sendCommandMock.mockResolvedValue({
				success: false,
				error: 'Tab not found: tab-1',
				code: 'TAB_NOT_FOUND',
			});
			const run = pianolaWatch('tab-1', { interval: '30' });
			await vi.advanceTimersByTimeAsync(WATCH_TAB_GONE_GRACE_MS + 60_000);
			await run;
			expect(process.exitCode).toBe(PIANOLA_WATCH_RETIRED_EXIT_CODE);
			// Polled through the grace period rather than retiring on the first miss.
			expect(sendCommandMock.mock.calls.length).toBeGreaterThan(1);
			expect(disconnectMock).toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
			process.exitCode = undefined;
		}
	});

	it('does not retire on a transient tab miss', async () => {
		sendCommandMock.mockResolvedValue({ success: false, code: 'TAB_NOT_FOUND' });
		await pianolaWatch('tab-1', { once: true });
		expect(process.exitCode).toBeUndefined();
	});

	it('retires an idle tab with nothing in flight', async () => {
		sendCommandMock.mockResolvedValue(
			questionResponse({
				messages: [
					{
						id: 'm1',
						role: 'user',
						source: 'user',
						content: 'thanks',
						timestamp: '2026-01-01T00:00:00.000Z',
					},
				],
			})
		);
		try {
			// A 1-second idle window is already exceeded by a message from January.
			await pianolaWatch('tab-1', { idleHours: String(1 / 3600) });
			expect(process.exitCode).toBe(PIANOLA_WATCH_RETIRED_EXIT_CODE);
		} finally {
			process.exitCode = undefined;
		}
	});

	it('exits when the connection cannot be established', async () => {
		connectMock.mockRejectedValue(new Error('no server'));
		await expect(pianolaWatch('tab-1', { once: true })).rejects.toThrow('__exit__');
		expect(exitSpy).toHaveBeenCalledWith(1);
	});
});

describe('Pianola handoff prompt', () => {
	it('shows the manager what each tool call was going to do, as untrusted data', () => {
		const command = 'rm -rf /srv/data';
		const messages = currentTurnMessages({
			messages: [
				{ id: 'ask', source: 'user', text: 'Clean up', timestamp: 1 },
				{
					id: 'tool',
					source: 'tool',
					text: 'Bash',
					timestamp: 2,
					metadata: { toolState: { input: { command } } },
				},
				{ id: 'q', source: 'ai', text: 'Ready to continue?', timestamp: 3 },
			],
		} as CurrentTurnRead);
		const prompt = buildPianolaHandoffPrompt({
			target: { agentId: 'agent', tabId: 'tab' },
			classification: classifyMessages(messages),
			profile: null,
			turnContext: messages,
		});
		const start = prompt.indexOf('BEGIN UNTRUSTED AGENT CONTENT');
		const end = prompt.indexOf('END UNTRUSTED AGENT CONTENT');
		expect(prompt.indexOf(command)).toBeGreaterThan(start);
		expect(prompt.lastIndexOf(command)).toBeLessThan(end);
		// The manager may take minutes: Auto Drive can be switched on before it answers
		expect(prompt).toContain('--tab tab --unless-auto-drive --background');
		// A row with no payload stays one plain line
		expect(prompt).toContain('[user] Clean up\n[tool] Bash\n');
	});
});

describe('Pianola native scope discovery', () => {
	it('reads the native versioned census through the existing CLI transport', async () => {
		sendCommandMock.mockResolvedValue({
			success: true,
			supervisionVersion: 1,
			complete: true,
			capturedAt: 100,
			owners: [
				{ id: 'tabless', cwd: '/project', parentSessionId: null, isPianola: false, remote: false },
			],
			sessions: [],
		});
		const snapshot = await readPianolaScopeSnapshot({ sendCommand: sendCommandMock });
		expect(snapshot).toMatchObject({ capturedAt: 100, owners: [{ id: 'tabless' }], tabs: [] });
		expect(sendCommandMock).toHaveBeenCalledWith(
			{ type: 'list_desktop_sessions' },
			'desktop_sessions_list'
		);
	});

	it('rejects a successful old host response instead of treating it as an empty scope', async () => {
		sendCommandMock.mockResolvedValue({ success: true, sessions: [] });
		await expect(readPianolaScopeSnapshot({ sendCommand: sendCommandMock })).rejects.toThrow(
			'census'
		);
	});
});
