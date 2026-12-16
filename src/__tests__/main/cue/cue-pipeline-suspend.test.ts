/**
 * Tests for suspending and resuming whole Cue pipelines on disk.
 *
 * Runs against real temp project roots: the risk of this operation is what it
 * does to files other automation reads (a foreign subscription switched off, a
 * comment header lost, an untouched file rewritten).
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as yaml from 'js-yaml';
import {
	readCueGraphFromDisk,
	setCuePipelinesEnabled,
} from '../../../main/cue/cue-pipeline-suspend';

function writeConfig(projectRoot: string, contents: string): string {
	const dir = path.join(projectRoot, '.maestro');
	fs.mkdirSync(dir, { recursive: true });
	const filePath = path.join(dir, 'cue.yaml');
	fs.writeFileSync(filePath, contents, 'utf-8');
	return filePath;
}

function readSubs(projectRoot: string): Record<string, unknown>[] {
	const raw = fs.readFileSync(path.join(projectRoot, '.maestro', 'cue.yaml'), 'utf-8');
	const parsed = yaml.load(raw) as Record<string, unknown>;
	return (parsed.subscriptions ?? []) as Record<string, unknown>[];
}

function enabledByName(projectRoot: string): Record<string, unknown> {
	return Object.fromEntries(readSubs(projectRoot).map((s) => [s.name, s.enabled]));
}

const ALPHA_YAML = `# Pipeline: Alpha (color: #06b6d4)
subscriptions:
  - name: alpha-trigger
    pipeline_name: Alpha
    agent_id: agent-a
    event: time.heartbeat
    interval_minutes: 60
    prompt: hi
  - name: beta
    pipeline_name: Beta
    agent_id: agent-a
    event: time.heartbeat
    interval_minutes: 30
    prompt: other
  - name: foreign-alpha
    pipeline_name: Alpha
    agent_id: agent-on-another-machine
    event: time.heartbeat
    interval_minutes: 5
    prompt: not ours
`;

const ALPHA_LEG_YAML = `subscriptions:
  - name: alpha-chain-1
    pipeline_name: Alpha
    agent_id: agent-b
    event: agent.completed
    source_session: Agent A
    prompt: next
`;

describe('cue-pipeline-suspend', () => {
	const roots: string[] = [];
	const known = new Set(['agent-a', 'agent-b']);

	function makeRoot(): string {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-suspend-'));
		roots.push(root);
		return root;
	}

	afterEach(() => {
		for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
	});

	it('switches off every local member of the pipeline across every root', async () => {
		const rootA = makeRoot();
		const rootB = makeRoot();
		writeConfig(rootA, ALPHA_YAML);
		writeConfig(rootB, ALPHA_LEG_YAML);

		const result = await setCuePipelinesEnabled({
			projectRoots: [rootA, rootB],
			pipelineNames: ['Alpha'],
			enabled: false,
			knownAgentIds: known,
		});

		expect(result).toEqual({
			subscriptionsUpdated: 2,
			rootsWritten: [rootA, rootB],
			warnings: [],
		});
		expect(enabledByName(rootA)).toEqual({
			'alpha-trigger': false,
			beta: undefined,
			// Owned by another install: never switched from here.
			'foreign-alpha': undefined,
		});
		expect(enabledByName(rootB)).toEqual({ 'alpha-chain-1': false });
	});

	it('keeps the leading comment header', async () => {
		const root = makeRoot();
		writeConfig(root, ALPHA_YAML);
		await setCuePipelinesEnabled({
			projectRoots: [root],
			pipelineNames: ['Alpha'],
			enabled: false,
			knownAgentIds: known,
		});
		const raw = fs.readFileSync(path.join(root, '.maestro', 'cue.yaml'), 'utf-8');
		expect(raw.startsWith('# Pipeline: Alpha (color: #06b6d4)\n')).toBe(true);
	});

	it('does not rewrite a file whose members are already in the requested state', async () => {
		const root = makeRoot();
		const file = writeConfig(root, ALPHA_YAML);
		const before = fs.readFileSync(file, 'utf-8');

		const result = await setCuePipelinesEnabled({
			projectRoots: [root, root],
			pipelineNames: ['Alpha'],
			enabled: true,
			knownAgentIds: known,
		});

		expect(result).toEqual({ subscriptionsUpdated: 0, rootsWritten: [], warnings: [] });
		expect(fs.readFileSync(file, 'utf-8')).toBe(before);
	});

	it('counts a root listed twice once', async () => {
		const root = makeRoot();
		writeConfig(root, ALPHA_YAML);
		const result = await setCuePipelinesEnabled({
			projectRoots: [root, root],
			pipelineNames: ['Alpha'],
			enabled: false,
			knownAgentIds: known,
		});
		expect(result.subscriptionsUpdated).toBe(1);
		expect(result.rootsWritten).toEqual([root]);
	});

	it('resume removes the flag rather than writing enabled: true', async () => {
		const root = makeRoot();
		writeConfig(root, ALPHA_YAML);
		await setCuePipelinesEnabled({
			projectRoots: [root],
			pipelineNames: ['Alpha', 'Beta'],
			enabled: false,
			knownAgentIds: known,
		});
		const result = await setCuePipelinesEnabled({
			projectRoots: [root],
			pipelineNames: ['Alpha', 'Beta'],
			enabled: true,
			knownAgentIds: known,
		});

		expect(result.subscriptionsUpdated).toBe(2);
		for (const sub of readSubs(root)) expect('enabled' in sub).toBe(false);
	});

	it('skips roots without a cue.yaml and does nothing for an empty selection', async () => {
		const empty = makeRoot();
		expect(
			await setCuePipelinesEnabled({
				projectRoots: [empty, ''],
				pipelineNames: ['Alpha'],
				enabled: false,
				knownAgentIds: known,
			})
		).toEqual({ subscriptionsUpdated: 0, rootsWritten: [], warnings: [] });

		const root = makeRoot();
		const file = writeConfig(root, ALPHA_YAML);
		const before = fs.readFileSync(file, 'utf-8');
		await setCuePipelinesEnabled({
			projectRoots: [root],
			pipelineNames: [],
			enabled: false,
			knownAgentIds: known,
		});
		expect(fs.readFileSync(file, 'utf-8')).toBe(before);
	});

	it('reports an unparseable root as a warning without stopping the others', async () => {
		const broken = makeRoot();
		writeConfig(broken, 'subscriptions: [unclosed');
		const good = makeRoot();
		writeConfig(good, ALPHA_LEG_YAML);

		const result = await setCuePipelinesEnabled({
			projectRoots: [broken, good],
			pipelineNames: ['Alpha'],
			enabled: false,
			knownAgentIds: known,
		});

		expect(result.subscriptionsUpdated).toBe(1);
		expect(result.rootsWritten).toEqual([good]);
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]).toContain(broken);
	});

	describe('readCueGraphFromDisk', () => {
		it('projects each agent its own subscriptions and skips agents without a root', () => {
			const rootA = makeRoot();
			const rootB = makeRoot();
			writeConfig(rootA, ALPHA_YAML);
			writeConfig(rootB, ALPHA_LEG_YAML);

			const graph = readCueGraphFromDisk([
				{ id: 'agent-a', name: 'Agent A', toolType: 'claude-code', projectRoot: rootA },
				{ id: 'agent-b', name: 'Agent B', toolType: 'claude-code', projectRoot: rootB },
				{ id: 'agent-c', name: 'Agent C', toolType: 'claude-code', projectRoot: '' },
			]);

			expect(graph.map((gs) => gs.sessionId)).toEqual(['agent-a', 'agent-b']);
			expect(graph[0].subscriptions.map((s) => s.name)).toEqual(['alpha-trigger', 'beta']);
			expect(graph[1].subscriptions.map((s) => s.name)).toEqual(['alpha-chain-1']);
		});
	});
});
