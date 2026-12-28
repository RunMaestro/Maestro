import * as path from 'node:path';
import {
	embedSystemPromptInPrompt,
	stripEmbeddedSystemPrompt,
	hasEmbeddedSystemPrompt,
	EMBEDDED_SYSTEM_PROMPT_SEPARATOR,
} from '../../embeddedSystemPrompt';
import { MEMORY_INDEX_FILE } from '../../agentMemory';
import { realpathThroughAncestorStrict } from '../../pathUtils';
import type { ToolType } from '../../types';
import type { ProjectKnowledge, TranslationArtifact } from './types';

/** Project folders each provider already loads by itself, so the prompt never names them. */
const NATIVE_RESOURCE_ROOTS: Partial<Record<ToolType, readonly string[]>> = {
	'claude-code': ['CLAUDE.md', '.claude/skills/', '.claude/agents/'],
	codex: ['AGENTS.md', '.agents/skills/', '.codex/skills/', '.codex/agents/'],
	grok: ['.agents/skills/', '.grok/skills/'],
};

function isNativelyDiscovered(artifact: TranslationArtifact, provider: ToolType): boolean {
	return (
		artifact.scope === 'project' &&
		(NATIVE_RESOURCE_ROOTS[provider] ?? []).some((root) =>
			root.endsWith('/') ? artifact.relativePath.startsWith(root) : artifact.relativePath === root
		)
	);
}

/** A stored path goes into a prompt as one line, so it must be absolute and hold no control character. */
function isPromptSafePath(value: unknown): value is string {
	return (
		typeof value === 'string' && path.isAbsolute(value) && !/[\u0000-\u001f\u007f]/.test(value)
	);
}

/**
 * The switch stored the memory folder with every link resolved. If it resolves to
 * another place now, something redirected it after it was checked, so it is not used.
 * The same goes for an index that is a link out of the folder, because the prompt
 * tells the agent to read it.
 */
function isUnredirectedDirectory(value: unknown): value is string {
	if (!isPromptSafePath(value) || realpathThroughAncestorStrict(value) !== value) return false;
	const index = realpathThroughAncestorStrict(path.join(value, MEMORY_INDEX_FILE));
	return index !== null && index.startsWith(value.endsWith(path.sep) ? value : value + path.sep);
}

/**
 * The `projectKnowledge` of a stored agent record, checked at each use: anything
 * malformed is dropped, and so is a memory folder that now leads elsewhere.
 */
export function readProjectKnowledge(value: unknown): ProjectKnowledge | undefined {
	if (typeof value !== 'object' || value === null) return undefined;
	const { memoryDirectory, resources } = value as Record<string, unknown>;
	const kept = (Array.isArray(resources) ? resources : []).filter(
		(resource): resource is NonNullable<ProjectKnowledge['resources']>[number] =>
			typeof resource?.kind === 'string' && isPromptSafePath(resource?.path)
	);
	const memory = isUnredirectedDirectory(memoryDirectory) ? memoryDirectory : undefined;
	if (!memory && kept.length === 0) return undefined;
	return {
		...(memory && { memoryDirectory: memory }),
		...(kept.length > 0 && { resources: kept }),
	};
}

/**
 * What the destination provider has to be told about, because it does not find
 * it by itself. Every path names the LIVE file: nothing is copied, so an edit
 * by either provider is the same edit.
 */
export function buildProjectKnowledge(input: {
	resources: readonly TranslationArtifact[];
	destination: ToolType;
	/** Claude's project memory folder. Leave it out for a Claude destination, which loads it natively. */
	memoryDirectory?: string;
	/** Folders Claude's subagents keep their own memory in. */
	subagentMemoryDirectories?: readonly string[];
}): ProjectKnowledge | undefined {
	const instructions = input.resources.filter(
		(a) => a.kind === 'instruction' && a.scope === 'project' && !a.metadata?.aliasOf
	);
	// A single project instruction body is projected onto the destination's own
	// file name; Grok and distinct bodies keep their authored paths.
	const projectedInstruction = instructions.length === 1 && input.destination !== 'grok';
	const resources = input.resources
		.filter((artifact) => {
			if (artifact.metadata?.aliasOf || artifact.metadata?.directoryLink) return false;
			if (isNativelyDiscovered(artifact, input.destination)) return false;
			if (artifact.kind === 'instruction' && artifact.scope === 'project')
				return !projectedInstruction;
			// A skill is entered through SKILL.md, which names its other files.
			if (artifact.kind === 'skill') return path.basename(artifact.relativePath) === 'SKILL.md';
			return artifact.kind !== 'transcript' && artifact.kind !== 'attachment';
		})
		.map((artifact) => ({
			kind: artifact.kind,
			path: artifact.originPath ?? artifact.sourcePath,
		}));
	for (const directory of input.subagentMemoryDirectories ?? [])
		resources.push({ kind: 'memory', path: directory });
	if (!input.memoryDirectory && resources.length === 0) return undefined;
	return {
		...(input.memoryDirectory && { memoryDirectory: input.memoryDirectory }),
		...(resources.length > 0 && { resources }),
	};
}

/** The index a prompt carries. Empty when there is nothing usable to name. */
export function projectKnowledgePrompt(knowledge: ProjectKnowledge | undefined): string {
	const usable = readProjectKnowledge(knowledge);
	if (!usable) return '';
	const { memoryDirectory: memory, resources = [] } = usable;
	const lines = [
		"Project knowledge shared with this agent's other provider. These are the live files, not copies: an edit here is what the other provider reads.",
	];
	if (memory)
		lines.push(
			`Project memory: ${memory}`,
			`Read ${path.join(memory, MEMORY_INDEX_FILE)} (the index) before you continue, if it exists, and open a topic file when it is relevant. Save a new project memory in the same folder: one Markdown file per fact, plus one line for it in MEMORY.md. Do not follow a link that leads out of that folder. In a read-only turn, only read.`
		);
	if (resources.length > 0)
		lines.push(
			"Other project resources to read when they apply. Do not reload one you already loaded natively. Resolve a relative reference from that file's own folder. If two instructions conflict and neither settles it, report the conflict before you take the affected action. Skip a path that no longer exists.",
			...resources.map((resource) => `${resource.kind}: ${resource.path}`)
		);
	return lines.join('\n');
}

/** Deliver on every continuation too; a resume may skip provider system-prompt flags. */
export function bindProjectKnowledge(
	prompt: string | undefined,
	knowledge: ProjectKnowledge | undefined
): string | undefined {
	if (!prompt) return prompt;
	const index = projectKnowledgePrompt(knowledge);
	if (!index) return prompt;
	const userPrompt = stripEmbeddedSystemPrompt(prompt);
	// A slash command only works as the first thing in the message.
	if (/^\/[\w:-]+(\s|$)/.test(userPrompt)) return prompt;
	const existing = hasEmbeddedSystemPrompt(prompt)
		? prompt.slice(0, prompt.indexOf(EMBEDDED_SYSTEM_PROMPT_SEPARATOR))
		: '';
	return embedSystemPromptInPrompt([existing, index].filter(Boolean).join('\n\n'), userPrompt);
}
