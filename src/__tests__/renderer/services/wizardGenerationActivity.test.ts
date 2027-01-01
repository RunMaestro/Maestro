/**
 * @file wizardGenerationActivity.test.ts
 * @description Both wizard document generators give up after 20 minutes of
 * inactivity. A stream-json agent sends no output until it ends, so its thinking,
 * tool calls and usage reports have to count as activity.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (sessionId: string, payload?: unknown) => void;

const MINUTE = 60_000;
const listeners: Record<string, Set<Listener>> = {};

/** A bridge listener that really registers and really unregisters. */
function bridgeListener(name: string) {
	listeners[name] = new Set();
	return vi.fn((listener: Listener) => {
		listeners[name].add(listener);
		return () => listeners[name].delete(listener);
	});
}

function emit(name: string, sessionId: string, payload?: unknown): void {
	for (const listener of [...listeners[name]]) listener(sessionId, payload);
}

const maestro = {
	agents: {
		get: vi.fn().mockResolvedValue({
			id: 'claude-code',
			available: true,
			command: 'claude',
			args: [],
		}),
	},
	process: {
		spawn: vi.fn().mockResolvedValue({ pid: 1, success: true }),
		kill: vi.fn().mockResolvedValue(true),
		onData: bridgeListener('data'),
		onExit: bridgeListener('exit'),
		onStderr: bridgeListener('stderr'),
		onThinkingChunk: bridgeListener('thinking'),
		onToolExecution: bridgeListener('tool'),
		onUsage: bridgeListener('usage'),
	},
	autorun: {
		watchFolder: vi.fn().mockResolvedValue({ success: true }),
		unwatchFolder: vi.fn().mockResolvedValue({ success: true }),
		onFileChanged: vi.fn(() => vi.fn()),
		listDocs: vi.fn().mockResolvedValue({ success: true, files: [] }),
		readDoc: vi.fn().mockResolvedValue({ success: false }),
		writeDoc: vi.fn().mockResolvedValue({ success: true }),
	},
	fs: { readFile: vi.fn().mockResolvedValue('') },
};

vi.stubGlobal('window', { maestro });

import { phaseGenerator } from '../../../renderer/components/Wizard/services/phaseGenerator';
import { generateInlineDocuments } from '../../../renderer/services/inlineWizardDocumentGeneration';

const project = {
	agentType: 'claude-code' as const,
	directoryPath: '/project',
	projectName: 'Project',
	conversationHistory: [],
};

const generators = [
	{ name: 'onboarding wizard', run: () => phaseGenerator.generateDocuments(project) },
	{
		name: 'inline wizard',
		run: () =>
			generateInlineDocuments({
				...project,
				mode: 'new',
				autoRunFolderPath: '/project/.maestro/playbooks',
			}),
	},
];

describe.each(generators)('$name generation timeout', ({ run }) => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		for (const set of Object.values(listeners)) set.clear();
	});

	afterEach(() => {
		phaseGenerator.abort();
		vi.useRealTimers();
	});

	async function start(): Promise<{ pending: Promise<unknown>; sessionId: string }> {
		const pending = Promise.resolve(run()).catch((error: Error) => error);
		await vi.advanceTimersByTimeAsync(0);
		expect(maestro.process.spawn).toHaveBeenCalledTimes(1);
		return { pending, sessionId: maestro.process.spawn.mock.calls[0][0].sessionId };
	}

	it.each(['thinking', 'tool', 'usage'])('counts %s events as activity', async (signal) => {
		const { pending, sessionId } = await start();
		for (let i = 0; i < 4; i++) {
			await vi.advanceTimersByTimeAsync(15 * MINUTE);
			emit(signal, sessionId);
		}
		expect(maestro.process.kill).not.toHaveBeenCalled();

		emit('exit', sessionId, 0);
		await vi.advanceTimersByTimeAsync(MINUTE);
		await pending;
		for (const name of ['thinking', 'tool', 'usage']) expect(listeners[name].size).toBe(0);
	});

	it('still stops an agent that has gone silent, whatever other agents do', async () => {
		const { pending, sessionId } = await start();
		await vi.advanceTimersByTimeAsync(15 * MINUTE);
		emit('thinking', 'another-agent');
		await vi.advanceTimersByTimeAsync(5 * MINUTE);
		expect(maestro.process.kill).toHaveBeenCalledWith(sessionId);
		await pending;
	});
});
