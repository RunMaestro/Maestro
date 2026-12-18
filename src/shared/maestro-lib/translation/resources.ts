import { canonicalJson } from '../../canonicalJson';
import { isPathAtOrUnderRoot } from '../../worktreePaths';
import { lenientFrontmatterFields } from '../../frontmatterFields';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import yaml from 'js-yaml';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { translationArtifact, translationHash } from './identity';
import { discoverClaudeMemoryRoot } from './memory';
import type {
	TranslationArtifact,
	TranslationIdentity,
	TranslationLimitation,
	TranslationScope,
} from './types';

export interface TranslationResources {
	artifacts: TranslationArtifact[];
	limitations: TranslationLimitation[];
}

async function resolveResourceRoot(root: string): Promise<string> {
	try {
		return await fs.realpath(root);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		return path.resolve(root);
	}
}

/**
 * A Grok subagent definition is never carried: Grok's agent loader and its
 * frontmatter schema are not in the pinned source (only the user guide names
 * `.grok/agents/`), so a copied file is not a discoverable agent. Blocking when
 * the user selected it, a warning when it merely sits in the project.
 */
export function grokSubagentUnpinned(
	severity: TranslationLimitation['severity'],
	resource: string,
	artifactId?: string
): TranslationLimitation {
	return {
		code: 'subagent-discovery-unpinned',
		severity,
		...(artifactId && { artifactId }),
		message: `${resource}: Grok's subagent definition format and discovery are not pinned, so it is not carried to or from Grok. The source file stays where it is.`,
	};
}

/** Count the `*.md` files under a directory; a missing directory has none. */
async function countMarkdownFiles(directory: string): Promise<number> {
	try {
		return (await fs.readdir(directory, { recursive: true })).filter((name) =>
			name.toLowerCase().endsWith('.md')
		).length;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'ENOENT' || code === 'ENOTDIR') return 0;
		throw error;
	}
}

/**
 * Grok project roots whose loader contract is not pinned. Their files are
 * named in a limitation and never collected: `.grok/rules` is a pinned scan
 * root (compat.rs `rules_dirs`) but the rule file semantics are not, and
 * `.grok/agents` has no pinned loader at all. Nothing is read beyond names.
 */
async function unpinnedGrokProjectResources(projectRoot: string): Promise<TranslationLimitation[]> {
	const limitations: TranslationLimitation[] = [];
	const rules = await countMarkdownFiles(path.join(projectRoot, '.grok', 'rules'));
	if (rules > 0)
		limitations.push({
			code: 'grok-rules-unsupported',
			severity: 'warning',
			message: `${rules} rule file${rules === 1 ? '' : 's'} in .grok/rules ${rules === 1 ? 'is' : 'are'} not carried: Grok's rule loader semantics are not pinned, and no other provider reads that folder. The files stay in the project.`,
		});
	const agents = await countMarkdownFiles(path.join(projectRoot, '.grok', 'agents'));
	if (agents > 0) limitations.push(grokSubagentUnpinned('warning', '.grok/agents'));
	return limitations;
}

/** Capture only project knowledge and explicitly selected resources, never whole provider homes. */
export async function collectTranslationResources(
	identity: TranslationIdentity,
	scope: TranslationScope,
	managedDirectory?: string
): Promise<TranslationResources> {
	const projectRoot = managedDirectory ?? identity.projectRoot;
	const realProjectRoot = await resolveResourceRoot(projectRoot);
	const realAccountRoot = await resolveResourceRoot(identity.accountRoot);
	const artifacts: TranslationArtifact[] = [];
	const limitations: TranslationLimitation[] = [];
	const seen = new Map<string, string>();
	const roots: Array<{
		file: string;
		kind: TranslationArtifact['kind'];
		scope: TranslationArtifact['scope'];
		prefix: string;
		allowedRoot?: string;
	}> = [
		...['CLAUDE.md', 'AGENTS.md'].map((name) => ({
			file: path.join(projectRoot, name),
			kind: 'instruction' as const,
			scope: 'project' as const,
			prefix: name,
		})),
		// `.grok/skills` is one of Grok's always-on skill roots (pinned compat.rs
		// `skill_config_dirs`); `.agents/skills` is the other and is already here.
		...['.claude/skills', '.agents/skills', '.codex/skills', '.grok/skills'].map((name) => ({
			file: path.join(projectRoot, name),
			kind: 'skill' as const,
			scope: 'project' as const,
			prefix: name,
		})),
		...['.claude/agents', '.codex/agents'].map((name) => ({
			file: path.join(projectRoot, name),
			kind: 'subagent' as const,
			scope: 'project' as const,
			prefix: name,
		})),
	];
	if (!managedDirectory) limitations.push(...(await unpinnedGrokProjectResources(projectRoot)));
	for (const name of ['.claude/agent-memory', '.claude/agent-memory-local'])
		roots.push({
			file: path.join(projectRoot, name),
			kind: 'memory',
			scope: 'project',
			prefix: name,
		});
	if (managedDirectory) {
		roots.push({
			file: path.join(managedDirectory, 'memory'),
			kind: 'memory',
			scope: 'project',
			prefix: 'memory',
		});
		for (const [prefix, kind] of [
			['selected-user/skills', 'skill'],
			['selected-user/agents', 'subagent'],
			['selected-user/memories', 'memory'],
		] as const)
			roots.push({
				file: path.join(managedDirectory, prefix),
				kind,
				scope: 'selected-user',
				prefix,
			});
	} else if (identity.provider === 'claude-code') {
		const memory = await discoverClaudeMemoryRoot(
			identity.projectRoot,
			identity.accountRoot,
			identity.memoryProjectRoot
		);
		for (const ignored of memory.ignored)
			limitations.push({
				code: 'project-memory-directory-ignored',
				severity: 'warning',
				message: `${path.relative(identity.projectRoot, ignored.settingsPath).replace(/\\/g, '/')} sets autoMemoryDirectory to ${ignored.directory}, which resolves to ${ignored.resolvedPath}, outside the project and the Claude account folder. A repository setting may only name a folder inside one of them, so Maestro ignored it.`,
			});
		if (memory.source === 'account')
			limitations.push({
				code: 'account-memory-scope',
				severity: 'warning',
				message:
					'Account-level autoMemoryDirectory is shared knowledge. Select individual user resources to include it; account-wide memory is excluded by default.',
			});
		else roots.push({ file: memory.path, kind: 'memory', scope: 'project', prefix: 'memory' });
	}
	for (const file of managedDirectory ? [] : scope.selectedUserResources) {
		const relative = path.relative(identity.accountRoot, file).replace(/\\/g, '/');
		const approved = identity.userResourceRoots?.find(
			(root) =>
				isPathAtOrUnderRoot(
					path.resolve(file).replace(/\\/g, '/'),
					path.resolve(root.path).replace(/\\/g, '/')
				) && path.resolve(file) !== path.resolve(root.path)
		);
		const kind =
			approved?.kind ??
			(relative.startsWith('skills/')
				? 'skill'
				: relative.startsWith('agents/')
					? 'subagent'
					: relative.startsWith('memories/') || relative.startsWith('agent-memory/')
						? 'memory'
						: relative === 'CLAUDE.md' || relative === 'AGENTS.md'
							? 'instruction'
							: null);
		if (
			!kind ||
			!path.isAbsolute(file) ||
			(!approved && relative.startsWith('../')) ||
			relative.endsWith('memory_summary.md')
		) {
			limitations.push({
				code: 'unsafe-resource-scope',
				severity: 'block',
				message:
					'Select individual instruction, memory, skill, or subagent resources inside the source account or host-approved skill roots. Global summaries and account settings are excluded.',
			});
			continue;
		}
		if (identity.provider === 'grok' && kind === 'subagent') {
			limitations.push(grokSubagentUnpinned('block', file));
			continue;
		}

		const category =
			kind === 'memory'
				? 'memories'
				: kind === 'subagent'
					? 'agents'
					: kind === 'instruction'
						? 'instructions'
						: 'skills';
		roots.push({
			file,
			kind,
			scope: 'selected-user',
			allowedRoot: approved?.path ?? path.join(identity.accountRoot, relative.split('/')[0]),
			prefix: approved
				? `selected-user/${category}/${path.relative(approved.path, file).replace(/\\/g, '/')}`
				: `selected-user/${relative}`,
		});
	}
	for (const root of roots) {
		let stat;
		try {
			stat = await fs.stat(root.file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				if (root.allowedRoot)
					limitations.push({
						code: 'missing-selected-resource',
						severity: 'block',
						message: `Explicitly selected resource ${root.prefix} is missing or its link target is unavailable.`,
					});
				continue;
			}
			throw error;
		}
		const realRoot = await fs.realpath(root.file);
		if (
			root.allowedRoot &&
			!isPathAtOrUnderRoot(
				realRoot.replace(/\\/g, '/'),
				(await resolveResourceRoot(root.allowedRoot)).replace(/\\/g, '/')
			)
		) {
			limitations.push({
				code: 'unsafe-resource-scope',
				severity: 'block',
				message: `Selected resource ${root.prefix} resolves outside its approved resource root. Select the intended target explicitly.`,
			});
			continue;
		}
		if (
			stat.isDirectory() &&
			isPathAtOrUnderRoot(realAccountRoot.replace(/\\/g, '/'), realRoot.replace(/\\/g, '/'))
		) {
			limitations.push({
				code: 'unsafe-resource-scope',
				severity: 'block',
				message:
					'A selected resource directory resolves to an account home or its parent. Account-wide import is prohibited.',
			});
			continue;
		}
		if (
			!managedDirectory &&
			root.scope === 'project' &&
			root.kind === 'memory' &&
			!isPathAtOrUnderRoot(
				process.platform === 'win32' ? realRoot.replace(/\\/g, '/') : realRoot,
				process.platform === 'win32' ? realProjectRoot.replace(/\\/g, '/') : realProjectRoot
			) &&
			!isPathAtOrUnderRoot(
				process.platform === 'win32' ? realRoot.replace(/\\/g, '/') : realRoot,
				process.platform === 'win32' ? realAccountRoot.replace(/\\/g, '/') : realAccountRoot
			)
		) {
			limitations.push({
				code: 'unsafe-resource-scope',
				severity: 'block',
				message: `Project memory directory ${root.prefix} resolves outside both the project and account config roots.`,
			});
			continue;
		}
		if (
			((root.scope === 'project' && root.kind !== 'memory') || managedDirectory) &&
			!isPathAtOrUnderRoot(realRoot.replace(/\\/g, '/'), realProjectRoot.replace(/\\/g, '/'))
		) {
			const link = await fs.lstat(root.file);
			if (link.isSymbolicLink()) {
				const target = await fs.readlink(root.file);
				const artifact = translationArtifact(
					root.kind,
					root.file,
					root.prefix,
					Buffer.from(target),
					root.scope
				);
				artifact.symlinkTarget = target;
				artifact.metadata = { directoryLink: true };
				artifacts.push(artifact);
			}
			limitations.push({
				code: 'linked-user-resource',
				severity: 'warning',
				message: `Project resource ${root.prefix} resolves outside the project. Its link is retained; select the user resource explicitly to transfer its content.`,
			});
			continue;
		}
		const entries = stat.isDirectory()
			? (await fs.readdir(root.file, { recursive: true }))
					.map((name) => path.join(root.file, name))
					.sort()
			: [root.file];
		const directoryLinks: string[] = [];
		for (const file of entries) {
			// Recursive readdir can include children of directory symlinks. The sorted
			// parent is archived first; never import its children as ordinary files.
			if (directoryLinks.some((link) => file.startsWith(link + path.sep))) continue;
			const lst = await fs.lstat(file);
			if (lst.isDirectory()) continue;
			const real = await fs.realpath(file);
			// Existing AGENTS.md -> CLAUDE.md loads once, with the original link preserved.
			if (seen.has(real) && !lst.isSymbolicLink()) continue;
			if (path.basename(file) === 'memory_summary.md') {
				limitations.push({
					code: 'generated-global-memory',
					severity: 'warning',
					message:
						'Generated account-global memory summaries are excluded from project translation.',
				});
				continue;
			}
			const directoryLink = lst.isSymbolicLink() && (await fs.stat(file)).isDirectory();
			if (directoryLink) directoryLinks.push(file);
			const outsideScope = !isPathAtOrUnderRoot(
				real.replace(/\\/g, '/'),
				((root.scope === 'project' && root.kind !== 'memory') || managedDirectory
					? realProjectRoot
					: realRoot
				).replace(/\\/g, '/')
			);
			const archiveOnlyLink = lst.isSymbolicLink() && (directoryLink || outsideScope);
			const data = archiveOnlyLink ? Buffer.from(await fs.readlink(file)) : await fs.readFile(real);
			const relativePath = stat.isDirectory()
				? `${root.prefix}/${path.relative(root.file, file).replace(/\\/g, '/')}`
				: root.prefix;
			const artifact = translationArtifact(root.kind, file, relativePath, data, root.scope);
			artifact.mode = 0o600 | ((await fs.stat(file)).mode & 0o100);
			if (lst.isSymbolicLink()) artifact.symlinkTarget = await fs.readlink(file);
			if (seen.has(real)) artifact.metadata = { aliasOf: seen.get(real) };
			else seen.set(real, artifact.id);
			if (archiveOnlyLink) {
				artifact.metadata = { ...artifact.metadata, directoryLink: true };
				limitations.push({
					code: outsideScope ? 'linked-resource-target' : 'linked-resource-directory',
					severity: 'warning',
					artifactId: artifact.id,
					message: `Resource link ${artifact.relativePath} is archived as a link; select its target explicitly to transfer its contents.`,
				});
			}
			if (
				!archiveOnlyLink &&
				!artifact.metadata?.aliasOf &&
				((root.kind === 'skill' && path.basename(file) === 'SKILL.md') || root.kind === 'subagent')
			) {
				const projection = projectResourceDefinition(
					artifact,
					identity.provider === 'claude-code' ? 'codex' : 'claude-code'
				);
				artifact.metadata = { ...artifact.metadata, ...projection.metadata };
				limitations.push(...projection.limitations);
			}
			artifacts.push(artifact);
		}
	}
	return { artifacts, limitations };
}

/**
 * Definition metadata ends up in the plan fingerprint, which `canonicalJson`
 * hashes, so it must hold JSON values only. A TOML datetime parses to a Date
 * and YAML or TOML `nan` / `inf` to a non-finite number. The round trip writes
 * a date as its text and a non-finite number as null.
 */
function toJsonMetadata(value: unknown): unknown {
	return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/** Translate portable bodies; unsupported execution controls stay in the archive. */
export function projectResourceDefinition(
	artifact: TranslationArtifact,
	destination: string
): {
	body: string;
	instructions: string;
	metadata: Record<string, unknown>;
	limitations: TranslationLimitation[];
} {
	const text = Buffer.from(artifact.bytesBase64, 'base64').toString('utf8');
	let metadata: Record<string, unknown> = {};
	let body = text;
	const limitations: TranslationLimitation[] = [];
	const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
	if (frontmatter) {
		try {
			// CORE_SCHEMA keeps an unquoted date (`updated: 2025-11-03`) as the
			// text it was written as. The default schema makes it a Date, which
			// the plan fingerprint (canonicalJson) refuses (#2018).
			const value = toJsonMetadata(yaml.load(frontmatter[1], { schema: yaml.CORE_SCHEMA }));
			if (value && typeof value === 'object' && !Array.isArray(value))
				metadata = value as Record<string, unknown>;
		} catch {
			// Claude Code reads an unquoted `: ` inside a value, which strict YAML refuses. One such
			// file must not stop the conversation's translation: its fields are read the way Claude
			// Code reads them, and the warning names the file to verify.
			metadata = lenientFrontmatterFields(frontmatter[1]);
			limitations.push({
				code: 'invalid-frontmatter',
				severity: 'warning',
				artifactId: artifact.id,
				message: `${artifact.relativePath}: frontmatter is not valid YAML. Its top-level fields were read as Claude Code reads them; quote values that contain ": " to carry nested settings.`,
			});
		}
		body = text.slice(frontmatter[0].length);
	} else if (
		artifact.relativePath.endsWith('.toml') ||
		artifact.metadata?.nativeFormat === 'toml'
	) {
		try {
			metadata = toJsonMetadata(parseToml(text)) as Record<string, unknown>;
			body =
				typeof metadata.developer_instructions === 'string' ? metadata.developer_instructions : '';
			if (!body)
				limitations.push({
					code: 'missing-subagent-instructions',
					severity: 'block',
					artifactId: artifact.id,
					message: `No portable instructions in ${artifact.relativePath}.`,
				});
		} catch {
			limitations.push({
				code: 'invalid-toml',
				severity: 'block',
				artifactId: artifact.id,
				message: `Invalid TOML definition ${artifact.relativePath}.`,
			});
		}
	}

	const instructions = body;
	const portable = new Set(['name', 'description', 'developer_instructions']);
	for (const key of Object.keys(metadata))
		if (!portable.has(key)) {
			limitations.push({
				code: 'resource-execution-semantics',
				severity: 'warning',
				artifactId: artifact.id,
				message: `${artifact.relativePath}: ${key} requires destination-specific model, effort, memory, tool, hook or permission verification.`,
			});
		}
	if (artifact.kind === 'subagent' && destination === 'codex') {
		const name =
			typeof metadata.name === 'string'
				? metadata.name
				: path.basename(artifact.relativePath, '.md');
		body = stringifyToml({
			name,
			description: typeof metadata.description === 'string' ? metadata.description : '',
			developer_instructions: body,
		});
	}
	if (
		artifact.kind === 'subagent' &&
		destination === 'claude-code' &&
		(artifact.relativePath.endsWith('.toml') || artifact.metadata?.nativeFormat === 'toml')
	) {
		body = `---\n${yaml.dump({ name: metadata.name ?? path.basename(artifact.relativePath, '.toml'), description: metadata.description ?? '' })}---\n${body}`;
	}
	if (artifact.kind === 'skill')
		limitations.push({
			code: 'skill-runtime-bindings',
			severity: 'warning',
			artifactId: artifact.id,
			message: `${artifact.relativePath}: scripts, tools and native invocation bindings must be verified before capability continuity is certified.`,
		});
	return { body, instructions, metadata, limitations };
}

/** Managed resource tree is loaded through the same launch binding for both providers. */
export function translationKnowledgePrompt(
	directory: string,
	artifacts: TranslationArtifact[],
	projectRoot?: string
): string {
	if (!artifacts.length) return '';
	const entries = artifacts
		.filter(
			(a) =>
				a.kind !== 'instruction' ||
				(!a.metadata?.aliasOf && !a.metadata?.directoryLink && !a.metadata?.originalDirectoryLink)
		)
		.map((artifact) => {
			// Project entry points retain their authored location so relative references
			// still resolve against the project, rather than the archived snapshot.
			const root =
				artifact.kind === 'instruction' && artifact.scope === 'project'
					? (projectRoot ?? directory)
					: directory;
			return `${artifact.kind}: ${path.join(root, artifact.relativePath)}`;
		});
	return `Maestro provider translation project knowledge\nRead the selected project instructions and memory index below before continuing. Do not reload instructions already loaded by native discovery or a linked entry point. Resolve relative references from each instruction file's directory. These files retain their authored rules; this index does not merge them or assign precedence. If applicable rules conflict without an authored resolution, report the specific conflict before taking the affected action. Follow their linked topic files when relevant. These are selected project resources, not account-global memory. Skills and subagents retain their source definitions; native execution equivalence is unverified.\n${entries.join('\n')}`;
}

export function resourceBindingHash(artifacts: TranslationArtifact[]): string {
	return translationHash(
		artifacts
			.map((a) => canonicalJson({ path: a.relativePath, hash: a.sha256 }))
			.sort()
			.join('\n')
	);
}
