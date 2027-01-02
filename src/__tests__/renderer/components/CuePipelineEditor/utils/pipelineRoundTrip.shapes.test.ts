/**
 * Round-trip integration tests for pipeline shapes that have *historically*
 * lost data when serialized to YAML and reloaded. Complements
 * `pipelineRoundTrip.integration.test.ts` (which covers prompt isolation,
 * pipeline color, agent identity, and iteration order) by guarding the
 * shape-specific failure modes that produced repeated bugfix commits over
 * the last quarter:
 *
 *   - Trigger fan-out (1 trigger → N parallel agents) must preserve every
 *     downstream agent and the per-target prompt distribution.
 *     [977034e42] preserve target_node_key + fan_out_node_keys
 *
 *   - Multi-agent linear chains must preserve depth and the per-agent
 *     prompts (which round-trip as agent.inputPrompt rather than edge.prompt
 *     because chain prompts are emitted as the chain sub's `prompt` field).
 *     [705f3763a] preserve node positions and prevent pipeline-vanishes-after-save
 *     [dc853069e] resolve chain upstreams via source_sub on load
 *
 *   - Trigger event configs (time.scheduled days+times, file.changed
 *     watch+filter, github.pull_request repo+poll_minutes,
 *     time.heartbeat interval_minutes) must round-trip exactly.
 *
 *   - Double round-trip is structurally idempotent - guards drift bugs
 *     where save→reload→save mutates fields.
 *
 * Test invariants:
 *   - Visual-only fields (positions, ids, edge ids) are intentionally NOT
 *     compared. Auto-layout regenerates positions; ids regenerate on load.
 *   - Per-edge `mode` (autorun/debate) is INTENTIONALLY NOT TESTED here:
 *     edge modes are persisted as YAML comments by `pipelineToYaml`, and
 *     `yaml.load()` strips comments - so they are recovered separately
 *     from the editor-side `pipelineLayout.json` sidecar, not from the
 *     YAML body. A round-trip test through `yaml.load()` would correctly
 *     show "lost" and create a misleading assertion. See pipelineToYaml.ts
 *     `getEdgeModeComment()` for the source-of-truth on this design.
 */

import { describe, it, expect } from 'vitest';
import * as yaml from 'js-yaml';

import { pipelinesToYaml } from '../../../../../renderer/components/CuePipelineEditor/utils/pipelineToYaml';
import { subscriptionsToPipelines } from '../../../../../renderer/components/CuePipelineEditor/utils/yamlToPipeline';
import type {
	AgentNodeData,
	CommandNodeData,
	CuePipeline,
	PipelineEdge,
	PipelineNode,
	TriggerNodeData,
} from '../../../../../shared/cue-pipeline-types';
import type { CueEventType, CueSubscription } from '../../../../../shared/cue/contracts';

// ─── Fixture helpers ─────────────────────────────────────────────────────────

interface PipelineSession {
	id: string;
	name: string;
	toolType: 'claude-code';
}

function trigger(
	id: string,
	eventType: CueEventType,
	config: TriggerNodeData['config'] = {}
): PipelineNode {
	return {
		id,
		type: 'trigger',
		position: { x: 0, y: 0 },
		data: { eventType, label: 'Trigger', config } as TriggerNodeData,
	};
}

function agent(id: string, sessionId: string, sessionName: string): PipelineNode {
	return {
		id,
		type: 'agent',
		position: { x: 200, y: 0 },
		data: { sessionId, sessionName, toolType: 'claude-code' } as AgentNodeData,
	};
}

function edge(
	id: string,
	source: string,
	target: string,
	overrides: Partial<PipelineEdge> = {}
): PipelineEdge {
	return { id, source, target, mode: 'pass', ...overrides };
}

function pipeline(
	name: string,
	color: string,
	nodes: PipelineNode[],
	edges: PipelineEdge[]
): CuePipeline {
	return { id: name.toLowerCase(), name, color, nodes, edges };
}

/**
 * Drives the same pipelinesToYaml → YAML parse → subscriptionsToPipelines
 * cycle that the runtime uses. Mirrors the normalizer's prompt-file inlining
 * so tests don't need to know about external prompt files. Handles BOTH
 * `prompt_file` (single) and `fan_out_prompt_files` (array) - both shapes
 * are emitted by `pipelineToYaml` depending on whether the trigger feeds
 * one target or fans out to many.
 */
function roundTrip(pipelines: CuePipeline[], sessions: PipelineSession[]): CuePipeline[] {
	const { yaml: yamlStr, promptFiles } = pipelinesToYaml(pipelines);
	const parsed = yaml.load(yamlStr) as {
		subscriptions: Array<Record<string, unknown>>;
	};
	const subs: CueSubscription[] = parsed.subscriptions.map((raw) => {
		// Single prompt_file: resolve to inline prompt (mirrors normalizer).
		const promptFile = typeof raw.prompt_file === 'string' ? raw.prompt_file : undefined;
		const prompt = promptFile ? (promptFiles.get(promptFile) ?? '') : '';

		// Fan-out prompts: each slot's prompt_file becomes the inline string.
		const fanOutPromptFilesRaw = Array.isArray(raw.fan_out_prompt_files)
			? (raw.fan_out_prompt_files as string[])
			: undefined;
		const fanOutPrompts = fanOutPromptFilesRaw?.map((p) => promptFiles.get(p) ?? '');

		const { prompt_file: _pf, output_prompt_file: _opf, ...rest } = raw;
		return {
			...(rest as Partial<CueSubscription>),
			enabled: rest.enabled !== false,
			prompt,
			...(fanOutPrompts ? { fan_out_prompts: fanOutPrompts } : {}),
		} as CueSubscription;
	});
	return subscriptionsToPipelines(subs, sessions);
}

// ─── Shape: trigger fan-out (1 trigger → N agents) ───────────────────────────

describe('round-trip: trigger fan-out preserves all downstream agents', () => {
	it('one trigger fanning out to three distinct agents reconstructs all three', () => {
		const t1 = trigger('t1', 'time.heartbeat', { interval_minutes: 5 });
		const a1 = agent('a1', 'sess-a', 'Alpha');
		const a2 = agent('a2', 'sess-b', 'Bravo');
		const a3 = agent('a3', 'sess-c', 'Charlie');

		const pipelines = [
			pipeline(
				'FanOut',
				'#06b6d4',
				[t1, a1, a2, a3],
				[
					edge('e1', 't1', 'a1', { prompt: 'task alpha' }),
					edge('e2', 't1', 'a2', { prompt: 'task bravo' }),
					edge('e3', 't1', 'a3', { prompt: 'task charlie' }),
				]
			),
		];
		const sessions: PipelineSession[] = [
			{ id: 'sess-a', name: 'Alpha', toolType: 'claude-code' },
			{ id: 'sess-b', name: 'Bravo', toolType: 'claude-code' },
			{ id: 'sess-c', name: 'Charlie', toolType: 'claude-code' },
		];

		const [reconstructed] = roundTrip(pipelines, sessions);

		// All three agents survived (the fan-out target list was the bug surface).
		const agentSessionIds = reconstructed.nodes
			.filter((n) => n.type === 'agent')
			.map((n) => (n.data as AgentNodeData).sessionId)
			.sort();
		expect(agentSessionIds).toEqual(['sess-a', 'sess-b', 'sess-c']);

		// Three trigger→agent edges remain (the topology survived).
		const triggerNode = reconstructed.nodes.find((n) => n.type === 'trigger')!;
		const outgoing = reconstructed.edges.filter((e) => e.source === triggerNode.id);
		expect(outgoing).toHaveLength(3);
	});

	it('fan-out distributes per-target prompts via fan_out_prompts', () => {
		// `pipelineToYaml` emits per-target prompts as `fan_out_prompt_files`,
		// the normalizer inlines them as `fan_out_prompts[i]`, and the
		// renderer threads them onto the trigger→agent edge. Without this
		// distribution intact, all three agents would receive the same
		// fallback `prompt` (currently '') instead of their own task strings.
		const t1 = trigger('t1', 'time.heartbeat', { interval_minutes: 5 });
		const a1 = agent('a1', 'sess-a', 'Alpha');
		const a2 = agent('a2', 'sess-b', 'Bravo');

		const pipelines = [
			pipeline(
				'FanOut',
				'#06b6d4',
				[t1, a1, a2],
				[
					edge('e1', 't1', 'a1', { prompt: 'work for alpha' }),
					edge('e2', 't1', 'a2', { prompt: 'work for bravo' }),
				]
			),
		];
		const sessions: PipelineSession[] = [
			{ id: 'sess-a', name: 'Alpha', toolType: 'claude-code' },
			{ id: 'sess-b', name: 'Bravo', toolType: 'claude-code' },
		];

		const [reconstructed] = roundTrip(pipelines, sessions);
		const promptsByAgentName: Record<string, string | undefined> = {};
		for (const e of reconstructed.edges) {
			const target = reconstructed.nodes.find((n) => n.id === e.target);
			if (target?.type !== 'agent') continue;
			promptsByAgentName[(target.data as AgentNodeData).sessionName] = e.prompt;
		}
		expect(promptsByAgentName).toEqual({
			Alpha: 'work for alpha',
			Bravo: 'work for bravo',
		});
	});

	it('fan-out to two visual nodes pointing at the SAME sessionId stays as two nodes', () => {
		// Regression for 977034e42: two visual instances of the same agent
		// in a fan-out used to merge into a single node on reload because
		// the loader keyed by sessionId. The fix added stable nodeKeys
		// persisted as `target_node_key` / `fan_out_node_keys`.
		const t1 = trigger('t1', 'time.heartbeat', { interval_minutes: 5 });
		const a1: PipelineNode = {
			...agent('a1', 'sess-a', 'Alpha'),
			data: { ...(agent('a1', 'sess-a', 'Alpha').data as AgentNodeData), nodeKey: 'key-1' },
		};
		const a2: PipelineNode = {
			...agent('a2', 'sess-a', 'Alpha'),
			data: { ...(agent('a2', 'sess-a', 'Alpha').data as AgentNodeData), nodeKey: 'key-2' },
		};

		const pipelines = [
			pipeline(
				'DupFanOut',
				'#06b6d4',
				[t1, a1, a2],
				[
					edge('e1', 't1', 'a1', { prompt: 'instance 1 work' }),
					edge('e2', 't1', 'a2', { prompt: 'instance 2 work' }),
				]
			),
		];
		const sessions: PipelineSession[] = [{ id: 'sess-a', name: 'Alpha', toolType: 'claude-code' }];

		const [reconstructed] = roundTrip(pipelines, sessions);

		// Two distinct agent nodes, both pointing at sess-a - NOT merged.
		const agents = reconstructed.nodes.filter((n) => n.type === 'agent');
		expect(agents).toHaveLength(2);
		expect(agents.every((n) => (n.data as AgentNodeData).sessionId === 'sess-a')).toBe(true);
	});
});

// ─── Shape: multi-agent linear chain ─────────────────────────────────────────

describe('round-trip: multi-agent linear chain', () => {
	it('a four-deep chain preserves every node and the chain topology', () => {
		const t1 = trigger('t1', 'time.heartbeat', { interval_minutes: 5 });
		const a1 = agent('a1', 'sess-1', 'A1');
		const a2 = agent('a2', 'sess-2', 'A2');
		const a3 = agent('a3', 'sess-3', 'A3');
		const a4 = agent('a4', 'sess-4', 'A4');

		const pipelines = [
			pipeline(
				'Chain',
				'#06b6d4',
				[t1, a1, a2, a3, a4],
				[
					edge('e1', 't1', 'a1', { prompt: 'first' }),
					edge('e2', 'a1', 'a2', { prompt: 'second' }),
					edge('e3', 'a2', 'a3', { prompt: 'third' }),
					edge('e4', 'a3', 'a4', { prompt: 'fourth' }),
				]
			),
		];
		const sessions: PipelineSession[] = [
			{ id: 'sess-1', name: 'A1', toolType: 'claude-code' },
			{ id: 'sess-2', name: 'A2', toolType: 'claude-code' },
			{ id: 'sess-3', name: 'A3', toolType: 'claude-code' },
			{ id: 'sess-4', name: 'A4', toolType: 'claude-code' },
		];

		const [reconstructed] = roundTrip(pipelines, sessions);

		expect(reconstructed.nodes.filter((n) => n.type === 'agent')).toHaveLength(4);
		expect(reconstructed.nodes.filter((n) => n.type === 'trigger')).toHaveLength(1);

		// Walk the topology by following edges from the trigger and assert the
		// agent visitation order. Edge prompts on chain edges intentionally
		// land on the target agent's `inputPrompt` (chain subs emit the prompt
		// at the SUB level, not the edge level - see yamlToPipeline.ts:1030),
		// so we assert the per-agent sequence rather than per-edge.
		const triggerNode = reconstructed.nodes.find((n) => n.type === 'trigger')!;
		const visitedAgents: string[] = [];
		let current: PipelineNode | undefined = triggerNode;
		const seen = new Set<string>();
		while (current && !seen.has(current.id)) {
			seen.add(current.id);
			const next = reconstructed.edges.find((e) => e.source === current!.id);
			if (!next) break;
			const target = reconstructed.nodes.find((n) => n.id === next.target);
			if (!target) break;
			if (target.type === 'agent') {
				visitedAgents.push((target.data as AgentNodeData).sessionId);
			}
			current = target;
		}
		expect(visitedAgents).toEqual(['sess-1', 'sess-2', 'sess-3', 'sess-4']);
	});

	it('chain prompts on agent.inputPrompt round-trip onto the same field', () => {
		// IMPORTANT: chain prompts in this model live on the TARGET agent's
		// `inputPrompt` field, NOT on the edge between agents. `pipelineToYaml`
		// only reads `edge.prompt` for trigger→agent edges (fan-out path);
		// for chain (agent→agent) edges, it reads the target's `inputPrompt`.
		// Setting `edge.prompt` on a chain edge silently drops the value.
		// This test guards the supported path: input prompts on agent nodes.
		const t1 = trigger('t1', 'time.heartbeat', { interval_minutes: 5 });
		const a1 = agent('a1', 'sess-1', 'A1');
		const a2: PipelineNode = {
			...agent('a2', 'sess-2', 'A2'),
			data: {
				...(agent('a2', 'sess-2', 'A2').data as AgentNodeData),
				inputPrompt: 'follow up with a2',
			},
		};

		const pipelines = [
			pipeline(
				'Prompted',
				'#06b6d4',
				[t1, a1, a2],
				[edge('e1', 't1', 'a1', { prompt: 'kick off' }), edge('e2', 'a1', 'a2')]
			),
		];
		const sessions: PipelineSession[] = [
			{ id: 'sess-1', name: 'A1', toolType: 'claude-code' },
			{ id: 'sess-2', name: 'A2', toolType: 'claude-code' },
		];

		const [reconstructed] = roundTrip(pipelines, sessions);
		const a2Node = reconstructed.nodes.find(
			(n) => n.type === 'agent' && (n.data as AgentNodeData).sessionId === 'sess-2'
		);
		expect(a2Node).toBeDefined();
		// The downstream agent's input prompt survives the round-trip. The
		// reconstructor strips an auto-injected `{{CUE_SOURCE_OUTPUT}}\n\n`
		// prefix; the user-typed body must remain.
		expect((a2Node!.data as AgentNodeData).inputPrompt).toContain('follow up with a2');
	});
});

// ─── Shape: trigger event configs round-trip exactly ─────────────────────────

describe('round-trip: trigger event configs survive serialization', () => {
	function getReconstructedTriggerConfig(
		eventType: CueEventType,
		config: TriggerNodeData['config']
	): TriggerNodeData {
		const t1 = trigger('t1', eventType, config);
		const a1 = agent('a1', 'sess-a', 'Alpha');
		const pipelines = [
			pipeline('Trig', '#06b6d4', [t1, a1], [edge('e1', 't1', 'a1', { prompt: 'work' })]),
		];
		const sessions: PipelineSession[] = [{ id: 'sess-a', name: 'Alpha', toolType: 'claude-code' }];

		const [reconstructed] = roundTrip(pipelines, sessions);
		const triggerNode = reconstructed.nodes.find((n) => n.type === 'trigger')!;
		return triggerNode.data as TriggerNodeData;
	}

	it('time.heartbeat preserves interval_minutes', () => {
		const data = getReconstructedTriggerConfig('time.heartbeat', { interval_minutes: 17 });
		expect(data.eventType).toBe('time.heartbeat');
		expect(data.config.interval_minutes).toBe(17);
	});

	it('time.scheduled preserves schedule_times AND schedule_days', () => {
		const data = getReconstructedTriggerConfig('time.scheduled', {
			schedule_times: ['09:00', '17:30'],
			schedule_days: ['mon', 'wed', 'fri'],
		});
		expect(data.eventType).toBe('time.scheduled');
		expect(data.config.schedule_times).toEqual(['09:00', '17:30']);
		expect(data.config.schedule_days).toEqual(['mon', 'wed', 'fri']);
	});

	it('file.changed preserves watch and filter', () => {
		const data = getReconstructedTriggerConfig('file.changed', {
			watch: 'src/**/*.ts',
			filter: { extension: 'ts' },
		});
		expect(data.eventType).toBe('file.changed');
		expect(data.config.watch).toBe('src/**/*.ts');
		expect(data.config.filter).toEqual({ extension: 'ts' });
	});

	it('system.wake preserves min_sleep_minutes and agent.idle preserves idle_minutes', () => {
		const wake = getReconstructedTriggerConfig('system.wake', { min_sleep_minutes: 60 });
		expect(wake.eventType).toBe('system.wake');
		expect(wake.config.min_sleep_minutes).toBe(60);
		const idle = getReconstructedTriggerConfig('agent.idle', { idle_minutes: 5 });
		expect(idle.eventType).toBe('agent.idle');
		expect(idle.config.idle_minutes).toBe(5);
	});

	it('presence.return preserves away_minutes and settle_minutes', () => {
		const data = getReconstructedTriggerConfig('presence.return', {
			away_minutes: 30,
			settle_minutes: 5,
		});
		expect(data.eventType).toBe('presence.return');
		expect(data.config.away_minutes).toBe(30);
		expect(data.config.settle_minutes).toBe(5);
	});

	it('presence.leave preserves away_minutes and never writes settle_minutes', () => {
		const data = getReconstructedTriggerConfig('presence.leave', {
			away_minutes: 15,
			settle_minutes: 5,
		});
		expect(data.eventType).toBe('presence.leave');
		expect(data.config.away_minutes).toBe(15);
		expect(data.config.settle_minutes).toBeUndefined();
	});

	it.each(['power.battery', 'power.ac'] as const)('%s keeps its event', (eventType) => {
		expect(getReconstructedTriggerConfig(eventType, {}).eventType).toBe(eventType);
	});

	it('github.pull_request preserves repo and poll_minutes', () => {
		const data = getReconstructedTriggerConfig('github.pull_request', {
			repo: 'org/repo',
			poll_minutes: 15,
		});
		expect(data.eventType).toBe('github.pull_request');
		expect(data.config.repo).toBe('org/repo');
		expect(data.config.poll_minutes).toBe(15);
	});

	it('github.pull_request preserves retrigger_on_comments + max_notifications', () => {
		const data = getReconstructedTriggerConfig('github.pull_request', {
			repo: 'org/repo',
			poll_minutes: 5,
			retrigger_on_comments: true,
			max_notifications: 100,
		});
		expect(data.config.retrigger_on_comments).toBe(true);
		expect(data.config.max_notifications).toBe(100);
	});

	it('github.issue preserves retrigger_on_comments with default cap (max omitted)', () => {
		const data = getReconstructedTriggerConfig('github.issue', {
			repo: 'org/repo',
			poll_minutes: 10,
			retrigger_on_comments: true,
		});
		expect(data.config.retrigger_on_comments).toBe(true);
		// max_notifications absent in YAML = use the default at runtime,
		// so the reconstructed config also leaves it undefined.
		expect(data.config.max_notifications).toBeUndefined();
	});

	it('github.pull_request keeps its webhook block through a save', () => {
		const data = getReconstructedTriggerConfig('github.pull_request', {
			repo: 'org/repo',
			webhook_path: 'gh-prs',
			webhook_secret_env: 'GH_WEBHOOK_SECRET',
		});
		expect(data.config.webhook_path).toBe('gh-prs');
		expect(data.config.webhook_secret_env).toBe('GH_WEBHOOK_SECRET');
	});

	it('github.label keeps its webhook block, including a custom signature header', () => {
		const data = getReconstructedTriggerConfig('github.label', {
			repo: 'org/repo',
			gh_labels: ['needs-review'],
			webhook_secret_env: 'GH_WEBHOOK_SECRET',
			webhook_signature_header: 'X-Hub-Signature-256',
		});
		expect(data.config.webhook_secret_env).toBe('GH_WEBHOOK_SECRET');
		expect(data.config.webhook_signature_header).toBe('X-Hub-Signature-256');
	});

	it('github.issue without webhook settings writes no webhook block', () => {
		const data = getReconstructedTriggerConfig('github.issue', { repo: 'org/repo' });
		expect(data.config.webhook_path).toBeUndefined();
		expect(data.config.webhook_secret_env).toBeUndefined();
	});

	it('github.pull_request preserves max_notifications=0 (unlimited sentinel)', () => {
		const data = getReconstructedTriggerConfig('github.pull_request', {
			repo: 'org/repo',
			retrigger_on_comments: true,
			max_notifications: 0,
		});
		expect(data.config.max_notifications).toBe(0);
	});

	it('github.pull_request omits retrigger fields when toggle is off', () => {
		const data = getReconstructedTriggerConfig('github.pull_request', {
			repo: 'org/repo',
		});
		expect(data.config.retrigger_on_comments).toBeUndefined();
		expect(data.config.max_notifications).toBeUndefined();
	});

	it('preserves gate and gate_on_unavailable on any event type', () => {
		for (const [eventType, config] of [
			['github.issue', { repo: 'org/repo' }],
			['file.changed', { watch: 'src/**/*.ts' }],
			['time.heartbeat', { interval_minutes: 5 }],
		] as Array<[CueEventType, TriggerNodeData['config']]>) {
			const data = getReconstructedTriggerConfig(eventType, {
				...config,
				gate: 'the change touches the public API',
				gate_on_unavailable: 'skip',
			});
			expect(data.config.gate).toBe('the change touches the public API');
			expect(data.config.gate_on_unavailable).toBe('skip');
		}
	});

	it('omits the gate fields when the trigger has no gate', () => {
		const data = getReconstructedTriggerConfig('github.issue', { repo: 'org/repo' });
		expect(data.config.gate).toBeUndefined();
		expect(data.config.gate_on_unavailable).toBeUndefined();
	});

	it('does not write a gate policy without a gate', () => {
		const t1 = trigger('t1', 'github.issue', { repo: 'org/repo', gate_on_unavailable: 'skip' });
		const a1 = agent('a1', 'sess-a', 'Alpha');
		const { yaml: yamlStr } = pipelinesToYaml([
			pipeline('Trig', '#06b6d4', [t1, a1], [edge('e1', 't1', 'a1', { prompt: 'work' })]),
		]);
		expect(yamlStr).not.toContain('gate');
	});

	it('gates every branch of a fan-out and keeps them one trigger node', () => {
		const t1 = trigger('t1', 'github.issue', {
			repo: 'org/repo',
			gate: 'the comment reports a bug',
		});
		const a1 = agent('a1', 'sess-a', 'Alpha');
		const a2 = agent('a2', 'sess-b', 'Bravo');
		const pipelines = [
			pipeline(
				'Fan',
				'#06b6d4',
				[t1, a1, a2],
				[edge('e1', 't1', 'a1', { prompt: 'one' }), edge('e2', 't1', 'a2', { prompt: 'two' })]
			),
		];
		const sessions: PipelineSession[] = [
			{ id: 'sess-a', name: 'Alpha', toolType: 'claude-code' },
			{ id: 'sess-b', name: 'Bravo', toolType: 'claude-code' },
		];

		const { yaml: yamlStr } = pipelinesToYaml(pipelines);
		const parsed = yaml.load(yamlStr) as { subscriptions: Array<Record<string, unknown>> };
		const triggerSubs = parsed.subscriptions.filter((s) => s.event === 'github.issue');
		expect(triggerSubs.length).toBeGreaterThan(0);
		for (const sub of triggerSubs) expect(sub.gate).toBe('the comment reports a bug');

		const [reconstructed] = roundTrip(pipelines, sessions);
		const triggerNodes = reconstructed.nodes.filter((n) => n.type === 'trigger');
		expect(triggerNodes).toHaveLength(1);
		expect((triggerNodes[0].data as TriggerNodeData).config.gate).toBe('the comment reports a bug');
	});

	it('preserves on_battery, and leaves it out when the trigger follows the setting', () => {
		const held = getReconstructedTriggerConfig('time.heartbeat', {
			interval_minutes: 30,
			on_battery: 'hold',
		});
		expect(held.config.on_battery).toBe('hold');
		const plain = getReconstructedTriggerConfig('time.heartbeat', { interval_minutes: 30 });
		expect(plain.config).not.toHaveProperty('on_battery', 'hold');
		expect(plain.config.on_battery).toBeUndefined();
	});

	it('preserves screen_injection and injection_threshold', () => {
		const on = getReconstructedTriggerConfig('github.issue', {
			repo: 'org/repo',
			screen_injection: true,
			injection_threshold: 0.6,
		});
		expect(on.config.screen_injection).toBe(true);
		expect(on.config.injection_threshold).toBe(0.6);

		// `false` is a setting, not an absence: it has to survive the trip.
		const off = getReconstructedTriggerConfig('github.issue', {
			repo: 'org/repo',
			screen_injection: false,
		});
		expect(off.config.screen_injection).toBe(false);
	});

	it('omits the injection screen fields when the trigger leaves the default', () => {
		const data = getReconstructedTriggerConfig('github.issue', { repo: 'org/repo' });
		expect(data.config.screen_injection).toBeUndefined();
		expect(data.config.injection_threshold).toBeUndefined();

		const t1 = trigger('t1', 'github.issue', { repo: 'org/repo' });
		const a1 = agent('a1', 'sess-a', 'Alpha');
		const { yaml: yamlStr } = pipelinesToYaml([
			pipeline('Trig', '#06b6d4', [t1, a1], [edge('e1', 't1', 'a1', { prompt: 'work' })]),
		]);
		expect(yamlStr).not.toContain('screen_injection');
		expect(yamlStr).not.toContain('injection_threshold');
	});

	it('screens every branch of a fan-out and keeps them one trigger node', () => {
		const t1 = trigger('t1', 'github.issue', { repo: 'org/repo', screen_injection: true });
		const a1 = agent('a1', 'sess-a', 'Alpha');
		const a2 = agent('a2', 'sess-b', 'Bravo');
		const pipelines = [
			pipeline(
				'Fan',
				'#06b6d4',
				[t1, a1, a2],
				[edge('e1', 't1', 'a1', { prompt: 'one' }), edge('e2', 't1', 'a2', { prompt: 'two' })]
			),
		];
		const sessions: PipelineSession[] = [
			{ id: 'sess-a', name: 'Alpha', toolType: 'claude-code' },
			{ id: 'sess-b', name: 'Bravo', toolType: 'claude-code' },
		];

		const { yaml: yamlStr } = pipelinesToYaml(pipelines);
		const parsed = yaml.load(yamlStr) as { subscriptions: Array<Record<string, unknown>> };
		const triggerSubs = parsed.subscriptions.filter((s) => s.event === 'github.issue');
		expect(triggerSubs.length).toBeGreaterThan(0);
		for (const sub of triggerSubs) expect(sub.screen_injection).toBe(true);

		const [reconstructed] = roundTrip(pipelines, sessions);
		const triggerNodes = reconstructed.nodes.filter((n) => n.type === 'trigger');
		expect(triggerNodes).toHaveLength(1);
		expect((triggerNodes[0].data as TriggerNodeData).config.screen_injection).toBe(true);
	});
});

// ─── Shape: double round-trip is a no-op (idempotence) ──────────────────────

describe('round-trip: double round-trip is structurally idempotent', () => {
	it('save → reload → save → reload produces the same structure as one round-trip', () => {
		// Catches drift bugs where one round-trip succeeds but a second
		// pass mutates fields (the kind of bug that only surfaces in the
		// field as "save N times and pipeline starts diverging").
		const t1 = trigger('t1', 'time.heartbeat', { interval_minutes: 5 });
		const a1 = agent('a1', 'sess-a', 'Alpha');
		const a2 = agent('a2', 'sess-b', 'Bravo');

		const pipelines = [
			pipeline(
				'Idem',
				'#06b6d4',
				[t1, a1, a2],
				[edge('e1', 't1', 'a1', { prompt: 'first' }), edge('e2', 'a1', 'a2', { prompt: 'second' })]
			),
		];
		const sessions: PipelineSession[] = [
			{ id: 'sess-a', name: 'Alpha', toolType: 'claude-code' },
			{ id: 'sess-b', name: 'Bravo', toolType: 'claude-code' },
		];

		const r1 = roundTrip(pipelines, sessions);
		const r2 = roundTrip(r1, sessions);

		// Structural equality on (nodeCount, edgeCount, agent membership).
		expect(r2).toHaveLength(r1.length);
		const summarize = (ps: CuePipeline[]) =>
			ps.map((p) => ({
				name: p.name,
				color: p.color,
				agentSessionIds: p.nodes
					.filter((n) => n.type === 'agent')
					.map((n) => (n.data as AgentNodeData).sessionId)
					.sort(),
				edgeCount: p.edges.length,
			}));
		expect(summarize(r2)).toEqual(summarize(r1));
	});
});

// ─── Shape: trigger → command → agent (same session) ─────────────────────────
//
// Bug repro for the gist at https://gist.github.com/chr1syy/e68627975a064c28cf3e7d5fd4c7043b:
// when the user builds Trigger (app.startup) → Command (shell, owner=Claude) →
// Agent (Claude) and saves, reload must reconstruct three distinct nodes. The
// historical failure mode collapsed the command + agent (which share an owning
// session) into a single agent - yielding `agent (1) → agent (2)` after reload.
// Both code paths through this topology must work: with explicit nodeKeys
// (the editor's drag-drop path) and without (hand-written cue.yaml).

describe('round-trip: trigger → command → agent shape', () => {
	function command(
		id: string,
		name: string,
		owningSessionId: string,
		owningSessionName: string,
		shell: string,
		nodeKey?: string
	): PipelineNode {
		return {
			id,
			type: 'command',
			position: { x: 400, y: 0 },
			data: {
				name,
				mode: 'shell',
				shell,
				owningSessionId,
				owningSessionName,
				...(nodeKey ? { nodeKey } : {}),
			} as CommandNodeData,
		};
	}

	function agentWithKey(
		id: string,
		sessionId: string,
		sessionName: string,
		nodeKey: string,
		inputPrompt?: string
	): PipelineNode {
		return {
			id,
			type: 'agent',
			position: { x: 800, y: 0 },
			data: {
				sessionId,
				sessionName,
				toolType: 'claude-code',
				nodeKey,
				...(inputPrompt ? { inputPrompt } : {}),
			} as AgentNodeData,
		};
	}

	it('preserves all three nodes when command and agent share an owning session (with nodeKeys)', () => {
		const t1 = trigger('t1', 'time.heartbeat', { interval_minutes: 5 });
		const cmd = command(
			'cmd1',
			'Mail Ingest',
			'sess-claude',
			'Claude',
			'python ingest.py',
			'cmd-key-1'
		);
		const a1 = agentWithKey('a1', 'sess-claude', 'Claude', 'agent-key-1', 'synthesize');

		const pipelines = [
			pipeline(
				'MailIngest',
				'#06b6d4',
				[t1, cmd, a1],
				[edge('e1', 't1', 'cmd1'), edge('e2', 'cmd1', 'a1')]
			),
		];
		const sessions: PipelineSession[] = [
			{ id: 'sess-claude', name: 'Claude', toolType: 'claude-code' },
		];

		const [reconstructed] = roundTrip(pipelines, sessions);

		const triggers = reconstructed.nodes.filter((n) => n.type === 'trigger');
		const commands = reconstructed.nodes.filter((n) => n.type === 'command');
		const agents = reconstructed.nodes.filter((n) => n.type === 'agent');

		expect(triggers).toHaveLength(1);
		expect(commands).toHaveLength(1);
		expect(agents).toHaveLength(1);

		// Edge topology: trigger → command → agent (NOT agent → agent).
		const triggerOut = reconstructed.edges.filter((e) => e.source === triggers[0].id);
		expect(triggerOut).toHaveLength(1);
		expect(triggerOut[0].target).toBe(commands[0].id);

		const commandOut = reconstructed.edges.filter((e) => e.source === commands[0].id);
		expect(commandOut).toHaveLength(1);
		expect(commandOut[0].target).toBe(agents[0].id);
	});

	it('preserves topology even when command and agent lack nodeKeys (legacy YAML)', () => {
		// Pre-9ab11ce02 YAML and hand-written YAML will not have nodeKeys.
		// The legacy dedup-by-sessionName path must still produce a distinct
		// command and agent - they have different node types so the agent
		// dedup loop should skip the command.
		const t1 = trigger('t1', 'time.heartbeat', { interval_minutes: 5 });
		const cmd = command('cmd1', 'Mail Ingest', 'sess-claude', 'Claude', 'python ingest.py');
		const a1: PipelineNode = {
			id: 'a1',
			type: 'agent',
			position: { x: 800, y: 0 },
			data: {
				sessionId: 'sess-claude',
				sessionName: 'Claude',
				toolType: 'claude-code',
				inputPrompt: 'synthesize',
			} as AgentNodeData,
		};

		const pipelines = [
			pipeline(
				'MailIngest',
				'#06b6d4',
				[t1, cmd, a1],
				[edge('e1', 't1', 'cmd1'), edge('e2', 'cmd1', 'a1')]
			),
		];
		const sessions: PipelineSession[] = [
			{ id: 'sess-claude', name: 'Claude', toolType: 'claude-code' },
		];

		const [reconstructed] = roundTrip(pipelines, sessions);

		const triggers = reconstructed.nodes.filter((n) => n.type === 'trigger');
		const commands = reconstructed.nodes.filter((n) => n.type === 'command');
		const agents = reconstructed.nodes.filter((n) => n.type === 'agent');

		expect(triggers).toHaveLength(1);
		expect(commands).toHaveLength(1);
		expect(agents).toHaveLength(1);

		// Edge topology: trigger → command → agent (NOT agent → agent).
		const triggerOut = reconstructed.edges.filter((e) => e.source === triggers[0].id);
		expect(triggerOut).toHaveLength(1);
		expect(triggerOut[0].target).toBe(commands[0].id);

		const commandOut = reconstructed.edges.filter((e) => e.source === commands[0].id);
		expect(commandOut).toHaveLength(1);
		expect(commandOut[0].target).toBe(agents[0].id);
	});
});

// ─── Shape: `action: notify` + the one-shot task pair ────────────────────────

/**
 * `maestro-cli cue schedule` with BOTH a prompt and a notify emits a matched
 * pair of subscriptions (`<task>-prompt` / `<task>-notify`) that share one
 * event, one instant, one agent, and one label. `triggerGroupKey` therefore
 * collapses them onto ONE visual trigger with TWO outgoing edges to the same
 * agent - the only shape in the editor where that happens.
 *
 * Three independent ways that pair used to be destroyed by a graph save:
 *   1. `action: notify` and the `notify` block had no serializer, so the
 *      toast came back as a prompt-less `action: prompt` sub.
 *   2. `fire_at` had no round-trip at all, stranding the one-shot with no
 *      instant to fire at.
 *   3. Two edges onto one node fell into the `fan_out` path and emitted a
 *      duplicated session name.
 *
 * On top of that, the notify edge carries no prompt (by design - see
 * `cue-config-validator.ts`), which `validatePipelines` used to report as
 * "agent is missing a prompt". That error aborted the save for EVERY
 * pipeline in the editor, so the pair survived only because nothing could
 * be saved at all.
 */
describe('round-trip: action notify and one-shot timing', () => {
	const ONE_SHOT = '2026-11-09T15:00:00.000Z';

	function scheduledTaskPair(): { pipelines: CuePipeline[]; sessions: PipelineSession[] } {
		const t1 = trigger('t1', 'time.once', { fire_at: ONE_SHOT });
		(t1.data as TriggerNodeData).customLabel = 'Renew the token';
		const a1 = agent('a1', 'sess-web', 'RunMaestro.ai');

		return {
			pipelines: [
				pipeline(
					'Maintenance',
					'#f97316',
					[t1, a1],
					[
						edge('e1', 't1', 'a1', {
							subscriptionName: 'renew-prompt',
							prompt: 'Renew the origin trial token.',
						}),
						edge('e2', 't1', 'a1', {
							subscriptionName: 'renew-notify',
							notify: { message: 'Token expires Nov 17.', sticky: true },
						}),
					]
				),
			],
			sessions: [{ id: 'sess-web', name: 'RunMaestro.ai', toolType: 'claude-code' }],
		};
	}

	it('emits a notify sub and a prompt sub rather than a duplicated fan_out', () => {
		const { pipelines } = scheduledTaskPair();
		const { yaml: yamlStr } = pipelinesToYaml(pipelines);
		const parsed = yaml.load(yamlStr) as { subscriptions: Array<Record<string, unknown>> };

		expect(parsed.subscriptions).toHaveLength(2);
		// `fan_out` cannot carry a notify target and would have listed the one
		// agent twice; per-branch emission is the only correct shape here.
		for (const sub of parsed.subscriptions) {
			expect(sub.fan_out).toBeUndefined();
		}

		const notifySub = parsed.subscriptions.find((s) => s.action === 'notify')!;
		expect(notifySub).toBeDefined();
		expect(notifySub.notify).toEqual({ message: 'Token expires Nov 17.', sticky: true });
		// A notify sub has no prompt to externalize - an emitted `prompt_file`
		// would leave an orphan .md on disk that the loader never reads.
		expect(notifySub.prompt_file).toBeUndefined();

		const promptSub = parsed.subscriptions.find((s) => s.action !== 'notify')!;
		expect(promptSub.notify).toBeUndefined();
		expect(promptSub.prompt_file).toBeDefined();
	});

	it('preserves both subscription names so the -prompt/-notify pairing survives', () => {
		const { pipelines } = scheduledTaskPair();
		const { yaml: yamlStr } = pipelinesToYaml(pipelines);
		const parsed = yaml.load(yamlStr) as { subscriptions: Array<Record<string, unknown>> };

		expect(parsed.subscriptions.map((s) => s.name).sort()).toEqual([
			'renew-notify',
			'renew-prompt',
		]);
	});

	it('preserves fire_at on every emitted one-shot sub', () => {
		const { pipelines } = scheduledTaskPair();
		const { yaml: yamlStr } = pipelinesToYaml(pipelines);
		const parsed = yaml.load(yamlStr) as { subscriptions: Array<Record<string, unknown>> };

		// Both branch subs re-arm independently with the engine, so both must
		// carry the instant - one without it can never fire.
		for (const sub of parsed.subscriptions) {
			expect(sub.event).toBe('time.once');
			expect(sub.fire_at).toBe(ONE_SHOT);
		}
	});

	it('reconstructs one trigger with a prompt edge and a notify edge', () => {
		const { pipelines, sessions } = scheduledTaskPair();
		const [reconstructed] = roundTrip(pipelines, sessions);

		const triggers = reconstructed.nodes.filter((n) => n.type === 'trigger');
		const agents = reconstructed.nodes.filter((n) => n.type === 'agent');
		expect(triggers).toHaveLength(1);
		// Both subs point at the same agent; they must NOT read back as the
		// user having dragged that agent onto the canvas twice.
		expect(agents).toHaveLength(1);
		expect((triggers[0].data as TriggerNodeData).config.fire_at).toBe(ONE_SHOT);

		const outgoing = reconstructed.edges.filter((e) => e.source === triggers[0].id);
		expect(outgoing).toHaveLength(2);

		const notifyEdge = outgoing.find((e) => e.notify)!;
		expect(notifyEdge).toBeDefined();
		expect(notifyEdge.notify).toEqual({ message: 'Token expires Nov 17.', sticky: true });
		// Mutually exclusive: a notify edge carries a toast, never a prompt.
		expect(notifyEdge.prompt).toBeUndefined();
		expect(notifyEdge.subscriptionName).toBe('renew-notify');

		const promptEdge = outgoing.find((e) => !e.notify)!;
		expect(promptEdge.prompt).toBe('Renew the origin trial token.');
		expect(promptEdge.subscriptionName).toBe('renew-prompt');
	});

	it('survives a second save unchanged', () => {
		const { pipelines, sessions } = scheduledTaskPair();
		const once = roundTrip(pipelines, sessions);
		const twice = roundTrip(once, sessions);

		const edgesOf = (p: CuePipeline) => {
			const t = p.nodes.find((n) => n.type === 'trigger')!;
			return p.edges
				.filter((e) => e.source === t.id)
				.map((e) => ({
					subscriptionName: e.subscriptionName,
					prompt: e.prompt,
					notify: e.notify,
				}))
				.sort((a, b) => (a.subscriptionName ?? '').localeCompare(b.subscriptionName ?? ''));
		};

		expect(edgesOf(twice[0])).toEqual(edgesOf(once[0]));
		expect(
			(twice[0].nodes.find((n) => n.type === 'trigger')!.data as TriggerNodeData).config.fire_at
		).toBe(ONE_SHOT);
	});
});

describe('round-trip: authenticated plugin source configuration', () => {
	it('preserves separate source owners and nested opaque config through two saves', () => {
		const sources = [
			{ pluginId: 'com.example.source', topic: 'item.received', config: { source: { id: 'one' } } },
			{ pluginId: 'com.example.source', topic: 'item.received', config: { source: { id: 'two' } } },
		];
		const original = pipeline(
			'PluginSources',
			'#06b6d4',
			[
				trigger('t1', 'plugin.event', { plugin: sources[0] }),
				trigger('t2', 'plugin.event', { plugin: sources[1] }),
				agent('a1', 'sess-a', 'Alpha'),
			],
			[
				edge('e1', 't1', 'a1', { prompt: 'process first source' }),
				edge('e2', 't2', 'a1', { prompt: 'process second source' }),
			]
		);
		const sessions: PipelineSession[] = [{ id: 'sess-a', name: 'Alpha', toolType: 'claude-code' }];
		const first = roundTrip([original], sessions);
		const second = roundTrip(first, sessions);
		const restored = second[0].nodes
			.filter((node) => node.type === 'trigger')
			.map((node) => (node.data as TriggerNodeData).config.plugin);
		expect(restored).toHaveLength(2);
		expect(restored).toEqual(expect.arrayContaining(sources));
	});
});
