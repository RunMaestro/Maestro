/**
 * @file groupchat/workflow/plan.ts
 * @description Extraction, validation, and rendering for Group Chat workflow plans.
 */

import { normalizeMentionName } from '../../../group-chat-types';
import { isRecord } from '../../../typeGuards';
import {
	MAX_WORKFLOW_STAGES,
	WORKFLOW_PLAN_FENCE_LANG,
	type GroupChatWorkflowPlan,
	type GroupChatWorkflowStage,
} from '../../../group-chat-workflow-types';

type ParseWorkflowPlanResult = { plan: GroupChatWorkflowPlan } | { error: string };

export type StageDirective = { kind: 'complete' | 'failed'; body: string };

const WORKFLOW_APPROVAL_MAX_LENGTH = 40;
const WORKFLOW_APPROVAL_INTENTS = new Set([
	'go',
	'run it',
	'start',
	'approved',
	'yes go',
	'ship it',
]);
const STAGE_DIRECTIVE_LINE_SOURCE =
	'^[\\t ]*(?:\\*\\*|__)?!stage-(complete|failed)(?:\\*\\*|__)?[\\t ]*\\r?$';

/** Extract the first stage directive and the prose following its line. */
export function extractStageDirective(text: string): StageDirective | null {
	const pattern = new RegExp(STAGE_DIRECTIVE_LINE_SOURCE, 'm');
	const match = pattern.exec(text);
	if (!match) return null;

	return {
		kind: match[1] as StageDirective['kind'],
		body: text.slice(match.index + match[0].length).trim(),
	};
}

/** Remove stage directive lines while preserving the surrounding prose. */
export function stripStageDirectives(text: string): string {
	const pattern = new RegExp(STAGE_DIRECTIVE_LINE_SOURCE, 'gm');
	return text.replace(pattern, '').trim();
}

function nonEmptyString(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

/** Return whether a short user message explicitly approves a pending workflow. */
export function isWorkflowApproval(text: string): boolean {
	const trimmed = text.trim();
	if (/^!go(?:[.!?]+)?$/i.test(trimmed)) return true;
	if (trimmed.length >= WORKFLOW_APPROVAL_MAX_LENGTH) return false;

	const normalized = trimmed
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, ' ')
		.trim()
		.replace(/\s+/g, ' ');
	return WORKFLOW_APPROVAL_INTENTS.has(normalized);
}

/** A `maestro-plan` fenced block: its whole fence, with the JSON body as group 1. */
function workflowPlanFencePattern(flags: string): RegExp {
	return new RegExp(
		'^[\\t ]*```' +
			WORKFLOW_PLAN_FENCE_LANG +
			'[\\t ]*\\r?\\n([\\s\\S]*?)^[\\t ]*```[\\t ]*(?:\\r?$)',
		flags
	);
}

/** Extract the first `maestro-plan` fenced block from Markdown text. */
export function extractWorkflowPlanBlock(text: string): string | null {
	const match = workflowPlanFencePattern('m').exec(text);
	return match ? match[1].trim() : null;
}

/** The text around every `maestro-plan` block, without the blocks: what the chat shows. */
export function stripWorkflowPlanBlock(text: string): string {
	return text.replace(workflowPlanFencePattern('gm'), '').trim();
}

function parseAgents(
	value: unknown,
	stageNumber: number
): { agents: string[] } | { error: string } {
	if (value === undefined) return { agents: [] };
	if (!Array.isArray(value)) {
		return { error: `Stage ${stageNumber} field "agents" must be an array.` };
	}

	const agents: string[] = [];
	for (const agent of value) {
		const name = nonEmptyString(agent);
		if (!name) {
			return { error: `Stage ${stageNumber} agents must all be non-empty strings.` };
		}
		agents.push(normalizeMentionName(name));
	}
	return { agents };
}

function parseAutoRun(
	value: unknown,
	stageNumber: number
): { autoRun?: GroupChatWorkflowStage['autoRun'] } | { error: string } {
	if (value === undefined) return {};
	if (!isRecord(value)) {
		return { error: `Stage ${stageNumber} field "autoRun" must be an object.` };
	}

	const participantName = nonEmptyString(value.participantName);
	if (!participantName) {
		return {
			error: `Stage ${stageNumber} autoRun target must have a non-empty "participantName".`,
		};
	}
	if (value.filename !== undefined && !nonEmptyString(value.filename)) {
		return { error: `Stage ${stageNumber} autoRun "filename" must be a non-empty string.` };
	}

	return {
		autoRun: {
			participantName: normalizeMentionName(participantName),
			...(value.filename === undefined ? {} : { filename: nonEmptyString(value.filename)! }),
		},
	};
}

/** Validate one stage without throwing. `index` is its place in the plan, for the messages. */
export function parseWorkflowStage(
	value: unknown,
	index: number
): { stage: GroupChatWorkflowStage } | { error: string } {
	const stageNumber = index + 1;
	if (!isRecord(value)) return { error: `Stage ${stageNumber} must be an object.` };

	const name = nonEmptyString(value.name);
	if (!name) return { error: `Stage ${stageNumber} must have a non-empty "name".` };

	const instruction = nonEmptyString(value.instruction);
	if (!instruction) {
		return { error: `Stage ${stageNumber} must have a non-empty "instruction".` };
	}

	const parsedAgents = parseAgents(value.agents, stageNumber);
	if ('error' in parsedAgents) return parsedAgents;
	const parsedAutoRun = parseAutoRun(value.autoRun, stageNumber);
	if ('error' in parsedAutoRun) return parsedAutoRun;
	if (parsedAgents.agents.length === 0 && !parsedAutoRun.autoRun) {
		return { error: `Stage ${stageNumber} must have at least one agent or an autoRun target.` };
	}
	if (parsedAgents.agents.length > 0 && parsedAutoRun.autoRun) {
		return { error: `Stage ${stageNumber} cannot combine agents with an autoRun target.` };
	}

	const id = value.id === undefined ? `stage-${stageNumber}` : nonEmptyString(value.id);
	if (!id) return { error: `Stage ${stageNumber} field "id" must be a non-empty string.` };
	if (id === '.' || id === '..' || /[\\/]/.test(id)) {
		return { error: `Stage ${stageNumber} field "id" must be a safe path component.` };
	}
	if (value.mode !== undefined && value.mode !== 'serial' && value.mode !== 'parallel') {
		return { error: `Stage ${stageNumber} field "mode" must be "serial" or "parallel".` };
	}

	const expects = value.expects === undefined ? undefined : nonEmptyString(value.expects);
	if (value.expects !== undefined && !expects) {
		return { error: `Stage ${stageNumber} field "expects" must be a non-empty string.` };
	}

	return {
		stage: {
			id,
			name,
			agents: parsedAgents.agents,
			mode: value.mode === 'parallel' && parsedAgents.agents.length > 1 ? 'parallel' : 'serial',
			instruction,
			...(expects ? { expects } : {}),
			...(parsedAutoRun.autoRun ? { autoRun: parsedAutoRun.autoRun } : {}),
		},
	};
}

/** Parse and validate a JSON workflow plan without throwing. */
export function parseWorkflowPlan(body: string, runId: string): ParseWorkflowPlanResult {
	let value: unknown;
	try {
		value = JSON.parse(body);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return { error: `Workflow plan is not valid JSON: ${detail}` };
	}

	if (!isRecord(value)) return { error: 'Workflow plan must be a JSON object.' };
	if (!Array.isArray(value.stages)) {
		return { error: 'Workflow plan field "stages" must be an array.' };
	}
	if (value.stages.length === 0) return { error: 'Workflow plan must contain at least one stage.' };
	if (value.stages.length > MAX_WORKFLOW_STAGES) {
		return { error: `Workflow plan cannot contain more than ${MAX_WORKFLOW_STAGES} stages.` };
	}

	const title = nonEmptyString(value.title) ?? 'Workflow Plan';
	const notes = value.notes === undefined ? undefined : nonEmptyString(value.notes);
	if (value.notes !== undefined && !notes) {
		return { error: 'Workflow plan field "notes" must be a non-empty string.' };
	}

	const stages: GroupChatWorkflowStage[] = [];
	const stageIds = new Set<string>();
	for (let index = 0; index < value.stages.length; index++) {
		const parsedStage = parseWorkflowStage(value.stages[index], index);
		if ('error' in parsedStage) return parsedStage;
		if (stageIds.has(parsedStage.stage.id)) {
			return { error: `Workflow plan contains duplicate stage ID "${parsedStage.stage.id}".` };
		}
		stageIds.add(parsedStage.stage.id);
		stages.push(parsedStage.stage);
	}

	return {
		plan: {
			runId,
			title,
			createdAt: Date.now(),
			stages,
			...(notes ? { notes } : {}),
		},
	};
}

function escapeMermaidLabel(value: string, fallback: string): string {
	const escaped = value
		.replace(/[\r\n]+/g, ' ')
		.replace(/["'()[\]{}]+/g, '')
		.replace(/\s+/g, ' ')
		.trim();
	return escaped || fallback;
}

function stageAssignees(stage: GroupChatWorkflowStage): string[] {
	const agents = stage.agents.map((agent) => `@${agent}`);
	if (stage.autoRun) agents.push(`!autorun @${stage.autoRun.participantName}`);
	return agents;
}

/**
 * Render a chat-visible stage list and, unless `diagram` is false, a Mermaid
 * flowchart for a validated plan.
 */
export function renderWorkflowPlanSummary(
	plan: GroupChatWorkflowPlan,
	options: { diagram?: boolean } = {}
): string {
	const lines = [`## ${plan.title}`, ''];
	for (let index = 0; index < plan.stages.length; index++) {
		const stage = plan.stages[index];
		const assignees = stageAssignees(stage).join(', ');
		lines.push(`${index + 1}. **${stage.name}** (${assignees})`);
		lines.push(`   Produces: ${stage.expects ?? stage.instruction}`);
	}
	if (options.diagram === false) return lines.join('\n').trimEnd();

	lines.push('', '```mermaid', 'flowchart LR');
	let previousExit: string | null = null;
	for (let index = 0; index < plan.stages.length; index++) {
		const stage = plan.stages[index];
		const stageNode = `stage_${index + 1}`;
		const stageLabel = escapeMermaidLabel(stage.name, `Stage ${index + 1}`);
		lines.push(`\t${stageNode}["${index + 1}. ${stageLabel}"]`);

		if (previousExit) lines.push(`\t${previousExit} --> ${stageNode}`);
		if (stage.mode !== 'parallel') {
			previousExit = stageNode;
			continue;
		}

		const joinNode = `${stageNode}_join`;
		for (let agentIndex = 0; agentIndex < stage.agents.length; agentIndex++) {
			const agentNode = `${stageNode}_agent_${agentIndex + 1}`;
			const agentLabel = escapeMermaidLabel(stage.agents[agentIndex], `Agent ${agentIndex + 1}`);
			lines.push(`\t${agentNode}["@${agentLabel}"]`);
			lines.push(`\t${stageNode} --> ${agentNode}`);
			lines.push(`\t${agentNode} --> ${joinNode}`);
		}
		lines.push(`\t${joinNode}((join))`);
		previousExit = joinNode;
	}
	lines.push('```');

	return lines.join('\n');
}
