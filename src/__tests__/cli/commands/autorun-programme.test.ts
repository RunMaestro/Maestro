/**
 * Tests for `maestro-cli autorun programme`.
 *
 * Pinned here: the run is found in History with the app closed (newest run by
 * default, or a unique id prefix), the JSON is the same programme the modal
 * draws, and `--output` writes the PNG the desktop drew, without a dialog.
 * The review queue: `--queue` reads it from the app, `--dismiss` takes out the
 * run named (or the one under review) and `--dismiss-all` empties it (or,
 * with `--agent`, clears that agent's runs).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { useCliProcessSpies } from '../helpers/cliCommandHarness';

const store = vi.hoisted(() => ({ historyDir: '' }));

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
}));

vi.mock('../../../cli/services/storage', () => ({
	readLiveSessions: vi.fn(() => [
		{ id: 'agent-1', name: 'Alpha' },
		{ id: 'agent-2', name: 'Beta' },
	]),
	resolveAgentId: vi.fn((id: string) => (id === 'beta' ? 'agent-2' : 'agent-1')),
	getTimelinePaths: vi.fn(() => ({
		userDataDir: path.dirname(store.historyDir),
		historyDir: store.historyDir,
	})),
}));

import { autoRunProgramme } from '../../../cli/commands/autorun-programme';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { historyFilePath } from '../../../shared/maestro-lib/store/read-history';
import type { AutoRunProgrammeRecord } from '../../../shared/autoRunProgramme';

const PNG_BYTES = Buffer.from('fake-png-bytes');

function record(title: string, undone: string[] = []): AutoRunProgrammeRecord {
	return {
		kind: 'spec-driven',
		title,
		agentType: 'claude-code',
		acts: [
			{ name: 'Plan', elapsedMs: 60_000, tasksCompleted: 2, tasksTotal: 2 },
			{
				name: 'Ship',
				elapsedMs: 60_000,
				tasksCompleted: 1,
				tasksTotal: 1 + undone.length,
				...(undone.length ? { undoneTasks: undone } : {}),
			},
		],
	};
}

function writeHistory(agentId: string, entries: unknown[]): void {
	fs.writeFileSync(
		historyFilePath(store.historyDir, agentId),
		entries.map((e) => `${JSON.stringify(e)}\n`).join('')
	);
}

function entry(
	id: string,
	timestamp: number,
	sessionId: string,
	programme?: AutoRunProgrammeRecord
) {
	return {
		id,
		type: 'AUTO',
		timestamp,
		summary: 'Auto Run completed',
		projectPath: '/repo',
		sessionId,
		...(programme ? { autoRunProgramme: programme } : {}),
	};
}

let sent: Array<Record<string, unknown>>;

describe('maestro-cli autorun programme', () => {
	const spies = useCliProcessSpies({ exitBehavior: 'process.exit' }, () => {
		sent = [];
		vi.mocked(withMaestroClient).mockImplementation(async (action) =>
			action({
				sendCommand: vi.fn().mockImplementation((msg: Record<string, unknown>) => {
					sent.push(msg);
					return {
						success: true,
						dataUrl: `data:image/png;base64,${PNG_BYTES.toString('base64')}`,
					};
				}),
			} as never)
		);
	});

	beforeEach(() => {
		store.historyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-cli-programme-'));
		writeHistory('agent-1', [
			entry('run-old', 10, 'agent-1', record('Older run')),
			entry('turn-1', 50, 'agent-1'),
		]);
		writeHistory('agent-2', [
			{
				...entry('task-2', 15, 'agent-2'),
				summary: 'Drafted the release plan and checked off its task.',
				success: true,
				completedTaskCount: 1,
			},
			entry('run-new', 20, 'agent-2', record('Newest run', ['Publish the changelog'])),
		]);
	});

	afterEach(() => {
		fs.rmSync(store.historyDir, { recursive: true, force: true });
	});

	it('prints the newest run across agents as JSON, with no app needed', async () => {
		await autoRunProgramme(undefined, { json: true });
		const out = spies.getJsonOutput();
		expect(out.success).toBe(true);
		expect(out.agentId).toBe('agent-2');
		expect(out.agentName).toBe('Beta');
		expect(out.programme.title).toBe('Newest run');
		expect(out.programme.subtitle).toBe('An Auto Run in two acts');
		expect(out.programme.undoneLine).toBe(
			'One task in Act II was left undone: “Publish the changelog”'
		);
		// The run kept no summaries, so its notes come from its own turn in History.
		expect(out.programme.notes).toEqual([
			{ text: 'Drafted the release plan. Two further tasks besides.' },
		]);
		expect(out.programme.remainingDocuments).toEqual(['Ship']);
		expect(withMaestroClient).not.toHaveBeenCalled();
	});

	it('limits the search to --agent, and finds a run by a unique id prefix', async () => {
		await autoRunProgramme(undefined, { agent: 'alpha', json: true });
		expect(spies.getJsonOutput().programme.entryId).toBe('run-old');

		await autoRunProgramme('run-n', { json: true });
		expect(spies.getJsonOutput(1).programme.entryId).toBe('run-new');
	});

	it('fails on an id that names no programme, or several', async () => {
		await expect(autoRunProgramme('turn-1', { json: true })).rejects.toThrow('process.exit');
		expect(spies.getJsonOutput().error).toContain(
			'No Auto Run with a programme starts with turn-1'
		);

		await expect(autoRunProgramme('run-', { json: true })).rejects.toThrow('process.exit');
		expect(spies.getJsonOutput(1).error).toContain('matches 2 runs');
	});

	it('prints the sheet line by line for a reader', async () => {
		await autoRunProgramme('run-new', {});
		const text = spies.getLogOutput();
		// The banner first: how the run ended, and the agent that ran it.
		expect(text.split('\n')[0]).toBe('AUTO RUN STOPPED - 1 TASK LEFT on Beta');
		expect(text).toContain('Newest run');
		expect(text).toMatch(/I\s+Plan\s+.*2 of 2/);
		expect(text).toMatch(/II\s+Ship\s+.*1 of 2/);
		expect(text).toContain('Programme notes');
		expect(text).toContain('Drafted the release plan.');
		// The Conductor is the agent, its provider beside it.
		expect(text).toContain('Conductor: Beta (Claude Code)');
		expect(text).toContain('Run: run-new');
	});

	it('writes the PNG the desktop drew for --output, asking for that one run', async () => {
		const target = path.join(store.historyDir, 'out', 'programme.png');
		await autoRunProgramme('run-new', { output: target, json: true });
		expect(sent).toEqual([
			{
				type: 'auto_run_programme_command',
				action: 'render',
				sessionId: 'agent-2',
				entryId: 'run-new',
			},
		]);
		expect(fs.readFileSync(target)).toEqual(PNG_BYTES);
		expect(spies.getJsonOutput().output).toBe(target);
	});

	describe('the review queue', () => {
		const queued = [
			{
				entryId: 'run-old',
				sessionId: 'agent-1',
				agentName: 'Alpha in the app',
				finishedAt: 10,
				title: 'Older run',
				current: false,
				waiting: true,
			},
			{ entryId: 'run-new', sessionId: 'agent-2', finishedAt: 20, current: true },
		];

		beforeEach(() => {
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({
					sendCommand: vi.fn().mockImplementation((msg: Record<string, unknown>) => {
						sent.push(msg);
						const reviews =
							msg.action === 'dismiss-all'
								? []
								: msg.action === 'dismiss'
									? queued.filter((review) => review.entryId !== msg.entryId)
									: queued;
						return {
							success: true,
							queue: {
								open: true,
								counter: reviews.length ? `Auto Run 1 of ${reviews.length}` : null,
								reviews,
							},
						};
					}),
				} as never)
			);
		});

		it('reads the queue from the app', async () => {
			await autoRunProgramme(undefined, { queue: true, json: true });
			expect(sent).toEqual([{ type: 'auto_run_programme_command', action: 'queue' }]);
			const out = spies.getJsonOutput();
			expect(out.action).toBe('queue');
			expect(out.queue.reviews.map((review: { entryId: string }) => review.entryId)).toEqual([
				'run-old',
				'run-new',
			]);
		});

		it('prints one line per run for a reader, the one under review marked', async () => {
			await autoRunProgramme(undefined, { queue: true });
			const text = spies.getLogOutput();
			expect(text).toContain('Auto Run 1 of 2 (on screen)');
			// The app's name for the agent wins; a run whose agent waits is marked.
			expect(text).toMatch(/^ {2}run-old .*Older run.*Alpha in the app {2}\(waiting\)$/m);
			expect(text).toMatch(/^> run-new .*\(programme not built yet\).*Beta$/m);
		});

		it('dismisses the run named, found in History, to the window that owns its agent', async () => {
			await autoRunProgramme('run-o', { dismiss: true, json: true });
			expect(sent).toEqual([
				{
					type: 'auto_run_programme_command',
					action: 'dismiss',
					entryId: 'run-old',
					sessionId: 'agent-1',
				},
			]);
			expect(spies.getJsonOutput().queue.reviews).toHaveLength(1);
		});

		it('dismisses the run under review when none is named', async () => {
			await autoRunProgramme(undefined, { dismiss: true, json: true });
			expect(sent.map((msg) => msg.action)).toEqual(['queue', 'dismiss']);
			expect(sent[1]).toMatchObject({ entryId: 'run-new', sessionId: 'agent-2' });
		});

		it('steps the review with --step, and refuses any other direction', async () => {
			await autoRunProgramme(undefined, { step: 'next', json: true });
			expect(sent).toEqual([
				{ type: 'auto_run_programme_command', action: 'step', direction: 'next' },
			]);
			await expect(autoRunProgramme(undefined, { step: 'last', json: true })).rejects.toThrow(
				'process.exit'
			);
			expect(spies.getJsonOutput(1).error).toBe('--step takes next or prev');
			expect(sent).toHaveLength(1);
		});

		it('empties the queue with --dismiss-all', async () => {
			await autoRunProgramme(undefined, { dismissAll: true });
			expect(sent).toEqual([{ type: 'auto_run_programme_command', action: 'dismiss-all' }]);
			expect(spies.getLogOutput()).toContain('The review queue is empty.');
		});

		it("clears only one agent's runs with --dismiss-all --agent, as the modal's Dismiss all does", async () => {
			await autoRunProgramme(undefined, { dismissAll: true, agent: 'beta', json: true });
			expect(sent).toEqual([
				{ type: 'auto_run_programme_command', action: 'dismiss-all', sessionId: 'agent-2' },
			]);
		});

		it('refuses two queue actions at once, or one with --output', async () => {
			await expect(
				autoRunProgramme(undefined, { queue: true, dismissAll: true, json: true })
			).rejects.toThrow('process.exit');
			await expect(
				autoRunProgramme(undefined, { queue: true, output: '/tmp/x.png', json: true })
			).rejects.toThrow('process.exit');
			expect(sent).toEqual([]);
		});
	});
});
