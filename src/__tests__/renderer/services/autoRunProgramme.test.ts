/**
 * Tests for renderer/services/autoRunProgramme.ts: every way into the
 * programme, and the two actions on it.
 *
 * Pinned: it opens only with a run behind it (never an empty modal), the "last
 * programme" falls back from the active agent to any agent, Finish the last
 * task launches through the registered `startBatchRun` with the documents left
 * and the agent's own prompt (never for a hosted agent or one already running),
 * and the CLI's render request draws the run it names.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetStore } from '../../helpers/resetStores';
import { createMockSession } from '../../helpers/mockSession';
import type { AutoRunProgrammeRecord } from '../../../shared/autoRunProgramme';
import type { HistoryEntry } from '../../../shared/types';

const renderAutoRunProgrammeImage = vi.fn(
	async (..._args: unknown[]) => 'data:image/png;base64,AAAA'
);
vi.mock('../../../renderer/components/AutoRunProgramme/programmeImage', () => ({
	renderAutoRunProgrammeImage: (...args: unknown[]) => renderAutoRunProgrammeImage(...args),
}));

const saveImageDataUrlToDisk = vi.fn(async (..._args: unknown[]) => ({
	saved: true,
	path: '/tmp/p.png',
}));
vi.mock('../../../renderer/utils/imageExport', () => ({
	saveImageDataUrlToDisk: (...args: unknown[]) => saveImageDataUrlToDisk(...args),
}));

vi.mock('../../../renderer/hooks/batch/batchUtils', () => ({
	DEFAULT_BATCH_PROMPT: 'DEFAULT PROMPT',
}));

import {
	finishProgrammeBlocker,
	finishProgrammeTasks,
	loadAutoRunProgramme,
	openAutoRunProgramme,
	openAutoRunProgrammeForEntry,
	openLastAutoRunProgramme,
	runRemoteAutoRunProgrammeCommand,
	saveAutoRunProgrammeImage,
} from '../../../renderer/services/autoRunProgramme';
import { registerAutoRunLauncher } from '../../../renderer/services/batchResumer';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useBatchStore } from '../../../renderer/stores/batchStore';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';

const record: AutoRunProgrammeRecord = {
	kind: 'spec-driven',
	title: 'Ship it',
	agentType: 'claude-code',
	folderPath: '/repo/docs',
	acts: [
		{ name: 'Plan', elapsedMs: 1000, tasksCompleted: 2, tasksTotal: 2 },
		{
			name: 'Release',
			elapsedMs: 1000,
			tasksCompleted: 1,
			tasksTotal: 2,
			undoneTasks: ['Publish the changelog'],
		},
	],
};

function entry(
	id: string,
	sessionId: string,
	timestamp: number,
	withProgramme = true
): HistoryEntry {
	return {
		id,
		type: 'AUTO',
		timestamp,
		summary: 'Auto Run completed',
		projectPath: '/repo',
		sessionId,
		...(withProgramme ? { autoRunProgramme: record } : {}),
	};
}

let entriesBySession: Record<string, HistoryEntry[]>;
const launch = vi.fn(async () => {});

function openedProgramme() {
	return useModalStore.getState().getData('autoRunProgramme')?.programme;
}

beforeEach(() => {
	vi.clearAllMocks();
	resetStore(useModalStore);
	resetStore(useBatchStore);
	resetStore(useNotificationStore);
	entriesBySession = {
		'agent-1': [entry('turn', 'agent-1', 50, false)],
		'agent-2': [entry('run-2', 'agent-2', 20)],
	};
	vi.mocked(window.maestro.history.getAll).mockImplementation(
		async (_projectPath?: string, sessionId?: string) =>
			sessionId ? (entriesBySession[sessionId] ?? []) : Object.values(entriesBySession).flat()
	);
	useSessionStore.setState({
		sessions: [
			createMockSession({
				id: 'agent-1',
				batchRunnerPrompt: '  My prompt  ',
				autoRunFolderPath: '/repo/docs',
			}),
			createMockSession({ id: 'agent-2', autoRunFolderPath: '/repo/docs' }),
		],
		activeSessionId: 'agent-1',
	});
	registerAutoRunLauncher(launch);
});

describe('opening the programme', () => {
	it('opens the run named by the notice, built from its History entry', async () => {
		await expect(openAutoRunProgramme({ sessionId: 'agent-2', entryId: 'run-2' })).resolves.toBe(
			true
		);
		expect(openedProgramme()?.entryId).toBe('run-2');
		expect(openedProgramme()?.title).toBe('Ship it');
	});

	it('opens nothing for a run with no programme, and says so', async () => {
		await expect(openAutoRunProgramme({ sessionId: 'agent-1', entryId: 'turn' })).resolves.toBe(
			false
		);
		expect(useModalStore.getState().isOpen('autoRunProgramme')).toBe(false);
	});

	it('falls back from the active agent to the newest run of any agent', async () => {
		await expect(openLastAutoRunProgramme()).resolves.toBe(true);
		expect(openedProgramme()?.entryId).toBe('run-2');
	});

	it("writes an older run's notes from the agent's own task turns in History", async () => {
		const turn: HistoryEntry = {
			...entry('task', 'agent-2', 19, false),
			summary: 'Wrote the release plan and checked off its task.',
			success: true,
			completedTaskCount: 1,
		};
		entriesBySession['agent-2'].push(turn);
		await openAutoRunProgramme({ sessionId: 'agent-2', entryId: 'run-2' });
		expect(openedProgramme()?.notes).toEqual([
			{ text: 'Wrote the release plan. Two further tasks besides.' },
		]);
	});

	it("opens a History row's programme with its notes, and still opens when History cannot be read", async () => {
		entriesBySession['agent-2'].push({
			...entry('task', 'agent-2', 19, false),
			summary: 'Wrote the release plan.',
			completedTaskCount: 1,
		});
		const row = entriesBySession['agent-2'][0];
		await expect(openAutoRunProgrammeForEntry(row)).resolves.toBe(true);
		expect(openedProgramme()?.notes[0]?.text).toMatch(/^Wrote the release plan\./);

		resetStore(useModalStore);
		vi.mocked(window.maestro.history.getAll).mockRejectedValueOnce(new Error('mirror only'));
		await expect(openAutoRunProgrammeForEntry(row)).resolves.toBe(true);
		expect(openedProgramme()?.notes).toEqual([]);

		await expect(openAutoRunProgrammeForEntry(entry('plain', 'agent-2', 1, false))).resolves.toBe(
			false
		);
	});

	it("prefers the active agent's own newest run", async () => {
		entriesBySession['agent-1'].push(entry('run-1', 'agent-1', 5));
		entriesBySession['agent-2'].push(entry('run-3', 'agent-2', 99));
		await openLastAutoRunProgramme();
		expect(openedProgramme()?.entryId).toBe('run-1');
	});
});

describe('Finish the last task', () => {
	it('launches the documents left, with the saved prompt, through startBatchRun', async () => {
		entriesBySession['agent-1'].push(entry('run-1', 'agent-1', 5));
		const programme = (await loadAutoRunProgramme({ sessionId: 'agent-1', entryId: 'run-1' }))!;
		expect(finishProgrammeBlocker(programme)).toBeNull();

		await expect(finishProgrammeTasks(programme)).resolves.toBe(true);
		expect(launch).toHaveBeenCalledTimes(1);
		const [sessionId, config, folderPath] = launch.mock.calls[0] as unknown as [
			string,
			{ documents: Array<{ filename: string }>; prompt: string; loopEnabled: boolean },
			string,
		];
		expect(sessionId).toBe('agent-1');
		expect(folderPath).toBe('/repo/docs');
		expect(config.documents.map((d) => d.filename)).toEqual(['Release']);
		expect(config.prompt).toBe('My prompt');
		expect(config.loopEnabled).toBe(false);
	});

	it('uses the default prompt when the agent has none saved', async () => {
		const programme = (await loadAutoRunProgramme({ sessionId: 'agent-2', entryId: 'run-2' }))!;
		await finishProgrammeTasks(programme);
		expect((launch.mock.calls[0] as unknown as [string, { prompt: string }])[1].prompt).toBe(
			'DEFAULT PROMPT'
		);
	});

	it('refuses while the agent is already running an Auto Run', async () => {
		const programme = (await loadAutoRunProgramme({ sessionId: 'agent-2', entryId: 'run-2' }))!;
		useBatchStore.setState({
			batchRunStates: { 'agent-2': { isRunning: true } as never },
		});
		expect(finishProgrammeBlocker(programme)).toBe('This agent is already running an Auto Run.');
		await expect(finishProgrammeTasks(programme)).resolves.toBe(false);
		expect(launch).not.toHaveBeenCalled();
	});

	it('refuses a run recorded in a different folder than the agent has now', async () => {
		useSessionStore.setState({
			sessions: [createMockSession({ id: 'agent-2', autoRunFolderPath: '/elsewhere' })],
		});
		const programme = (await loadAutoRunProgramme({ sessionId: 'agent-2', entryId: 'run-2' }))!;
		expect(finishProgrammeBlocker(programme)).toContain('different Auto Run folder');
		await expect(finishProgrammeTasks(programme)).resolves.toBe(false);
		expect(launch).not.toHaveBeenCalled();
	});

	it('refuses document names that leave the Auto Run folder', async () => {
		const programme = (await loadAutoRunProgramme({ sessionId: 'agent-2', entryId: 'run-2' }))!;
		for (const name of ['../../etc/passwd', '/etc/passwd']) {
			const hostile = { ...programme, remainingDocuments: [name] };
			expect(finishProgrammeBlocker(hostile)).toContain('outside the Auto Run folder');
			await expect(finishProgrammeTasks(hostile)).resolves.toBe(false);
		}
		expect(launch).not.toHaveBeenCalled();
	});

	it('never launches a hosted agent on this machine', async () => {
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 'agent-2',
					liftedTo: { peer: 'host', agentId: 'remote-2', at: 1 },
				} as never),
			],
		});
		const programme = (await loadAutoRunProgramme({ sessionId: 'agent-2', entryId: 'run-2' }))!;
		expect(finishProgrammeBlocker(programme)).toContain('runs on its host');
		await finishProgrammeTasks(programme);
		expect(launch).not.toHaveBeenCalled();
	});
});

describe('the image', () => {
	it('saves through the shared save path under a name from the title', async () => {
		const programme = (await loadAutoRunProgramme({ sessionId: 'agent-2', entryId: 'run-2' }))!;
		await saveAutoRunProgrammeImage(programme);
		expect(saveImageDataUrlToDisk).toHaveBeenCalledWith(
			'data:image/png;base64,AAAA',
			'maestro-programme-ship-it.png'
		);
	});

	it('draws the run the CLI names, and says when there is none', async () => {
		await expect(
			runRemoteAutoRunProgrammeCommand({ action: 'render', sessionId: 'agent-2', entryId: 'run-2' })
		).resolves.toEqual({ success: true, dataUrl: 'data:image/png;base64,AAAA' });
		const missing = await runRemoteAutoRunProgrammeCommand({
			action: 'render',
			sessionId: 'agent-1',
			entryId: 'turn',
		});
		expect(missing.success).toBe(false);
		expect(missing.error).toContain('turn');
	});
});
