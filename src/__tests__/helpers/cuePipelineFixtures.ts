import { vi } from 'vitest';
import type {
	CuePipeline,
	CuePipelineState,
	PipelineEdge,
	PipelineNode,
} from '../../shared/cue-pipeline-types';

const DEFAULT_TRIGGER_CONFIGS: Record<string, Record<string, unknown>> = {
	'file.changed': { watch: '**/*' },
	'task.pending': { watch: '**/*.md' },
	'time.heartbeat': { interval_minutes: 5 },
	'time.scheduled': { schedule_times: ['09:00'] },
};

export function createPipelineTriggerNode(
	id: string,
	opts: {
		eventType?: string;
		label?: string;
		config?: Record<string, unknown>;
		position?: { x: number; y: number };
	} = {}
): PipelineNode {
	const eventType = opts.eventType ?? 'app.startup';
	return {
		id,
		type: 'trigger',
		position: opts.position ?? { x: 0, y: 0 },
		data: {
			eventType: eventType as any,
			label: opts.label ?? eventType,
			config: opts.config ?? DEFAULT_TRIGGER_CONFIGS[eventType] ?? {},
		},
	};
}

export function createPipelineAgentNode(
	id: string,
	sessionName = 'Agent',
	opts: {
		sessionId?: string;
		toolType?: string;
		inputPrompt?: string;
		outputPrompt?: string;
		includeUpstreamOutput?: boolean;
		position?: { x: number; y: number };
	} = {}
): PipelineNode {
	return {
		id,
		type: 'agent',
		position: opts.position ?? { x: 0, y: 0 },
		data: {
			sessionId: opts.sessionId ?? `session-${sessionName}`,
			sessionName,
			toolType: (opts.toolType ?? 'claude-code') as any,
			inputPrompt: 'inputPrompt' in opts ? opts.inputPrompt : 'Do it',
			...(opts.outputPrompt !== undefined ? { outputPrompt: opts.outputPrompt } : {}),
			...(opts.includeUpstreamOutput !== undefined
				? { includeUpstreamOutput: opts.includeUpstreamOutput }
				: {}),
		},
	};
}

export function createPipelineCommandNode(
	id: string,
	owningSessionName: string,
	shell = 'echo hi'
): PipelineNode {
	return {
		id,
		type: 'command',
		position: { x: 0, y: 0 },
		data: {
			name: id,
			mode: 'shell',
			shell,
			owningSessionId: `session-${owningSessionName}`,
			owningSessionName,
		},
	};
}

export function createPipelineEdge(
	id: string,
	source: string,
	target: string,
	prompt?: string
): PipelineEdge {
	return {
		id,
		source,
		target,
		mode: 'pass',
		...(prompt !== undefined ? { prompt } : {}),
	};
}

export function createCuePipeline(overrides: Partial<CuePipeline> = {}): CuePipeline {
	return {
		id: 'p1',
		name: 'Test Pipeline',
		color: '#06b6d4',
		nodes: [],
		edges: [],
		...overrides,
	};
}

export function createPipelineStateHarness(initial?: Partial<CuePipelineState>) {
	let state: CuePipelineState = {
		pipelines: initial?.pipelines ?? [],
		selectedPipelineId:
			initial?.selectedPipelineId !== undefined
				? initial.selectedPipelineId
				: (initial?.pipelines?.[0]?.id ?? null),
	};
	const setPipelineState = vi.fn((updater: React.SetStateAction<CuePipelineState>) => {
		state =
			typeof updater === 'function'
				? (updater as (prev: CuePipelineState) => CuePipelineState)(state)
				: updater;
	});
	return {
		getState: () => state,
		setState: (next: CuePipelineState) => {
			state = next;
		},
		setPipelineState,
	};
}

/**
 * Shared mock for `pipelinesToYamlByOwnerCwd` used by pipeline hook tests.
 * Walks each pipeline's agent/command nodes, looks up the owner's projectRoot,
 * and emits one `byCwd` entry per distinct projectRoot.
 */
export function createPipelinesToYamlByOwnerCwdMock(yamlContent = 'yaml-content') {
	return vi.fn(
		(
			pipelines: Array<{ nodes: Array<{ type: string; data: Record<string, unknown> }> }>,
			_settings: unknown,
			sessionsById: ReadonlyMap<string, { projectRoot?: string }>
		) => {
			const byCwd = new Map<string, { yaml: string; promptFiles: Map<string, string> }>();
			for (const p of pipelines) {
				for (const n of p.nodes) {
					let sessionId: string | undefined;
					if (n.type === 'agent') sessionId = n.data.sessionId as string | undefined;
					else if (n.type === 'command') sessionId = n.data.owningSessionId as string | undefined;
					if (!sessionId) continue;
					const cwd = sessionsById.get(sessionId)?.projectRoot;
					if (!cwd) continue;
					if (!byCwd.has(cwd)) {
						byCwd.set(cwd, { yaml: yamlContent, promptFiles: new Map() });
					}
				}
			}
			return { byCwd, unresolved: [] as Array<{ subName: string; agentId: string }> };
		}
	);
}
