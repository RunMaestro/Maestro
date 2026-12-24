/**
 * Opening the pipeline editor and pressing Save must not change what a cue.yaml
 * does. Each case writes a real file, loads it the way the engine does, sends
 * it through the editor's load and save, and loads the result again.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadCueConfig, validateCueConfig } from '../../../../../main/cue/cue-yaml-loader';
import {
	pipelinesToYamlByOwnerCwd,
	readRootFieldsFromYaml,
} from '../../../../../renderer/components/CuePipelineEditor/utils/pipelineToYaml';
import { validatePipelines } from '../../../../../renderer/components/CuePipelineEditor/utils/pipelineValidation';
import { graphSessionsToPipelines } from '../../../../../renderer/components/CuePipelineEditor/utils/yamlToPipeline';
import type { CuePipeline, PipelineEdge } from '../../../../../shared/cue-pipeline-types';
import { DEFAULT_CUE_SETTINGS, type CueSubscription } from '../../../../../shared/cue';

const SESSIONS = [
	{ id: 'id-a', name: 'Alpha', toolType: 'claude-code' },
	{ id: 'id-b', name: 'Beta', toolType: 'claude-code' },
];

let root: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-cue-fidelity-'));
	fs.mkdirSync(path.join(root, '.maestro'), { recursive: true });
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

const yamlPath = () => path.join(root, '.maestro', 'cue.yaml');

/** Open the file in the editor, change the graph if asked, and save. */
function editorSave(edit: (pipelines: CuePipeline[]) => void = () => {}): string {
	const config = loadCueConfig(root)!;
	const pipelines = graphSessionsToPipelines(
		SESSIONS.map((s) => ({
			sessionId: s.id,
			sessionName: s.name,
			toolType: s.toolType,
			subscriptions: config.subscriptions,
		})),
		SESSIONS
	);
	edit(pipelines);
	expect(validatePipelines(pipelines)).toEqual([]);

	const fields = readRootFieldsFromYaml(fs.readFileSync(yamlPath(), 'utf8'));
	const { byCwd, unresolved } = pipelinesToYamlByOwnerCwd(
		pipelines,
		DEFAULT_CUE_SETTINGS,
		new Map(SESSIONS.map((s) => [s.id, { projectRoot: root }])),
		undefined,
		new Map(fields ? [[root, fields]] : [])
	);
	expect(unresolved).toEqual([]);
	const entry = byCwd.get(root)!;
	for (const [file, content] of entry.promptFiles) {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), content);
	}
	fs.writeFileSync(yamlPath(), entry.yaml);
	expect(validateCueConfig(yaml.load(entry.yaml))).toEqual({ valid: true, errors: [] });
	return entry.yaml;
}

function write(subscriptions: Array<Record<string, unknown>>, rest: Record<string, unknown> = {}) {
	fs.writeFileSync(yamlPath(), yaml.dump({ subscriptions, ...rest }));
}

/** The subscriptions as the engine sees them, by name, without unset fields. */
function subs(): Record<string, Partial<CueSubscription>> {
	return Object.fromEntries(
		loadCueConfig(root)!.subscriptions.map((sub) => [sub.name, JSON.parse(JSON.stringify(sub))])
	);
}

/** Save, and require every field each subscription had to still be there. */
function expectSaveKeeps(subscriptions: Array<Record<string, unknown>>): void {
	write(subscriptions);
	const before = subs();
	editorSave();
	const after = subs();
	expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
	for (const [name, sub] of Object.entries(before)) {
		expect(after[name], name).toMatchObject(sub);
	}
	// A second save has nothing left to change.
	const settled = fs.readFileSync(yamlPath(), 'utf8');
	expect(editorSave()).toBe(settled);
}

const heartbeat = (name: string, extra: Record<string, unknown> = {}) => ({
	name,
	event: 'time.heartbeat',
	interval_minutes: 5,
	agent_id: 'id-a',
	prompt: `do ${name}`,
	...extra,
});

describe('saving in the pipeline editor keeps cue.yaml', () => {
	it('keeps paused subscriptions paused, beside active ones on the same trigger', () => {
		expectSaveKeeps([
			heartbeat('paused', { enabled: false, pipeline_name: 'P' }),
			heartbeat('active', { agent_id: 'id-b', pipeline_name: 'P' }),
			heartbeat('solo', { enabled: false }),
		]);
	});

	it('keeps a paused fan-out and a paused chain link', () => {
		expectSaveKeeps([
			heartbeat('fan', {
				enabled: false,
				fan_out: ['Alpha', 'Beta'],
				fan_out_ids: ['id-a', 'id-b'],
			}),
			heartbeat('head', { pipeline_name: 'Q' }),
			{
				name: 'my-follow-up',
				event: 'agent.completed',
				enabled: false,
				source_session: 'Alpha',
				source_session_ids: 'id-a',
				source_sub: 'head',
				agent_id: 'id-b',
				pipeline_name: 'Q',
				prompt: '{{CUE_SOURCE_OUTPUT}}\n\nreview',
				label: 'Follow up',
				filter: { status: 'completed' },
				max_runs_per_hour: 2,
			},
		]);
	});

	it('keeps an Auto Run action, alone, beside a prompt, and at the end of a chain', () => {
		const auto_run = {
			documents: ['/work/one.md', '/work/two.md'],
			reset_on_completion: [true, false],
			loop_enabled: true,
			max_loops: 3,
			model: 'opus',
		};
		expectSaveKeeps([
			{ ...heartbeat('auto'), prompt: undefined, action: 'autorun', auto_run },
			heartbeat('pair-prompt', { pipeline_name: 'Pair' }),
			{
				...heartbeat('pair-auto', { pipeline_name: 'Pair', agent_id: 'id-b', enabled: false }),
				prompt: undefined,
				action: 'autorun',
				auto_run,
			},
			heartbeat('chain-head', { pipeline_name: 'C' }),
			{
				name: 'chain-auto',
				event: 'agent.completed',
				source_session: 'Alpha',
				source_session_ids: 'id-a',
				source_sub: 'chain-head',
				agent_id: 'id-b',
				pipeline_name: 'C',
				action: 'autorun',
				auto_run,
			},
			{
				name: 'chain-notify',
				event: 'agent.completed',
				source_session: 'Alpha',
				source_session_ids: 'id-a',
				source_sub: 'chain-head',
				agent_id: 'id-a',
				pipeline_name: 'C',
				action: 'notify',
				notify: { message: 'done', sticky: true },
			},
		]);
	});

	it('keeps limits, filters and delivery options the editor has no control for', () => {
		expectSaveKeeps([
			heartbeat('limits', {
				source_output_max_chars: 1000,
				max_output_chars: 2000,
				max_runs_per_hour: 4,
			}),
			{
				name: 'files',
				event: 'file.changed',
				watch: 'src/**',
				agent_id: 'id-a',
				prompt: 'look',
				file_debounce_ms: 700,
				debounce_ms: 800,
				watch_ignore: ['dist/**'],
				self_edit_cooldown_ms: 900,
				allow_self_retrigger: true,
			},
			{
				name: 'prs',
				event: 'github.pull_request',
				repo: 'o/r',
				gh_state: 'merged',
				filter: { author: 'someone' },
				agent_id: 'id-a',
				prompt: 'pr',
			},
			{
				name: 'tasks',
				event: 'task.pending',
				watch: 'docs/**/*.md',
				poll_minutes: 7,
				filter: { filename: 'todo.md' },
				agent_id: 'id-a',
				prompt: 'task',
			},
			{
				name: 'hook',
				event: 'webhook.received',
				webhook: { path: '/x', secret_env: 'HOOK_SECRET' },
				webhook_body_max_chars: 2000,
				filter: { action: 'opened' },
				agent_id: 'id-a',
				prompt: 'hook',
			},
		]);
	});

	it('keeps the argument mode of a shell command and the tab of a send', () => {
		expectSaveKeeps([
			{
				...heartbeat('shell'),
				prompt: undefined,
				action: 'command',
				shell_arg_mode: 'template-raw',
				command: { mode: 'shell', shell: 'echo hi' },
			},
			{
				...heartbeat('send'),
				prompt: undefined,
				action: 'command',
				cli_send_timeout_ms: 9000,
				command: {
					mode: 'cli',
					cli: { command: 'send', target: 'id-b', message: 'x', tab: 'tab-1' },
				},
			},
		]);
	});

	it("never writes one subscription's model or output prompt onto another of the same agent", () => {
		expectSaveKeeps([
			heartbeat('plain', { pipeline_name: 'T' }),
			heartbeat('strong', {
				pipeline_name: 'T',
				interval_minutes: 9,
				tier: 'high',
				effort: 'high',
				output_prompt: 'then sum up',
			}),
			heartbeat('fan', {
				fan_out: ['Alpha', 'Beta'],
				fan_out_ids: ['id-a', 'id-b'],
				output_prompt: 'close',
			}),
		]);
		editorSave();
		expect(subs().plain).not.toHaveProperty('tier');
		expect(subs().plain).not.toHaveProperty('effort');
		expect(subs().plain).not.toHaveProperty('output_prompt');
	});

	it('draws a prompt with its own model and its notify as one agent', () => {
		write([
			{
				...heartbeat('task-notify', { pipeline_name: 'N' }),
				prompt: undefined,
				action: 'notify',
				notify: {},
			},
			heartbeat('task-prompt', { pipeline_name: 'N', tier: 'high' }),
		]);
		editorSave(([pipeline]) => {
			expect(pipeline.nodes.filter((n) => n.type === 'agent')).toHaveLength(1);
		});
		expect(subs()['task-prompt']).toMatchObject({ tier: 'high' });
	});

	it('keeps every target of a chain link that fans out', () => {
		write([
			heartbeat('head', { pipeline_name: 'F' }),
			{
				name: 'spread',
				event: 'agent.completed',
				enabled: false,
				source_session: 'Alpha',
				source_session_ids: 'id-a',
				source_sub: 'head',
				agent_id: 'id-a',
				fan_out: ['Alpha', 'Beta'],
				fan_out_ids: ['id-a', 'id-b'],
				fan_out_prompts: ['for alpha', 'for beta'],
				pipeline_name: 'F',
				prompt: 'x',
			},
		]);
		editorSave();
		const links = Object.values(subs()).filter((sub) => sub.event === 'agent.completed');
		expect(links.map((sub) => [sub.agent_id, sub.enabled, sub.source_sub]).sort()).toEqual([
			['id-a', false, 'head'],
			['id-b', false, 'head'],
		]);
		expect(links.map((sub) => sub.prompt).join()).toContain('for beta');
	});

	it('keeps a chain link into an agent that a trigger also starts', () => {
		expectSaveKeeps([
			heartbeat('direct', { pipeline_name: 'M', target_node_key: 'node-a' }),
			heartbeat('via', { agent_id: 'id-b', interval_minutes: 9, pipeline_name: 'M' }),
			{
				name: 'then',
				event: 'agent.completed',
				source_session: 'Beta',
				source_session_ids: 'id-b',
				source_sub: 'via',
				agent_id: 'id-a',
				target_node_key: 'node-a',
				pipeline_name: 'M',
				prompt: '{{CUE_SOURCE_OUTPUT}}\n\nfinish',
			},
		]);
	});

	it("keeps the file's own settings instead of another project's", () => {
		const settings = {
			timeout_minutes: 90,
			max_concurrent: 3,
			failure_alert_threshold: 0,
			owner_agent_id: 'id-a',
			max_cost_usd_per_day: 5,
		};
		write([heartbeat('one')], { settings, no_ancestor_fallback: true });
		const saved = yaml.load(editorSave()) as Record<string, unknown>;
		expect(saved.settings).toEqual(settings);
		expect(saved.no_ancestor_fallback).toBe(true);
	});

	it('gives a target added to a paused trigger the same pause', () => {
		write([heartbeat('paused', { enabled: false, max_runs_per_hour: 2 })]);
		editorSave((pipelines) => {
			const [pipeline] = pipelines;
			const target = pipeline.nodes.find((n) => n.type === 'agent')!;
			pipeline.nodes.push({
				...target,
				id: 'added',
				data: { sessionId: 'id-b', sessionName: 'Beta', toolType: 'claude-code' },
			});
			pipeline.edges.push({
				id: 'added-edge',
				source: pipeline.edges[0].source,
				target: 'added',
				mode: 'pass',
				prompt: 'new work',
			});
		});
		const saved = Object.values(subs());
		expect(saved).toHaveLength(1);
		expect(saved[0]).toMatchObject({
			enabled: false,
			max_runs_per_hour: 2,
			fan_out: ['Alpha', 'Beta'],
		});
	});

	it('does not hand a removed subscription’s pause to the edge that replaces it', () => {
		write([heartbeat('paused', { enabled: false })]);
		editorSave((pipelines) => {
			const old = pipelines[0].edges[0];
			const fresh: PipelineEdge = {
				id: 'fresh',
				source: old.source,
				target: old.target,
				mode: 'pass',
				prompt: 'new work',
			};
			pipelines[0].edges = [fresh];
		});
		expect(subs().paused).toMatchObject({ enabled: true, prompt: 'new work' });
	});
});
