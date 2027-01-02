import { canonicalJson } from '../../canonicalJson';
import { isPathAtOrUnderRoot } from '../../worktreePaths';
import { lenientFrontmatterFields } from '../../frontmatterFields';
import type { TranslationFs } from './fs-port';
import { localTranslationFs, realpathThroughAncestorOn } from './local-fs';
import * as path from 'node:path';
import yaml from 'js-yaml';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { translationArtifact, translationHash } from './identity';
import { discoverClaudeMemoryRoot, resolveClaudeMemoryPath } from './memory';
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

/** Instruction files read at a project root, and at an account root when it is selected. */
export const INSTRUCTION_FILE_NAMES = ['CLAUDE.md', 'AGENTS.md'] as const;

/** Project folders holding one skill per directory, in the order they are collected. */
export const PROJECT_SKILL_ROOTS = [
	'.claude/skills',
	'.agents/skills',
	'.codex/skills',
	'.grok/skills',
	'.opencode/skills',
] as const;

async function resolveResourceRoot(root: string, nativeFs: TranslationFs): Promise<string> {
	const paths = nativeFs?.paths ?? path;
	try {
		return await nativeFs.realpath(root);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		return paths.resolve(root);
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
async function countMarkdownFiles(directory: string, nativeFs: TranslationFs): Promise<number> {
	try {
		return (await nativeFs.readdir(directory, { recursive: true })).filter((name) =>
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
async function unpinnedGrokProjectResources(
	projectRoot: string,
	nativeFs: TranslationFs
): Promise<TranslationLimitation[]> {
	const paths = nativeFs?.paths ?? path;
	const limitations: TranslationLimitation[] = [];
	const rules = await countMarkdownFiles(paths.join(projectRoot, '.grok', 'rules'), nativeFs);
	if (rules > 0)
		limitations.push({
			code: 'grok-rules-unsupported',
			severity: 'warning',
			message: `${rules} rule file${rules === 1 ? '' : 's'} in .grok/rules ${rules === 1 ? 'is' : 'are'} not carried: Grok's rule loader semantics are not pinned, and no other provider reads that folder. The files stay in the project.`,
		});
	const agents = await countMarkdownFiles(paths.join(projectRoot, '.grok', 'agents'), nativeFs);
	if (agents > 0) limitations.push(grokSubagentUnpinned('warning', '.grok/agents'));
	return limitations;
}

/**
 * Claude's project memory folder for this project, whether or not it exists yet.
 * It is the one store every provider the agent runs on uses: a switch names it
 * and never copies it. The path comes back with every link resolved, so a later
 * reader can tell that nothing redirected it. No directory comes back when the
 * folder is not this project's to share: account-wide memory, another project's
 * memory, or a link that leaves both the project and the account.
 */
export async function resolveProjectMemory(
	claude: TranslationIdentity,
	nativeFs: TranslationFs = localTranslationFs
): Promise<{
	directory?: string;
	/** Folders Claude's subagents keep their own memory in, inside the project. */
	subagentDirectories: string[];
	limitations: TranslationLimitation[];
}> {
	const paths = nativeFs.paths ?? path;
	const comparable = (value: string) => value.split(paths.sep).join('/');
	const real = async (file: string) => {
		const resolved = await realpathThroughAncestorOn(nativeFs, file);
		return resolved === null ? null : comparable(resolved);
	};
	const projectRoot = await real(claude.projectRoot);
	const under = (file: string, root: string | null) => !!root && isPathAtOrUnderRoot(file, root);
	const subagentDirectories: string[] = [];
	const linkedSubagentMemory: TranslationLimitation[] = [];
	for (const name of ['.claude/agent-memory', '.claude/agent-memory-local']) {
		const directory = paths.join(claude.projectRoot, name);
		const stat = await nativeFs.lstat(directory).catch((error: NodeJS.ErrnoException) => {
			if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
			throw error;
		});
		if (!stat?.isDirectory()) continue;
		// `.claude` itself can be a link, so the folder is checked where it really is.
		const resolved = await realpathThroughAncestorOn(nativeFs, directory);
		if (resolved && under(comparable(resolved), projectRoot)) subagentDirectories.push(resolved);
		else
			linkedSubagentMemory.push({
				code: 'unsafe-resource-scope',
				severity: 'warning',
				message: `${name} resolves outside the project, so it is not shared with the destination provider. It stays where it is.`,
			});
	}
	const memory = await discoverClaudeMemoryRoot(
		claude.projectRoot,
		claude.accountRoot,
		claude.memoryProjectRoot,
		nativeFs,
		claude.remoteHome
	);
	const ignoredDirectories: TranslationLimitation[] = memory.ignored.map((ignored) => ({
		code: 'project-memory-directory-ignored',
		severity: 'warning',
		message: `${paths.relative(claude.projectRoot, ignored.settingsPath).split(paths.sep).join('/')} sets autoMemoryDirectory to ${ignored.directory}, which resolves to ${ignored.resolvedPath}, outside the project and the Claude account folder. A repository setting may only name a folder inside one of them, so Maestro ignored it.`,
	}));
	const limitations = [...linkedSubagentMemory, ...ignoredDirectories];
	if (memory.source === 'account') {
		limitations.push({
			code: 'account-memory-scope',
			severity: 'warning',
			message:
				'Account-level autoMemoryDirectory is shared knowledge. Select individual user resources to include it; account-wide memory is excluded by default.',
		});
		return { subagentDirectories, limitations };
	}
	const directory = await realpathThroughAncestorOn(nativeFs, memory.path);
	// Profiles often share one `projects` folder through a link, and Claude keeps the
	// project's memory inside it, so the folder counts as the account wherever it is.
	const account = [
		await real(claude.accountRoot),
		await real(claude.nativeSessionRoot ?? paths.join(claude.accountRoot, 'projects')),
	];
	const own = await real(
		resolveClaudeMemoryPath(
			claude.memoryProjectRoot ?? claude.projectRoot,
			claude.accountRoot,
			undefined,
			claude.remoteHome
		)
	);
	// A repository can name any folder of the account in its settings. Only this
	// project's own memory folder is its to share, never the account or a folder above it.
	const shareable =
		directory !== null &&
		!account.some((root) => root !== null && under(root, comparable(directory))) &&
		(account.some((root) => under(comparable(directory), root))
			? comparable(directory) === own
			: under(comparable(directory), projectRoot));
	if (!shareable) {
		limitations.push({
			code: 'unsafe-resource-scope',
			severity: 'warning',
			message:
				'The project memory folder does not resolve to a folder in the project or to the memory folder this project has in the account, so it is not shared with the destination provider. It stays where it is.',
		});
		return { subagentDirectories, limitations };
	}
	return { directory, subagentDirectories, limitations };
}

/**
 * Capture only project resources and explicitly selected ones, never whole
 * provider homes. Project memory is not captured: see `resolveProjectMemory()`.
 */
export async function collectTranslationResources(
	identity: TranslationIdentity,
	scope: TranslationScope,
	nativeFs: TranslationFs = localTranslationFs
): Promise<TranslationResources> {
	const paths = nativeFs.paths ?? path;
	const projectRoot = identity.projectRoot;
	const realProjectRoot = await resolveResourceRoot(projectRoot, nativeFs);
	const realAccountRoot = await resolveResourceRoot(identity.accountRoot, nativeFs);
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
		...INSTRUCTION_FILE_NAMES.map((name) => ({
			file: paths.join(projectRoot, name),
			kind: 'instruction' as const,
			scope: 'project' as const,
			prefix: name,
		})),
		// `.grok/skills` is one of Grok's always-on skill roots (pinned compat.rs
		// `skill_config_dirs`); `.agents/skills` is the other and is already here.
		...PROJECT_SKILL_ROOTS.map((name) => ({
			file: paths.join(projectRoot, name),
			kind: 'skill' as const,
			scope: 'project' as const,
			prefix: name,
		})),
		...['.claude/agents', '.codex/agents'].map((name) => ({
			file: paths.join(projectRoot, name),
			kind: 'subagent' as const,
			scope: 'project' as const,
			prefix: name,
		})),
	];
	limitations.push(...(await unpinnedGrokProjectResources(projectRoot, nativeFs)));
	if (identity.provider === 'claude-code')
		limitations.push(...(await resolveProjectMemory(identity, nativeFs)).limitations);
	for (const file of scope.selectedUserResources) {
		const relative = paths.relative(identity.accountRoot, file).split(paths.sep).join('/');
		const approved = identity.userResourceRoots?.find(
			(root) =>
				isPathAtOrUnderRoot(
					paths.resolve(file).split(paths.sep).join('/'),
					paths.resolve(root.path).split(paths.sep).join('/')
				) && paths.resolve(file) !== paths.resolve(root.path)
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
			!paths.isAbsolute(file) ||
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
			allowedRoot: approved?.path ?? paths.join(identity.accountRoot, relative.split('/')[0]),
			prefix: approved
				? `selected-user/${category}/${paths.relative(approved.path, file).split(paths.sep).join('/')}`
				: `selected-user/${relative}`,
		});
	}
	for (const root of roots) {
		let stat;
		try {
			stat = await nativeFs.stat(root.file);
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
		const realRoot = await nativeFs.realpath(root.file);
		if (
			root.allowedRoot &&
			!isPathAtOrUnderRoot(
				realRoot.split(paths.sep).join('/'),
				(await resolveResourceRoot(root.allowedRoot, nativeFs)).split(paths.sep).join('/')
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
			isPathAtOrUnderRoot(
				realAccountRoot.split(paths.sep).join('/'),
				realRoot.split(paths.sep).join('/')
			)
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
			root.scope === 'project' &&
			!isPathAtOrUnderRoot(
				realRoot.split(paths.sep).join('/'),
				realProjectRoot.split(paths.sep).join('/')
			)
		) {
			const link = await nativeFs.lstat(root.file);
			if (link.isSymbolicLink()) {
				const target = await nativeFs.readlink(root.file);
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
			? (await nativeFs.readdir(root.file, { recursive: true }))
					.map((name) => paths.join(root.file, name))
					.sort()
			: [root.file];
		const directoryLinks: string[] = [];
		for (const file of entries) {
			// Recursive readdir can include children of directory symlinks. The sorted
			// parent is archived first; never import its children as ordinary files.
			if (directoryLinks.some((link) => file.startsWith(link + paths.sep))) continue;
			const lst = await nativeFs.lstat(file);
			if (lst.isDirectory()) continue;
			const real = await nativeFs.realpath(file);
			// Existing AGENTS.md -> CLAUDE.md loads once, with the original link preserved.
			if (seen.has(real) && !lst.isSymbolicLink()) continue;
			if (paths.basename(file) === 'memory_summary.md') {
				limitations.push({
					code: 'generated-global-memory',
					severity: 'warning',
					message:
						'Generated account-global memory summaries are excluded from project translation.',
				});
				continue;
			}
			const directoryLink = lst.isSymbolicLink() && (await nativeFs.stat(file)).isDirectory();
			if (directoryLink) directoryLinks.push(file);
			const outsideScope = !isPathAtOrUnderRoot(
				real.split(paths.sep).join('/'),
				(root.scope === 'project' ? realProjectRoot : realRoot).split(paths.sep).join('/')
			);
			const archiveOnlyLink = lst.isSymbolicLink() && (directoryLink || outsideScope);
			const data = archiveOnlyLink
				? Buffer.from(await nativeFs.readlink(file))
				: await nativeFs.readFile(real);
			const relativePath = stat.isDirectory()
				? `${root.prefix}/${paths.relative(root.file, file).split(paths.sep).join('/')}`
				: root.prefix;
			const artifact = translationArtifact(root.kind, file, relativePath, data, root.scope);
			artifact.mode = 0o600 | ((await nativeFs.stat(file)).mode & 0o100);
			if (lst.isSymbolicLink()) artifact.symlinkTarget = await nativeFs.readlink(file);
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
				((root.kind === 'skill' && paths.basename(file) === 'SKILL.md') || root.kind === 'subagent')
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

export function resourceBindingHash(artifacts: TranslationArtifact[]): string {
	return translationHash(
		artifacts
			.map((a) => canonicalJson({ path: a.relativePath, hash: a.sha256 }))
			.sort()
			.join('\n')
	);
}
