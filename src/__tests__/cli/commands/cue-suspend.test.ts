/**
 * @file cue-suspend.test.ts
 * @description Tests for `maestro-cli cue pipelines|suspend|resume` - listing
 * Cue pipelines and switching whole pipelines off and on by name, owning
 * agent, or Left Bar group. Runs against real temp project roots so the
 * cue.yaml round-trip is asserted on disk; only the agent/group store is mocked.
 */

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as yaml from 'js-yaml';

const mockReadSessions = vi.fn();
const mockReadGroups = vi.fn();

vi.mock('../../../cli/services/storage', () => ({
	readSessions: () => mockReadSessions(),
	readGroups: () => mockReadGroups(),
	// Exact id or exact name is all these tests need from the real resolvers.
	resolveAgentId: (input: string) => {
		const hit = (mockReadSessions() as Array<{ id: string; name: string }>).find(
			(s) => s.id === input || s.name === input
		);
		if (!hit) throw new Error(`Agent not found: ${input}`);
		return hit.id;
	},
	resolveGroupId: (input: string) => {
		const hit = (mockReadGroups() as Array<{ id: string; name: string }>).find(
			(g) => g.id === input || g.name === input
		);
		if (!hit) throw new Error(`Group not found: ${input}`);
		return hit.id;
	},
}));

vi.mock('../../../main/utils/sentry', () => ({
	captureException: vi.fn(),
}));

// The real helper repoints MAESTRO_USER_DATA for the whole process; these
// tests only need to see that `--data-dir` reaches it.
const mockApplyDataDirOption = vi.fn();
vi.mock('../../../cli/services/data-dir-option', () => ({
	applyDataDirOption: (dir: string) => mockApplyDataDirOption(dir),
}));

import { cuePipelines, cueResume, cueSuspend } from '../../../cli/commands/cue-suspend';

function heartbeat(name: string, pipeline: string, agentId: string, extra = {}) {
	return {
		name,
		pipeline_name: pipeline,
		agent_id: agentId,
		event: 'time.heartbeat',
		interval_minutes: 30,
		prompt: 'go',
		...extra,
	};
}

function writeCueYaml(projectRoot: string, subscriptions: Record<string, unknown>[]): void {
	fs.mkdirSync(path.join(projectRoot, '.maestro'), { recursive: true });
	fs.writeFileSync(path.join(projectRoot, '.maestro', 'cue.yaml'), yaml.dump({ subscriptions }));
}

function enabledFlags(projectRoot: string): Record<string, unknown> {
	const raw = fs.readFileSync(path.join(projectRoot, '.maestro', 'cue.yaml'), 'utf-8');
	const parsed = yaml.load(raw) as { subscriptions: Record<string, unknown>[] };
	return Object.fromEntries(parsed.subscriptions.map((s) => [s.name, s.enabled]));
}

describe('cue pipelines / suspend / resume', () => {
	let benchRoot = '';
	let pedRoot = '';
	let dataDir = '';
	let consoleSpy: MockInstance;
	let consoleErrorSpy: MockInstance;

	/** The single JSON value the command printed last. */
	function jsonOutput(): Record<string, unknown> {
		return JSON.parse(consoleSpy.mock.calls[consoleSpy.mock.calls.length - 1][0] as string);
	}

	beforeEach(() => {
		vi.clearAllMocks();
		benchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-suspend-bench-'));
		pedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-suspend-ped-'));
		// The first-seen record lives in the data directory: never the real one.
		dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-suspend-data-'));
		vi.stubEnv('MAESTRO_USER_DATA', dataDir);
		consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		// The real exit never returns; throwing reproduces that for the code under test.
		vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
			throw new Error(`process.exit(${code})`);
		}) as never);

		mockReadSessions.mockReturnValue([
			{
				id: 'bench',
				name: 'Bench Lab',
				toolType: 'claude-code',
				projectRoot: benchRoot,
				cwd: benchRoot,
				groupId: 'g-sans',
			},
			{
				id: 'ped',
				name: 'Pedsidian',
				toolType: 'claude-code',
				projectRoot: pedRoot,
				cwd: pedRoot,
				groupId: 'g-obs',
			},
		]);
		mockReadGroups.mockReturnValue([
			{ id: 'g-sans', name: 'SANS', emoji: '', collapsed: false },
			{ id: 'g-obs', name: 'Obsidian', emoji: '', collapsed: false },
		]);
		writeCueYaml(benchRoot, [
			heartbeat('bench-1', 'Bench Lab', 'bench'),
			heartbeat('recon-1', 'Recon', 'bench'),
		]);
		writeCueYaml(pedRoot, [heartbeat('tasks-1', 'Tasks', 'ped')]);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		for (const root of [benchRoot, pedRoot, dataDir]) {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it('lists every pipeline with its owner, group, and state', () => {
		cuePipelines({ json: true });
		expect(jsonOutput()).toEqual([
			expect.objectContaining({
				name: 'Bench Lab',
				state: 'active',
				owner_id: 'bench',
				group_name: 'SANS',
				enabled: 1,
				subscriptions: 1,
			}),
			expect.objectContaining({ name: 'Recon', owner_name: 'Bench Lab' }),
			expect.objectContaining({ name: 'Tasks', owner_id: 'ped', group_id: 'g-obs' }),
		]);
	});

	it('lists newest first with --sort creation, and refuses an unknown order', () => {
		fs.writeFileSync(
			path.join(dataDir, 'cue-pipeline-first-seen.json'),
			JSON.stringify({ version: 1, pipelines: { 'Bench Lab': 1_000, Recon: 3_000, Tasks: 2_000 } })
		);
		cuePipelines({ sort: 'creation', json: true });
		expect(jsonOutput()).toEqual([
			expect.objectContaining({ name: 'Recon', first_seen_at: '1970-01-01T00:00:03.000Z' }),
			expect.objectContaining({ name: 'Tasks' }),
			expect.objectContaining({ name: 'Bench Lab' }),
		]);

		expect(() => cuePipelines({ sort: 'oldest', json: true })).toThrow('process.exit(1)');
		expect(jsonOutput()).toMatchObject({ ok: false, code: 'INVALID_SORT' });
	});

	it('narrows the list to one group', () => {
		cuePipelines({ group: 'Obsidian', json: true });
		expect((jsonOutput() as unknown as Array<{ name: string }>).map((p) => p.name)).toEqual([
			'Tasks',
		]);
	});

	it('suspends one pipeline by name and reports the state read back from disk', async () => {
		await cueSuspend(['bench lab'], { json: true });

		expect(enabledFlags(benchRoot)).toEqual({ 'bench-1': false, 'recon-1': undefined });
		expect(jsonOutput()).toMatchObject({
			ok: true,
			action: 'suspend',
			subscriptions_updated: 1,
			roots_written: [benchRoot],
			pipelines: [{ name: 'Bench Lab', state: 'suspended' }],
		});
	});

	it('suspends every pipeline an agent owns, then resumes them', async () => {
		await cueSuspend([], { agent: 'Bench Lab', json: true });
		expect(enabledFlags(benchRoot)).toEqual({ 'bench-1': false, 'recon-1': false });
		expect(enabledFlags(pedRoot)).toEqual({ 'tasks-1': undefined });

		await cueResume([], { agent: 'bench', json: true });
		expect(enabledFlags(benchRoot)).toEqual({ 'bench-1': undefined, 'recon-1': undefined });
		expect(jsonOutput()).toMatchObject({ ok: true, action: 'resume', subscriptions_updated: 2 });
	});

	it('suspends every pipeline owned by an agent in a group', async () => {
		await cueSuspend([], { group: 'Obsidian', json: true });
		expect(enabledFlags(pedRoot)).toEqual({ 'tasks-1': false });
		expect(enabledFlags(benchRoot)).toEqual({ 'bench-1': undefined, 'recon-1': undefined });
	});

	it('writes nothing on a dry run', async () => {
		await cueSuspend(['Tasks'], { dryRun: true, json: true });
		expect(enabledFlags(pedRoot)).toEqual({ 'tasks-1': undefined });
		expect(jsonOutput()).toMatchObject({
			dry_run: true,
			subscriptions_updated: 0,
			pipelines: [{ name: 'Tasks', state: 'active' }],
		});
	});

	it('refuses the whole request when one name is unknown', async () => {
		await expect(cueSuspend(['Tasks', 'Nope'], { json: true })).rejects.toThrow('process.exit(1)');
		expect(jsonOutput()).toMatchObject({ ok: false, code: 'NOT_FOUND' });
		expect(enabledFlags(pedRoot)).toEqual({ 'tasks-1': undefined });
	});

	it('requires a target', async () => {
		await expect(cueSuspend([], { json: true })).rejects.toThrow('process.exit(1)');
		expect(jsonOutput()).toMatchObject({ ok: false, code: 'MISSING_TARGET' });
	});

	it('reports an unknown agent or group', async () => {
		await expect(cueSuspend([], { group: 'Nowhere' })).rejects.toThrow('process.exit(1)');
		expect(consoleErrorSpy).toHaveBeenCalledWith('Error: Group not found: Nowhere');
	});

	it('points storage at --data-dir before resolving the scope', async () => {
		cuePipelines({ json: true, dataDir: '/data/other-install' });
		expect(mockApplyDataDirOption).toHaveBeenCalledWith('/data/other-install');

		mockApplyDataDirOption.mockClear();
		await cueSuspend([], { json: true, agent: 'Bench Lab', dryRun: true });
		expect(mockApplyDataDirOption).not.toHaveBeenCalled();
	});
});
