import * as path from 'node:path';
import {
	embedSystemPromptInPrompt,
	stripEmbeddedSystemPrompt,
	hasEmbeddedSystemPrompt,
	EMBEDDED_SYSTEM_PROMPT_SEPARATOR,
} from '../../embeddedSystemPrompt';
import { MEMORY_INDEX_FILE } from '../../agentMemory';
import { canonicalJson } from '../../canonicalJson';
import { realpathThroughAncestorStrict } from '../../pathUtils';
import type { SshRemoteConfig, ToolType } from '../../types';
import type { TranslationFs } from './fs-port';
import { translationHash } from './identity';
import { realpathThroughAncestorOn } from './local-fs';
import type { ProjectKnowledge, TranslationArtifact, TranslationIdentity } from './types';

/** Project folders each provider already loads by itself, so the prompt never names them. */
const NATIVE_RESOURCE_ROOTS: Partial<Record<ToolType, readonly string[]>> = {
	'claude-code': ['CLAUDE.md', '.claude/skills/', '.claude/agents/'],
	codex: ['AGENTS.md', '.agents/skills/', '.codex/skills/', '.codex/agents/'],
	grok: ['.agents/skills/', '.grok/skills/'],
	// OpenCode reads CLAUDE.md too, but only in a project without AGENTS.md.
	opencode: ['AGENTS.md', '.opencode/skills/', '.claude/skills/', '.agents/skills/'],
	antigravity: ['AGENTS.md', '.agents/skills/'],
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
function isPromptSafePath(
	value: unknown,
	paths: Pick<path.PlatformPath, 'isAbsolute'> = path
): value is string {
	return (
		typeof value === 'string' && paths.isAbsolute(value) && !/[\u0000-\u001f\u007f]/.test(value)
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
	return isInsideFolder(
		realpathThroughAncestorStrict(path.join(value, MEMORY_INDEX_FILE)),
		value,
		path.sep
	);
}

function isInsideFolder(file: string | null, folder: string, separator: string): boolean {
	return file !== null && file.startsWith(folder.endsWith(separator) ? folder : folder + separator);
}

/** The hash a conversion stores as `ProjectKnowledge.remoteHost` for this SSH remote. */
export function projectKnowledgeHost(remote: SshRemoteConfig): string {
	return translationHash(canonicalJson(remote));
}

/**
 * The `projectKnowledge` of a stored agent record, checked at each use: anything
 * malformed is dropped, and so is a memory folder that now leads elsewhere. For
 * paths on an SSH host only their form is checked here, because this machine
 * cannot follow them: {@link bindRemoteProjectKnowledge} checks them on the host.
 */
export function readProjectKnowledge(value: unknown): ProjectKnowledge | undefined {
	if (typeof value !== 'object' || value === null) return undefined;
	const { memoryDirectory, resources, remoteHost } = value as Record<string, unknown>;
	const remote = remoteHost !== undefined;
	if (remote && (typeof remoteHost !== 'string' || !/^[a-f0-9]{64}$/.test(remoteHost)))
		return undefined;
	const paths = remote ? path.posix : path;
	const kept = (Array.isArray(resources) ? resources : []).filter(
		(resource): resource is NonNullable<ProjectKnowledge['resources']>[number] =>
			typeof resource?.kind === 'string' && isPromptSafePath(resource?.path, paths)
	);
	const usable = remote
		? isPromptSafePath(memoryDirectory, paths)
		: isUnredirectedDirectory(memoryDirectory);
	const memory = usable ? (memoryDirectory as string) : undefined;
	if (!memory && kept.length === 0) return undefined;
	return {
		...(remote && { remoteHost: remoteHost as string }),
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
	/** Set when the files are on an SSH host: see `ProjectKnowledge.remoteHost`. */
	remoteHost?: string;
	/** This switch also wrote native project files, with the user's consent for the repository. */
	projectResourcesIntoRepo?: boolean;
}): ProjectKnowledge | undefined {
	const instructions = input.resources.filter(
		(a) => a.kind === 'instruction' && a.scope === 'project'
	);
	const bodies = new Set(instructions.map((a) => a.sha256));
	// Bodies the destination loads by itself: its own file name, a link or copy of the same text
	// under that name, OpenCode's CLAUDE.md fallback, or the one file this switch installed for it.
	const loadedBodies = new Set(
		instructions
			.filter(
				(a) =>
					isNativelyDiscovered(a, input.destination) ||
					(input.projectResourcesIntoRepo && bodies.size === 1 && input.destination !== 'grok') ||
					(input.destination === 'opencode' &&
						!instructions.some((other) => other.relativePath === 'AGENTS.md'))
			)
			.map((a) => a.sha256)
	);
	const resources = input.resources
		.filter((artifact) => {
			if (artifact.metadata?.aliasOf || artifact.metadata?.directoryLink) return false;
			if (isNativelyDiscovered(artifact, input.destination)) return false;
			if (artifact.kind === 'instruction' && artifact.scope === 'project')
				return !loadedBodies.has(artifact.sha256);
			// A skill is entered through SKILL.md, which names its other files.
			if (artifact.kind === 'skill')
				return path.posix.basename(artifact.relativePath) === 'SKILL.md';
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
		...(input.remoteHost && { remoteHost: input.remoteHost }),
		...(input.memoryDirectory && { memoryDirectory: input.memoryDirectory }),
		...(resources.length > 0 && { resources }),
	};
}

/**
 * The index a prompt carries on this machine. Empty when there is nothing usable
 * to name, and for files on an SSH host, which only that host's launch may name.
 */
export function projectKnowledgePrompt(knowledge: ProjectKnowledge | undefined): string {
	const usable = readProjectKnowledge(knowledge);
	return usable && !usable.remoteHost ? knowledgeIndex(usable, path) : '';
}

/** The index of checked knowledge, in the path style of the host its files are on. */
function knowledgeIndex(usable: ProjectKnowledge, paths: path.PlatformPath): string {
	const { memoryDirectory: memory, resources = [] } = usable;
	const lines = [
		"Project knowledge shared with this agent's other provider. These are the live files, not copies: an edit here is what the other provider reads.",
	];
	if (memory)
		lines.push(
			`Project memory: ${memory}`,
			`Read ${paths.join(memory, MEMORY_INDEX_FILE)} (the index) before you continue, if it exists, and open a topic file when it is relevant. Save a new project memory in the same folder: one Markdown file per fact, plus one line for it in MEMORY.md. Do not follow a link that leads out of that folder. In a read-only turn, only read.`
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
	return embedKnowledgeIndex(prompt, projectKnowledgePrompt(knowledge));
}

/**
 * {@link bindProjectKnowledge} for a launch on the SSH host `remote`, which `nativeFs`
 * reaches. The memory folder is checked on that host, with the rule a local launch
 * uses. What cannot be used there is left out and named to `onSkipped`: the turn
 * runs without it, as a local one does.
 */
export async function bindRemoteProjectKnowledge(
	prompt: string | undefined,
	knowledge: ProjectKnowledge | undefined,
	remote: SshRemoteConfig,
	nativeFs: () => Promise<TranslationFs>,
	onSkipped: (reason: string) => void
): Promise<string | undefined> {
	const stored = readProjectKnowledge(knowledge);
	if (!prompt || !stored) return prompt;
	if (stored.remoteHost !== projectKnowledgeHost(remote)) {
		onSkipped('The project knowledge names files on another host.');
		return prompt;
	}
	const { memoryDirectory: memory, ...rest } = stored;
	let usable: ProjectKnowledge = stored;
	if (memory) {
		const host = await nativeFs();
		const [folder, index] = await Promise.all([
			realpathThroughAncestorOn(host, memory),
			realpathThroughAncestorOn(host, path.posix.join(memory, MEMORY_INDEX_FILE)),
		]);
		if (folder !== memory || !isInsideFolder(index, memory, path.posix.sep)) {
			onSkipped('The shared project memory folder now leads to another place.');
			usable = rest;
		}
	}
	if (!usable.memoryDirectory && !usable.resources) return prompt;
	return embedKnowledgeIndex(prompt, knowledgeIndex(usable, path.posix));
}

function embedKnowledgeIndex(prompt: string | undefined, index: string): string | undefined {
	if (!prompt || !index) return prompt;
	const userPrompt = stripEmbeddedSystemPrompt(prompt);
	// A slash command only works as the first thing in the message.
	if (/^\/[\w:-]+(\s|$)/.test(userPrompt)) return prompt;
	const existing = hasEmbeddedSystemPrompt(prompt)
		? prompt.slice(0, prompt.indexOf(EMBEDDED_SYSTEM_PROMPT_SEPARATOR))
		: '';
	return embedSystemPromptInPrompt([existing, index].filter(Boolean).join('\n\n'), userPrompt);
}

/**
 * Where older builds kept the copied knowledge of a switch. Nothing is written
 * there now. A recovery or rollback of one of those operations still has to find it.
 */
export function translationKnowledgeRoot(
	userDataDir: string,
	identity: Pick<TranslationIdentity, 'remoteHost' | 'remoteHome'> = {}
): string {
	if (!identity.remoteHost && !identity.remoteHome)
		return path.join(userDataDir, 'provider-knowledge');
	if (
		!identity.remoteHost ||
		!/^[a-f0-9]{64}$/.test(identity.remoteHost) ||
		typeof identity.remoteHome !== 'string' ||
		!path.posix.isAbsolute(identity.remoteHome) ||
		identity.remoteHome.includes('\0')
	)
		throw new Error('Invalid SSH provider knowledge identity');
	return path.posix.join(identity.remoteHome, '.maestro', 'provider-knowledge');
}

/** Only operation directories under that root, with no redirected descendants. */
export async function assertTranslationKnowledgeDirectory(
	directory: string,
	knowledgeRoot: string,
	nativeFs: TranslationFs
): Promise<void> {
	const paths = nativeFs.paths ?? path;
	const root = paths.resolve(knowledgeRoot);
	const resolved = paths.resolve(directory);
	const parts = paths.relative(root, resolved).split(paths.sep);
	if (
		parts.length !== 2 ||
		!/^[a-f0-9]{64}$/.test(parts[0]) ||
		!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(parts[1])
	)
		throw new Error('Unsafe provider knowledge directory');
	await Promise.all(
		[paths.dirname(resolved), resolved].map(async (candidate) => {
			try {
				if ((await nativeFs.lstat(candidate)).isSymbolicLink())
					throw new Error('Provider knowledge escapes its selected root through a symlink');
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			}
		})
	);
}
