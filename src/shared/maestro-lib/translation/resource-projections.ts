import type { TranslationFs } from './fs-port';
import { localTranslationFs } from './local-fs';
import * as path from 'node:path';
import yaml from 'js-yaml';
import { canonicalJson } from '../../canonicalJson';
import { isPathAtOrUnderRoot } from '../../worktreePaths';
import { grokSubagentUnpinned, projectResourceDefinition } from './resources';
import { translationArtifact, translationHash } from './identity';
import type {
	TranslationArtifact,
	TranslationIdentity,
	TranslationCheckpoint,
	TranslationLimitation,
	ResourceProjection,
} from './types';

/** Refuse symlink escapes before creating native files. This is also used by rollback/readback. */
export async function assertTranslationTarget(
	file: string,
	root: string,
	nativeFs: TranslationFs = localTranslationFs
): Promise<void> {
	const paths = nativeFs?.paths ?? path;
	const relative = paths.relative(paths.resolve(root), paths.resolve(file));
	if (
		!relative ||
		relative === '..' ||
		relative.startsWith('..' + paths.sep) ||
		paths.isAbsolute(relative)
	)
		throw new Error('Unsafe translation target');
	try {
		if ((await nativeFs.lstat(file)).isSymbolicLink()) {
			const real = await nativeFs.realpath(file);
			const realRoot = await nativeFs.realpath(root);
			if (
				!isPathAtOrUnderRoot(real.split(paths.sep).join('/'), realRoot.split(paths.sep).join('/'))
			)
				throw new Error('Translation target escapes its selected root through a symlink');
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
	const slashed = (p: string) => p.split(paths.sep).join('/');
	const lexicalRoot = slashed(paths.resolve(root));
	let ancestor = paths.dirname(file);
	while (ancestor !== paths.dirname(ancestor)) {
		// The nearest folder that exists sits at or above the root: nothing inside the root exists
		// yet, so there is no link in it to escape through. Comparing that folder's realpath with
		// the root's unresolved path refused every root not created yet (and any root under a
		// linked parent, such as macOS `/tmp` -> `/private/tmp`), with no link involved at all.
		if (!isPathAtOrUnderRoot(slashed(paths.resolve(ancestor)), lexicalRoot)) return;
		let real: string;
		try {
			real = await nativeFs.realpath(ancestor);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			ancestor = paths.dirname(ancestor);
			continue;
		}
		// The ancestor exists inside the root, so the root resolves too.
		if (!isPathAtOrUnderRoot(slashed(real), slashed(await nativeFs.realpath(root))))
			throw new Error('Translation target escapes its selected root through a symlink');
		return;
	}
}

/**
 * The topmost folder between `root` and `file` that is a link resolving outside `root`, or
 * undefined. A user links a folder in from elsewhere on purpose (a skill installed by a package
 * manager into `.claude/skills/<name>`): Maestro never writes through it, and never refuses the
 * whole migration over it either. A dangling link counts, since where it leads cannot be proven.
 */
export async function linkedFolderOutsideRoot(
	file: string,
	root: string,
	nativeFs: TranslationFs = localTranslationFs
): Promise<string | undefined> {
	const paths = nativeFs?.paths ?? path;
	const slashed = (p: string) => p.split(paths.sep).join('/');
	const lexicalRoot = slashed(paths.resolve(root));
	let realRoot: string;
	try {
		realRoot = slashed(await nativeFs.realpath(root));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw error;
	}
	let found: string | undefined;
	for (
		let folder = paths.dirname(paths.resolve(file));
		slashed(folder) !== lexicalRoot && isPathAtOrUnderRoot(slashed(folder), lexicalRoot);
		folder = paths.dirname(folder)
	) {
		try {
			if (!(await nativeFs.lstat(folder)).isSymbolicLink()) continue;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
			throw error;
		}
		const real = await nativeFs.realpath(folder).catch((error: NodeJS.ErrnoException) => {
			if (error.code === 'ENOENT') return undefined;
			throw error;
		});
		if (!real || !isPathAtOrUnderRoot(slashed(real), realRoot)) found = folder;
	}
	return found;
}

/** Project supported metadata to native discovery paths; no different-format symlinks. */
export async function planResourceProjections(
	resources: TranslationArtifact[],
	destination: TranslationIdentity,
	checkpoint?: TranslationCheckpoint,
	projectResourcesIntoRepo = false,
	nativeFs: TranslationFs = localTranslationFs
): Promise<{ projections: ResourceProjection[]; limitations: TranslationLimitation[] }> {
	const paths = nativeFs?.paths ?? path;
	const projections: ResourceProjection[] = [];
	const limitations: TranslationLimitation[] = [];
	const omitted = new Set<string>();
	const grok = destination.provider === 'grok';
	const instructions = resources.filter((a) => a.kind === 'instruction' && a.scope === 'project');
	if (new Set(instructions.map((a) => a.sha256)).size > 1)
		limitations.push({
			code: 'instruction-semantics-unverified',
			severity: 'warning',
			message: `Distinct project instructions are retained at their authored paths: ${instructions.map((a) => paths.join(destination.projectRoot, a.relativePath)).join(', ')}. The destination receives these paths through the launch knowledge binding. Translation reconciles bytes, not natural-language rules: it cannot prove compatibility, interpret conditional references or resolve contradictory instructions. Review the applicable rules if they may conflict. No instruction body is merged and no precedence is assigned.`,
		});
	/**
	 * A destination inside a folder the user linked in from outside the project is not written:
	 * the projection is skipped with an advisory note, and the migration goes on. Any other
	 * escape (the file itself a link out) still refuses through assertTranslationTarget.
	 */
	const skipLinkedDestination = async (file: string, artifactId?: string): Promise<boolean> => {
		const link = await linkedFolderOutsideRoot(file, destination.projectRoot, nativeFs);
		if (!link) return false;
		const relative = (p: string) =>
			paths.relative(destination.projectRoot, p).split(paths.sep).join('/');
		limitations.push({
			code: 'resource-in-linked-folder',
			severity: 'info',
			...(artifactId && { artifactId }),
			message: `${relative(file)} was not installed: ${relative(link)} links to a folder outside the project, and Maestro never writes through it. That folder is left as it is, and the original stays in managed knowledge.`,
		});
		return true;
	};
	const incompatibleSkills = new Set(
		resources
			.filter(
				(artifact) =>
					artifact.kind === 'skill' &&
					artifact.relativePath.endsWith('/SKILL.md') &&
					projectResourceDefinition(artifact, destination.provider).limitations.some(
						(l) => l.code === 'resource-execution-semantics' || l.severity === 'block'
					)
			)
			.map((artifact) => artifact.relativePath.slice(0, -'SKILL.md'.length))
	);
	for (const artifact of resources) {
		if (
			artifact.kind === 'skill' &&
			[...incompatibleSkills].some((prefix) => artifact.relativePath.startsWith(prefix))
		)
			continue;
		if (
			artifact.metadata?.directoryLink ||
			artifact.metadata?.originalDirectoryLink ||
			artifact.metadata?.aliasOf
		)
			continue;
		let file: string | undefined;
		let bytes = Buffer.from(artifact.bytesBase64, 'base64');
		let format: ResourceProjection['format'] = 'binary';
		let symlinkTarget: string | undefined;
		if (
			artifact.kind === 'instruction' &&
			artifact.scope === 'project' &&
			(grok || instructions.length > 1)
		) {
			// Authored entry points are separate resources. Never collapse two
			// bodies onto one native filename; the launch binding names both.
			file = paths.join(destination.projectRoot, artifact.relativePath);
			format = 'markdown';
		} else if (artifact.kind === 'instruction' && artifact.scope === 'project') {
			file = paths.join(
				destination.projectRoot,
				destination.provider === 'claude-code' ? 'CLAUDE.md' : 'AGENTS.md'
			);
			format = 'markdown';
			const sibling = paths.join(destination.projectRoot, artifact.relativePath);
			if (sibling !== file) {
				try {
					if (translationHash(await nativeFs.readFile(sibling)) === artifact.sha256)
						symlinkTarget = paths.basename(sibling);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
				}
			}
		} else if (artifact.kind === 'skill') {
			const match = /(?:^|\/)skills\/([^/]+)\/(.+)$/.exec(artifact.relativePath);
			if (!match) {
				limitations.push({
					code: 'skill-discovery-path',
					severity: 'warning',
					artifactId: artifact.id,
					message: `${artifact.relativePath} has no native skill-directory identity; the destination is given its path instead.`,
				});
				continue;
			}
			// `.agents/skills` is the always-on skill root Grok shares with Codex
			// (pinned compat.rs `skill_config_dirs`); `.claude/skills` is gated.
			file = paths.join(
				destination.projectRoot,
				destination.provider === 'claude-code' ? '.claude' : '.agents',
				'skills',
				match[1],
				match[2]
			);
			if (match[2] === 'SKILL.md') {
				const definition = projectResourceDefinition(artifact, destination.provider);
				if (
					definition.limitations.some(
						(l) => l.code === 'resource-execution-semantics' || l.severity === 'block'
					)
				)
					continue;
				bytes = Buffer.from(
					`---\n${yaml.dump({ name: definition.metadata.name ?? match[1], description: definition.metadata.description ?? '' })}---\n${definition.body}`
				);
				format = 'markdown';
			}
		} else if (artifact.kind === 'subagent' && grok) {
			limitations.push(
				grokSubagentUnpinned(
					artifact.scope === 'selected-user' ? 'block' : 'warning',
					artifact.relativePath,
					artifact.id
				)
			);
			continue;
		} else if (
			artifact.kind === 'subagent' &&
			destination.provider !== 'claude-code' &&
			destination.provider !== 'codex'
		) {
			// No projection into this provider's subagent format: the launch names the source file.
			continue;
		} else if (artifact.kind === 'subagent') {
			const definition = projectResourceDefinition(artifact, destination.provider);
			if (
				definition.limitations.some(
					(l) => l.code === 'resource-execution-semantics' || l.severity === 'block'
				)
			)
				continue;
			const name =
				typeof definition.metadata.name === 'string'
					? definition.metadata.name
					: paths.basename(artifact.relativePath, paths.extname(artifact.relativePath));
			if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
				limitations.push({
					code: 'unsafe-subagent-name',
					severity: 'block',
					artifactId: artifact.id,
					message: `Unsafe native subagent identity in ${artifact.relativePath}.`,
				});
				continue;
			}
			file = paths.join(
				destination.projectRoot,
				destination.provider === 'codex' ? '.codex' : '.claude',
				'agents',
				`${name}.${destination.provider === 'codex' ? 'toml' : 'md'}`
			);
			bytes = Buffer.from(definition.body);
			format = destination.provider === 'codex' ? 'toml' : 'markdown';
			// Same-format projection must retain the original frontmatter too.
			if (
				destination.provider === 'claude-code' &&
				!artifact.relativePath.endsWith('.toml') &&
				artifact.metadata?.nativeFormat !== 'toml'
			)
				bytes = Buffer.from(artifact.bytesBase64, 'base64');
		} else continue;
		if (!projectResourcesIntoRepo) {
			omitted.add(paths.relative(destination.projectRoot, file).split(paths.sep).join('/'));
			continue;
		}
		if (await skipLinkedDestination(file, artifact.id)) continue;
		await assertTranslationTarget(file, destination.projectRoot, nativeFs);
		const hash = translationHash(bytes);
		let existing: Buffer | undefined;
		try {
			existing = await nativeFs.readFile(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		}
		if (existing && translationHash(existing) === hash) continue;
		if (existing && artifact.kind === 'instruction') {
			limitations.push({
				code: 'instruction-conflict',
				severity: 'block',
				artifactId: artifact.id,
				message: `Incoming instructions differ from the native file or shared alias ${file}. Resolve the canonical body before migration.`,
			});
			continue;
		}
		// A file an earlier switch installed is Maestro's only while it holds the installed bytes.
		// An edit since makes it the user's, like the later edits a deletion refuses to remove.
		if (existing && checkpoint?.ownedResources?.[file]?.sha256 !== translationHash(existing)) {
			// Preserve equivalent user-native definitions without rewriting their formatting.
			const candidate = translationArtifact(artifact.kind, file, paths.basename(file), existing);
			const candidateDefinition = projectResourceDefinition(candidate, destination.provider);
			const incomingDefinition = projectResourceDefinition(artifact, destination.provider);
			if (
				format !== 'binary' &&
				candidateDefinition.instructions.trim() === incomingDefinition.instructions.trim() &&
				canonicalJson(candidateDefinition.metadata) === canonicalJson(incomingDefinition.metadata)
			)
				continue;
			limitations.push({
				code: 'native-resource-conflict',
				severity: 'block',
				artifactId: artifact.id,
				message: `User-owned destination resource differs: ${file}. Both versions remain intact.`,
			});
			continue;
		}
		const backup = existing
			? translationArtifact(artifact.kind, file, artifact.relativePath, existing)
			: undefined;
		if (backup) backup.mode = (await nativeFs.stat(file)).mode & 0o777;
		const duplicate = projections.find((p) => p.path === file);
		if (duplicate) {
			if (duplicate.sha256 !== hash)
				limitations.push({
					code: 'resource-discovery-conflict',
					severity: 'block',
					artifactId: artifact.id,
					message: `Multiple selected resources target ${file} with different content.`,
				});
			continue;
		}
		projections.push({
			path: file,
			sha256: hash,
			created: !existing,
			expectedHash: existing ? translationHash(existing) : null,
			bytesBase64: bytes.toString('base64'),
			resourceKey: artifact.relativePath,
			format,
			mode: artifact.mode ?? 0o600,
			...(symlinkTarget && !existing && { symlinkTarget }),
			...(backup && { backup }),
		});
	}
	if (!projectResourcesIntoRepo) {
		if (omitted.size)
			limitations.push({
				code: 'resource-not-projected',
				severity: 'info',
				message: `Native project resources were not installed: ${[...omitted].join(', ')}. Enable project resource installation for this switch to make them natively discoverable. Their original bytes remain in managed knowledge.`,
			});
		return { projections, limitations };
	}
	const selected = new Set(resources.map((a) => a.relativePath));
	for (const [file, owned] of Object.entries(checkpoint?.ownedResources ?? {})) {
		if (selected.has(owned.resourceKey)) continue;
		const nativeRoots =
			destination.provider === 'claude-code'
				? ['.claude']
				: destination.provider === 'codex'
					? ['.agents', '.codex']
					: ['.agents'];
		const relative = paths.relative(destination.projectRoot, file).split(paths.sep).join('/');
		if (!nativeRoots.some((prefix) => relative.startsWith(prefix + '/'))) continue;
		if (await skipLinkedDestination(file)) continue;
		await assertTranslationTarget(file, destination.projectRoot, nativeFs);
		let existing: Buffer;
		try {
			existing = await nativeFs.readFile(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
			throw error;
		}
		if (translationHash(existing) !== owned.sha256) {
			limitations.push({
				code: 'native-resource-conflict',
				severity: 'block',
				message: `Deleted resource ${file} has later native edits. Both the edit and tombstone are retained.`,
			});
			continue;
		}
		projections.push({
			path: file,
			sha256: owned.sha256,
			created: false,
			expectedHash: owned.sha256,
			bytesBase64: '',
			deleted: true,
			resourceKey: owned.resourceKey,
			format: owned.format,
			backup: translationArtifact('skill', file, owned.resourceKey, existing),
		});
	}
	if (grok && projections.some((projection) => !projection.deleted))
		limitations.push({
			code: 'grok-resource-discovery-unverified',
			severity: 'warning',
			message:
				"Instructions and skills are placed where Grok's pinned source scans for them, but the Grok skill format and actual native discovery are not yet qualified. A copied file is not proof that Grok loads it.",
		});
	return { projections, limitations };
}

/** Normalize native definition changes into the portable resource lineage, preserving their original bytes. */
export function nativeResourceVariant(
	base: TranslationArtifact,
	file: string,
	bytes: Buffer,
	format: ResourceProjection['format']
): TranslationArtifact {
	return {
		...base,
		sourcePath: file,
		sha256: translationHash(bytes),
		bytesBase64: bytes.toString('base64'),
		metadata: { ...base.metadata, nativeFormat: format },
	};
}
