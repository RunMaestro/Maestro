/**
 * Unit tests for PR-4 Cue CLI parity verbs:
 * - `cue settings get|set`
 * - `cue engine enable|disable`
 * - `cue run list|stop|stop-all`
 * - `cue backup create|list|inspect|diff|restore|delete`
 * - `cue pipeline rename`
 * - `cue config show|validate`
 * - WebSocket `handleCueParityMessage` dispatcher
 */

import { describe, it, expect, vi, afterEach, type MockInstance } from 'vitest';
import { useCliProcessSpies } from '../helpers/cliCommandHarness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { ExitCode } from '../../../cli/exit-codes';
import { writeSessionsStoreFile } from '../../../main/stores/sessions-store-file';
import { cueSettingsGet, cueSettingsSet } from '../../../cli/commands/cue-settings';
import { cueEngineDisable, cueEngineEnable } from '../../../cli/commands/cue-engine';
import { cueRunList, cueRunShow, cueRunStop, cueRunStopAll } from '../../../cli/commands/cue-run';
import {
	cueBackupCreate,
	cueBackupDelete,
	cueBackupDiff,
	cueBackupInspect,
	cueBackupList,
	cueBackupRestore,
} from '../../../cli/commands/cue-backup';
import { cuePipelineRename } from '../../../cli/commands/cue-pipeline';
import { cueConfigShow, cueConfigValidate } from '../../../cli/commands/cue-config';
import * as maestroClientMod from '../../../cli/services/maestro-client';
import { handleCueParityMessage } from '../../../main/web-server/handlers/messageHandlers/cue';
import type {
	MessageHandlerContext,
	WebClient,
	WebClientMessage,
} from '../../../main/web-server/handlers/messageHandlers/types';

let tmpDir: string;
let dataDir: string;
let projectA: string;
let projectB: string;
let savedUserData: string | undefined;
let stdoutWriteSpy: MockInstance;

function stdoutText(): string {
	const logOut = spies.consoleSpy.mock.calls.map((c) => String(c[0])).join('\n');
	const writeOut = stdoutWriteSpy.mock.calls.map((c) => String(c[0])).join('');
	return [logOut, writeOut].filter(Boolean).join('\n');
}

function stdoutJson<T = Record<string, unknown>>(): T {
	return JSON.parse(stdoutText()) as T;
}

function stderrText(): string {
	return spies.consoleErrorSpy.mock.calls.map((c) => String(c[0])).join('\n');
}

async function expectExitCode(fn: () => Promise<void>, expected: ExitCode): Promise<void> {
	await expect(fn()).rejects.toThrow('__exit__');
	expect(spies.processExitSpy).toHaveBeenCalledWith(expected);
}

function clearOutput(): void {
	spies.consoleSpy.mockClear();
	spies.consoleErrorSpy.mockClear();
	stdoutWriteSpy.mockClear();
	spies.processExitSpy.mockClear();
}

async function seedTwoProjectSessions(): Promise<void> {
	await writeSessionsStoreFile(dataDir, {
		sessions: [
			{
				id: 'agent-a',
				name: 'Alpha',
				toolType: 'claude-code',
				cwd: projectA,
				projectRoot: projectA,
				inputMode: 'ai',
			} as never,
			{
				id: 'agent-b',
				name: 'Beta',
				toolType: 'claude-code',
				cwd: projectB,
				projectRoot: projectB,
				inputMode: 'ai',
			} as never,
		],
	});
}

function writeProjectCueYaml(projectRoot: string, content: string): string {
	const dir = path.join(projectRoot, '.maestro');
	fs.mkdirSync(dir, { recursive: true });
	const filePath = path.join(dir, 'cue.yaml');
	fs.writeFileSync(filePath, content, 'utf-8');
	return filePath;
}

const spies = useCliProcessSpies({ exitBehavior: '__exit__' }, () => {
	tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cli-cue-parity-')));
	dataDir = path.join(tmpDir, 'data');
	projectA = path.join(tmpDir, 'project-a');
	projectB = path.join(tmpDir, 'project-b');
	fs.mkdirSync(dataDir, { recursive: true });
	fs.mkdirSync(projectA, { recursive: true });
	fs.mkdirSync(projectB, { recursive: true });
	savedUserData = process.env.MAESTRO_USER_DATA;
	process.env.MAESTRO_USER_DATA = dataDir;
	stdoutWriteSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});

afterEach(() => {
	vi.restoreAllMocks();
	if (savedUserData === undefined) {
		delete process.env.MAESTRO_USER_DATA;
	} else {
		process.env.MAESTRO_USER_DATA = savedUserData;
	}
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('maestro-cli cue settings get|set', () => {
	it('reads default and YAML-configured settings in human and --json formats and persists writes', async () => {
		await seedTwoProjectSessions();
		writeProjectCueYaml(
			projectA,
			`settings:\n  timeout_minutes: 45\n  max_concurrent: 2\n  queue_size: 256\nsubscriptions:\n  - name: sub-a\n    event: app.startup\n    prompt: hello\n`
		);

		await cueSettingsGet({ dataDir, json: true });
		const got = stdoutJson<{ ok: boolean; settings: Record<string, unknown> }>();
		expect(got.ok).toBe(true);
		expect(got.settings.timeout_minutes).toBe(45);
		expect(got.settings.max_concurrent).toBe(2);

		clearOutput();
		await cueSettingsGet({ dataDir });
		expect(stdoutText()).toContain('timeout_minutes');
		expect(stdoutText()).toContain('45');

		clearOutput();
		await cueSettingsSet({
			dataDir,
			maxConcurrent: '3',
			maxGlobalConcurrent: '6',
			maxChainRuns: '20',
			json: true,
		});
		const setRes = stdoutJson<{
			ok: boolean;
			settings: Record<string, unknown>;
			writtenRoots: string[];
		}>();
		expect(setRes.ok).toBe(true);
		expect(setRes.settings.max_concurrent).toBe(3);
		expect(setRes.settings.max_global_concurrent).toBe(6);
		expect(setRes.settings.max_chain_runs).toBe(20);
		expect(setRes.writtenRoots).toEqual([projectA]);

		// Verify persistence on disk
		const onDisk = yaml.load(
			fs.readFileSync(path.join(projectA, '.maestro', 'cue.yaml'), 'utf-8')
		) as { settings: Record<string, unknown> };
		expect(onDisk.settings.max_concurrent).toBe(3);
		expect(onDisk.settings.max_chain_runs).toBe(20);

		// Human-readable write output
		clearOutput();
		await cueSettingsSet({ dataDir, timeoutMinutes: '60' });
		expect(stdoutText()).toContain('Updated Cue settings across 1 config root');
		expect(stdoutText()).toContain('60');
	});

	it('blocks settings exceeding Tier 1 bounds with ExitCode.PolicyBlocked (6) unless overridden', async () => {
		await seedTwoProjectSessions();
		writeProjectCueYaml(
			projectA,
			`settings:\n  max_concurrent: 2\nsubscriptions:\n  - name: sub-a\n    event: app.startup\n    prompt: hi\n`
		);

		// Default balanced preset has max_concurrent=2; 20 exceeds maxAllowed=16 -> blocked
		await expectExitCode(
			() => cueSettingsSet({ dataDir, maxConcurrent: '9', json: true }),
			ExitCode.PolicyBlocked
		);
		const blocked = stdoutJson<{ ok: boolean; policyId: string }>();
		expect(blocked.ok).toBe(false);
		expect(blocked.policyId).toBe('cue.guard.max-concurrent');

		// Explicit inline --override succeeds
		clearOutput();
		await cueSettingsSet({
			dataDir,
			maxConcurrent: '8',
			override: ['cue.guard.max-concurrent=8'],
			scope: 'once',
			json: true,
		});
		const allowed = stdoutJson<{ ok: boolean; settings: Record<string, unknown> }>();
		expect(allowed.ok).toBe(true);
		expect(allowed.settings.max_concurrent).toBe(8);
	});

	it('saves --save-battery for this computer and leaves cue.yaml alone', async () => {
		await seedTwoProjectSessions();
		const content = `# a comment to keep\nsettings:\n  max_concurrent: 2\nsubscriptions:\n  - name: sub-a\n    event: app.startup\n    prompt: hi\n`;
		const file = writeProjectCueYaml(projectA, content);

		await cueSettingsGet({ dataDir, json: true });
		expect(stdoutJson<{ saveBattery: boolean }>().saveBattery).toBe(false);

		clearOutput();
		await cueSettingsSet({ dataDir, saveBattery: 'true', json: true });
		expect(stdoutJson()).toEqual({ ok: true, saveBattery: true });
		expect(fs.readFileSync(file, 'utf-8')).toBe(content);

		clearOutput();
		await cueSettingsGet({ dataDir, json: true });
		expect(stdoutJson<{ saveBattery: boolean }>().saveBattery).toBe(true);

		// Two stores: a blocked cue.yaml write must not leave the switch moved.
		clearOutput();
		await expectExitCode(
			() => cueSettingsSet({ dataDir, saveBattery: 'false', maxConcurrent: '3', json: true }),
			ExitCode.InvalidUsage
		);
	});

	it('saves --injection-second-opinion for this computer, off until it is set', async () => {
		await seedTwoProjectSessions();
		type Output = { saveBattery: boolean; injectionSecondOpinion: boolean };

		await cueSettingsGet({ dataDir, json: true });
		expect(stdoutJson<Output>().injectionSecondOpinion).toBe(false);

		clearOutput();
		await cueSettingsSet({ dataDir, injectionSecondOpinion: 'true', json: true });
		expect(stdoutJson()).toEqual({ ok: true, injectionSecondOpinion: true });

		clearOutput();
		await cueSettingsGet({ dataDir, json: true });
		expect(stdoutJson<Output>()).toMatchObject({
			saveBattery: false,
			injectionSecondOpinion: true,
		});
	});

	it('exits with InvalidUsage when no setting flags are passed', async () => {
		await expectExitCode(() => cueSettingsSet({ dataDir, json: true }), ExitCode.InvalidUsage);
		expect(stdoutJson<{ code: string }>().code).toBe('INVALID_USAGE');
	});

	it('preserves sibling settings across concurrent offline cueSettingsSet invocations', async () => {
		await seedTwoProjectSessions();
		writeProjectCueYaml(
			projectA,
			`settings:\n  max_concurrent: 1\n  queue_size: 512\nsubscriptions: []\n`
		);

		await Promise.all([
			cueSettingsSet({ dataDir, maxConcurrent: '2', json: true }),
			cueSettingsSet({ dataDir, queueSize: '256', json: true }),
		]);

		const yamlText = fs.readFileSync(path.join(projectA, '.maestro', 'cue.yaml'), 'utf-8');
		expect(yamlText).toContain('max_concurrent: 2');
		expect(yamlText).toContain('queue_size: 256');
	});
});

describe('maestro-cli cue engine enable|disable', () => {
	it('toggles the desktop Cue engine via WS bridge in both human and --json formats', async () => {
		const sendCommand = vi
			.fn()
			.mockResolvedValueOnce({
				type: 'cue_engine_enable_result',
				ok: true,
				data: { enabled: true },
			})
			.mockResolvedValueOnce({
				type: 'cue_engine_enable_result',
				ok: true,
				data: { enabled: true },
			})
			.mockResolvedValueOnce({
				type: 'cue_engine_disable_result',
				ok: true,
				data: { enabled: false },
			})
			.mockResolvedValueOnce({
				type: 'cue_engine_disable_result',
				ok: true,
				data: { enabled: false },
			});
		vi.spyOn(maestroClientMod, 'withMaestroClient').mockImplementation(async (fn) =>
			fn({ sendCommand } as unknown as maestroClientMod.MaestroClient)
		);

		await cueEngineEnable({});
		expect(stdoutText()).toContain('Cue engine enabled.');

		clearOutput();
		await cueEngineEnable({ json: true });
		expect(stdoutJson()).toEqual({ ok: true, enabled: true });

		clearOutput();
		await cueEngineDisable({});
		expect(stdoutText()).toContain('Cue engine disabled.');

		clearOutput();
		await cueEngineDisable({ json: true });
		expect(stdoutJson()).toEqual({ ok: true, enabled: false });

		expect(sendCommand).toHaveBeenNthCalledWith(
			1,
			{ type: 'cue_engine_enable' },
			'cue_engine_enable_result',
			15_000
		);
		expect(sendCommand).toHaveBeenNthCalledWith(
			3,
			{ type: 'cue_engine_disable' },
			'cue_engine_disable_result',
			15_000
		);
	});
});

describe('maestro-cli cue run list|stop|stop-all', () => {
	it('lists active runs, stops a specific run, and stops all runs in human and --json modes', async () => {
		const activeRuns = [
			{
				runId: 'run-123',
				event: {
					id: 'ev-1',
					type: 'time.heartbeat',
					timestamp: '2026-12-04T01:00:00.000Z',
					triggerName: 'nightly-check',
					payload: {},
				},
				subscriptionName: 'nightly-check',
				sessionId: 'agent-a',
				sessionName: 'Alpha',
				status: 'running',
				stdout: '',
				stderr: '',
				exitCode: null,
				durationMs: 0,
				startedAt: '2026-12-04T01:00:00.000Z',
				endedAt: '',
			},
		];
		const sendCommand = vi
			.fn()
			.mockResolvedValueOnce({ type: 'cue_run_list_result', ok: true, data: activeRuns })
			.mockResolvedValueOnce({ type: 'cue_run_list_result', ok: true, data: activeRuns })
			.mockResolvedValueOnce({ type: 'cue_run_list_result', ok: true, data: [] })
			.mockResolvedValueOnce({
				type: 'cue_run_stop_result',
				ok: true,
				data: { runId: 'run-123', stopped: true },
			})
			.mockResolvedValueOnce({
				type: 'cue_run_stop_result',
				ok: true,
				data: { runId: 'run-missing', stopped: false },
			})
			.mockResolvedValueOnce({
				type: 'cue_run_stop_all_result',
				ok: true,
				data: { stoppedCount: 2 },
			})
			.mockResolvedValueOnce({
				type: 'cue_run_stop_all_result',
				ok: true,
				data: { stoppedCount: 0 },
			});
		vi.spyOn(maestroClientMod, 'withMaestroClient').mockImplementation(async (fn) =>
			fn({ sendCommand } as unknown as maestroClientMod.MaestroClient)
		);

		await cueRunList({ json: true });
		const listed = stdoutJson<{ ok: boolean; count: number; runs: Array<{ runId: string }> }>();
		expect(listed.ok).toBe(true);
		expect(listed.count).toBe(1);
		expect(listed.runs[0].runId).toBe('run-123');

		clearOutput();
		await cueRunList({});
		expect(stdoutText()).toContain('run-123');
		expect(stdoutText()).toContain('nightly-check');

		clearOutput();
		await cueRunList({});
		expect(stdoutText()).toContain('No active Cue runs.');

		clearOutput();
		await cueRunStop('run-123', { json: true });
		expect(stdoutJson()).toEqual({ ok: true, runId: 'run-123', stopped: true });

		clearOutput();
		await expectExitCode(() => cueRunStop('run-missing', { json: true }), ExitCode.GeneralError);
		expect(stdoutJson()).toEqual({ ok: false, runId: 'run-missing', stopped: false });

		clearOutput();
		await cueRunStopAll({});
		expect(stdoutText()).toContain('Stopped 2 active Cue runs.');

		clearOutput();
		await cueRunStopAll({ json: true });
		expect(stdoutJson()).toEqual({ ok: true, stoppedCount: 0 });
	});
});

describe('maestro-cli cue run show', () => {
	const run = {
		runId: 'run-123',
		sessionId: 'agent-a',
		sessionName: 'Alpha',
		subscriptionName: 'nightly-check',
		startedAt: new Date().toISOString(),
	};
	const story = {
		droppedChapters: 0,
		chapters: [
			{
				id: 1,
				text: 'Fetching the packets.',
				startedAt: Date.now(),
				stepCount: 3,
				failedCount: 1,
				steps: [
					{
						id: 'a',
						text: 'Ran',
						code: 'bin/fetch.sh',
						status: 'failed',
						startedAt: 1,
						endedAt: 2,
					},
					{ id: 'b', text: 'Retry the fetch', status: 'running', startedAt: 3 },
				],
			},
		],
	};
	const progress = {
		runId: 'run-123',
		headline: 'Fetching the packets.',
		step: story.chapters[0].steps[1],
		typical: { medianMs: 450_000, runs: 9 },
	};

	function answer(...data: unknown[]) {
		const sendCommand = vi.fn();
		for (const value of data) {
			sendCommand.mockResolvedValueOnce({ type: 'cue_run_show_result', ok: true, data: value });
		}
		vi.spyOn(maestroClientMod, 'withMaestroClient').mockImplementation(async (fn) =>
			fn({ sendCommand } as unknown as maestroClientMod.MaestroClient)
		);
	}

	it('prints each statement with its steps, and the usual run time', async () => {
		answer({ run, progress, story }, { run, progress, story });

		await cueRunShow('run-123', {});
		expect(stdoutText()).toContain('usually 7m 30s');
		expect(stdoutText()).toContain('Fetching the packets.');
		expect(stdoutText()).toContain('(1 earlier steps not kept)');
		expect(stdoutText()).toContain('✗ Ran: bin/fetch.sh');
		expect(stdoutText()).toContain('● Retry the fetch');

		clearOutput();
		await cueRunShow('run-123', { json: true });
		expect(stdoutJson()).toMatchObject({ ok: true, run: { runId: 'run-123' }, story });
	});

	it('prints an escape sequence the agent quoted as harmless text', async () => {
		const hostile = structuredClone(story);
		hostile.chapters[0].text = 'Reading \x1b]0;owned\x07the page';
		hostile.chapters[0].steps[0].code = 'cat x\x1b[2J';
		answer({ run: { ...run, sessionName: 'Al\x1b[31mpha' }, progress, story: hostile });

		await cueRunShow('run-123', {});
		expect(stdoutText()).not.toMatch(/[\x1b\x07]/);
		expect(stdoutText()).toContain('Reading the page');
	});

	it('fails when the run is not active', async () => {
		answer(null);
		await expectExitCode(() => cueRunShow('gone', { json: true }), ExitCode.GeneralError);
	});
});

describe('maestro-cli cue backup create|list|inspect|diff|restore|delete', () => {
	it('runs the full Electron-free backup lifecycle in both human and --json modes', async () => {
		await seedTwoProjectSessions();
		const yamlPath = writeProjectCueYaml(
			projectA,
			`subscriptions:\n  - name: backup-sub\n    event: app.startup\n    prompt_file: .maestro/prompts/hello.md\n`
		);
		const promptsDir = path.join(projectA, '.maestro', 'prompts');
		fs.mkdirSync(promptsDir, { recursive: true });
		const promptPath = path.join(promptsDir, 'hello.md');
		fs.writeFileSync(promptPath, 'Original prompt v1\n', 'utf-8');

		// 1. Create
		await cueBackupCreate({ dataDir, json: true });
		const created = stdoutJson<{
			ok: boolean;
			backup: {
				fileName: string;
				filePath: string;
				manifest: { workspaces: Array<{ id: string }> };
			};
		}>();
		expect(created.ok).toBe(true);
		const backupName = created.backup.fileName;
		expect(backupName).toMatch(/^cue-backup-.*\.zip$/);
		expect(created.backup.manifest.workspaces).toHaveLength(1);

		// 2. List (human + json)
		clearOutput();
		await cueBackupList({ dataDir, json: true });
		const listRes = stdoutJson<{
			ok: boolean;
			count: number;
			backups: Array<{ fileName: string }>;
		}>();
		expect(listRes.ok).toBe(true);
		expect(listRes.count).toBe(1);
		expect(listRes.backups[0].fileName).toBe(backupName);

		clearOutput();
		await cueBackupList({ dataDir });
		expect(stdoutText()).toContain(backupName);

		// 3. Inspect by stem without .zip
		const stem = backupName.replace(/\.zip$/, '');
		clearOutput();
		await cueBackupInspect(stem, { dataDir, json: true });
		const inspectRes = stdoutJson<{
			ok: boolean;
			fileName: string;
			manifest: { workspaces: Array<{ files: Array<{ relativePath: string }> }> };
		}>();
		expect(inspectRes.ok).toBe(true);
		expect(inspectRes.fileName).toBe(backupName);
		expect(inspectRes.manifest.workspaces[0].files.map((f) => f.relativePath).sort()).toEqual([
			'cue.yaml',
			'prompts/hello.md',
		]);

		// 4. Mutate live prompt and run diff
		fs.writeFileSync(promptPath, 'Mutated prompt v2\n', 'utf-8');
		clearOutput();
		await cueBackupDiff(backupName, { dataDir, json: true });
		const diffRes = stdoutJson<{
			ok: boolean;
			diffStatus: Record<string, string>;
		}>();
		expect(diffRes.ok).toBe(true);
		const wsId = created.backup.manifest.workspaces[0].id;
		expect(diffRes.diffStatus[`${wsId}::cue.yaml`]).toBe('unchanged');
		expect(diffRes.diffStatus[`${wsId}::prompts/hello.md`]).toBe('changed');

		clearOutput();
		await cueBackupDiff(backupName, { dataDir });
		expect(stdoutText()).toContain('prompts/hello.md');
		expect(stdoutText()).toContain('changed');

		// 5. Restore single file (--file)
		clearOutput();
		await cueBackupRestore(backupName, { dataDir, file: 'prompts/hello.md', json: true });
		const restoreOne = stdoutJson<{ ok: boolean; mode: string; written: number }>();
		expect(restoreOne.ok).toBe(true);
		expect(restoreOne.mode).toBe('file');
		expect(restoreOne.written).toBe(1);
		expect(fs.readFileSync(promptPath, 'utf-8')).toBe('Original prompt v1\n');

		// 6. Mutate both files and restore --all
		fs.writeFileSync(yamlPath, 'subscriptions: []\n', 'utf-8');
		fs.writeFileSync(promptPath, 'Mutated again\n', 'utf-8');
		clearOutput();
		await cueBackupRestore(backupName, { dataDir, all: true });
		expect(stdoutText()).toContain('Restored 2 file(s)');
		expect(fs.readFileSync(promptPath, 'utf-8')).toBe('Original prompt v1\n');
		expect(fs.readFileSync(yamlPath, 'utf-8')).toContain('backup-sub');

		// 7. Reject path traversal id (Tier 0 hard floor)
		clearOutput();
		await expectExitCode(
			() => cueBackupInspect('../../etc/passwd', { dataDir, json: true }),
			ExitCode.GeneralError
		);
		expect(stdoutJson<{ ok: boolean; error: string }>().ok).toBe(false);

		// 8. Delete backup and confirm list is empty
		clearOutput();
		await cueBackupDelete(backupName, { dataDir, json: true });
		expect(stdoutJson<{ ok: boolean; deleted: boolean }>()).toMatchObject({
			ok: true,
			deleted: true,
		});

		clearOutput();
		await cueBackupList({ dataDir });
		expect(stdoutText()).toContain('No Cue backups found.');
	});
});

describe('maestro-cli cue pipeline rename', () => {
	it('renames a pipeline across participating cue.yaml files and re-keys layout JSON', async () => {
		await seedTwoProjectSessions();
		writeProjectCueYaml(
			projectA,
			`# Pipeline: Daily Ops (color: #06b6d4)\nsubscriptions:\n  - name: Daily Ops\n    pipeline_name: Daily Ops\n    event: app.startup\n    prompt: run A\n`
		);
		writeProjectCueYaml(
			projectB,
			`subscriptions:\n  - name: Daily Ops-chain-1\n    pipeline_name: Daily Ops\n    event: agent.completed\n    source_session: Alpha\n    prompt: run B\n`
		);
		const layoutPath = path.join(dataDir, 'cue-pipeline-layout.json');
		fs.writeFileSync(
			layoutPath,
			JSON.stringify({
				version: 2,
				pipelines: [{ id: 'pipeline-Daily Ops', name: 'Daily Ops', nodes: [], edges: [] }],
				perProject: {},
			}),
			'utf-8'
		);

		await cuePipelineRename('Daily Ops', 'Morning Brief', { dataDir, json: true });
		const res = stdoutJson<{
			ok: boolean;
			renamed: boolean;
			subscriptionsUpdated: number;
			filesWritten: string[];
		}>();
		expect(res.ok).toBe(true);
		expect(res.renamed).toBe(true);
		expect(res.subscriptionsUpdated).toBe(2);
		expect(res.filesWritten).toHaveLength(2);

		const yamlA = fs.readFileSync(path.join(projectA, '.maestro', 'cue.yaml'), 'utf-8');
		const yamlB = fs.readFileSync(path.join(projectB, '.maestro', 'cue.yaml'), 'utf-8');
		expect(yamlA).toContain('# Pipeline: Morning Brief');
		expect(yamlA).toContain('pipeline_name: Morning Brief');
		expect(yamlB).toContain('pipeline_name: Morning Brief');

		const updatedLayout = JSON.parse(fs.readFileSync(layoutPath, 'utf-8')) as {
			pipelines: Array<{ id: string; name: string }>;
		};
		expect(updatedLayout.pipelines[0]).toMatchObject({
			id: 'pipeline-Morning Brief',
			name: 'Morning Brief',
		});

		// Human-readable rename back
		clearOutput();
		await cuePipelineRename('Morning Brief', 'Ops Flow', { dataDir });
		expect(stdoutText()).toContain('Renamed pipeline "Morning Brief" to "Ops Flow"');

		// Non-existent pipeline fails with exit 1
		clearOutput();
		await expectExitCode(
			() => cuePipelineRename('Does Not Exist', 'New Name', { dataDir, json: true }),
			ExitCode.GeneralError
		);
		expect(stdoutJson<{ ok: boolean }>().ok).toBe(false);
	});

	it('exits nonzero with ok: false on partial rename failure while retaining written files and warnings', async () => {
		await seedTwoProjectSessions();
		writeProjectCueYaml(
			projectA,
			`subscriptions:\n  - name: Split\n    pipeline_name: Split\n    event: app.startup\n    prompt: run A\n`
		);
		// Corrupt projectB YAML so projectA succeeds while projectB fails.
		writeProjectCueYaml(projectB, 'subscriptions: [broken\n  bad: : yaml');

		await expectExitCode(
			() => cuePipelineRename('Split', 'Unified', { dataDir, json: true }),
			ExitCode.GeneralError
		);
		const jsonRes = stdoutJson<{
			ok: boolean;
			renamed: boolean;
			partialFailure: boolean;
			filesWritten: string[];
			warnings: string[];
		}>();
		expect(jsonRes.ok).toBe(false);
		expect(jsonRes.renamed).toBe(true);
		expect(jsonRes.partialFailure).toBe(true);
		expect(jsonRes.filesWritten).toHaveLength(1);
		expect(jsonRes.warnings.some((w) => w.includes('could not parse'))).toBe(true);

		// Also verify human-readable mode exits nonzero on partial failure.
		clearOutput();
		await expectExitCode(
			() => cuePipelineRename('Unified', 'Final', { dataDir }),
			ExitCode.GeneralError
		);
		expect(stderrText()).toContain('Partially renamed pipeline');
		expect(stderrText()).toContain('Warning:');
	});
});

describe('maestro-cli cue config show|validate', () => {
	it('shows an agent cue.yaml via --agent and positional target in human and --json formats', async () => {
		await seedTwoProjectSessions();
		const content = `subscriptions:\n  - name: hello-sub\n    event: app.startup\n    prompt: say hi\n`;
		const cfgPath = writeProjectCueYaml(projectA, content);

		await cueConfigShow(undefined, { agent: 'Alpha', dataDir, json: true });
		const shown = stdoutJson<{
			ok: boolean;
			exists: boolean;
			configPath: string;
			raw: string;
		}>();
		expect(shown.ok).toBe(true);
		expect(shown.exists).toBe(true);
		expect(shown.configPath).toBe(cfgPath);
		expect(shown.raw).toContain('hello-sub');

		clearOutput();
		await cueConfigShow('Alpha', { dataDir });
		expect(stdoutText()).toContain('hello-sub');
	});

	it('validates clean configs (exit 0), schema errors (exit 1), and policy blocks (exit 6)', async () => {
		await seedTwoProjectSessions();
		const validPath = writeProjectCueYaml(
			projectA,
			`subscriptions:\n  - name: clean-sub\n    event: time.heartbeat\n    interval_minutes: 10\n    prompt: check health\n`
		);

		await cueConfigValidate(validPath, { dataDir, json: true });
		const okRes = stdoutJson<{
			ok: boolean;
			valid: boolean;
			schemaValid: boolean;
			errors: string[];
		}>();
		expect(okRes.ok).toBe(true);
		expect(okRes.valid).toBe(true);
		expect(okRes.schemaValid).toBe(true);
		expect(okRes.errors).toEqual([]);

		clearOutput();
		await cueConfigValidate(undefined, { agent: 'Alpha', dataDir });
		expect(stdoutText()).toContain('Valid Cue config:');

		// Schema-invalid config -> exit 1
		const invalidPath = writeProjectCueYaml(
			projectB,
			`subscriptions:\n  - name: broken-sub\n    event: not.a.real.event\n`
		);
		clearOutput();
		await expectExitCode(
			() => cueConfigValidate(invalidPath, { dataDir, json: true }),
			ExitCode.GeneralError
		);
		const invalidRes = stdoutJson<{ ok: boolean; schemaValid: boolean; errors: string[] }>();
		expect(invalidRes.ok).toBe(false);
		expect(invalidRes.schemaValid).toBe(false);
		expect(invalidRes.errors.length).toBeGreaterThan(0);

		// Schema-valid but Tier 3 policy-blocked (external trigger with permission_mode: full) -> exit 6
		const policyBlockedPath = writeProjectCueYaml(
			projectB,
			`subscriptions:\n  - name: pr-full\n    event: github.pull_request\n    repo: owner/repo\n    permission_mode: full\n    prompt: review pr\n`
		);
		clearOutput();
		await expectExitCode(
			() => cueConfigValidate(policyBlockedPath, { dataDir, json: true }),
			ExitCode.PolicyBlocked
		);
		const blockedRes = stdoutJson<{
			ok: boolean;
			schemaValid: boolean;
			policyEvaluation: { violations: Array<{ policyId: string }> };
		}>();
		expect(blockedRes.ok).toBe(false);
		expect(blockedRes.schemaValid).toBe(true);
		expect(
			blockedRes.policyEvaluation.violations.some(
				(v) => v.policyId === 'cue.critical.unattended-full-access'
			)
		).toBe(true);

		clearOutput();
		await expectExitCode(
			() => cueConfigValidate(policyBlockedPath, { dataDir }),
			ExitCode.PolicyBlocked
		);
		expect(stderrText()).toContain('cue.critical.unattended-full-access');
	});
});

describe('handleCueParityMessage WebSocket dispatcher', () => {
	it('delegates parity WS messages and sends structured ok/error frames', async () => {
		const sent: Array<Record<string, unknown>> = [];
		const cueParityAction = vi
			.fn()
			.mockResolvedValueOnce({ max_concurrent: 2 })
			.mockRejectedValueOnce(Object.assign(new Error('CueDisabled'), { code: 'CUE_DISABLED' }));

		const ctx = {
			callbacks: { cueParityAction },
			send: (_client: WebClient, data: Record<string, unknown>) => {
				sent.push(data);
			},
			sendError: vi.fn(),
			reportHandlerError: vi.fn(),
		} as unknown as MessageHandlerContext;
		const client = { id: 'cli-1', cli: true } as unknown as WebClient;

		handleCueParityMessage(ctx, client, {
			type: 'cue_settings_get',
			requestId: 'req-1',
		} as WebClientMessage);
		await vi.waitFor(() => expect(sent).toHaveLength(1));
		expect(sent[0]).toMatchObject({
			type: 'cue_settings_get_result',
			ok: true,
			data: { max_concurrent: 2 },
			requestId: 'req-1',
		});

		handleCueParityMessage(ctx, client, {
			type: 'cue_engine_enable',
			requestId: 'req-2',
		} as WebClientMessage);
		await vi.waitFor(() => expect(sent).toHaveLength(2));
		expect(sent[1]).toMatchObject({
			type: 'cue_engine_enable_result',
			ok: false,
			code: 'CUE_DISABLED',
			error: 'CueDisabled',
			requestId: 'req-2',
		});
	});
});
