/**
 * Provider switch: retire the copied knowledge folder.
 *
 * A switch between Claude and another provider used to copy the project's
 * memory into `provider-knowledge/<agent>/<operation>/` and point the agent at
 * the copy with `MAESTRO_TRANSLATION_KNOWLEDGE`. The copy then drifted from
 * Claude's real memory. This puts what was written in the copy back into the
 * real memory folder, then removes the variables and the old record field.
 *
 * Nothing is deleted or lost: the copied folder stays on disk, a real memory
 * is replaced only when it has not changed since the switch, and a memory both
 * sides changed is kept twice. A memory deleted from the copy is not deleted
 * from the real folder.
 *
 * No marker: an agent without the variables or the field costs one property
 * check. An agent that cannot be migrated keeps its binding and is tried again
 * at the next start; launches ignore the old variables either way.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { getProviderProfileConfig } from '../../../shared/providerProfiles';
import { atomicWriteFile } from '../../../shared/maestro-lib/store/atomic-write';
import { translationHash } from '../../../shared/maestro-lib/translation/identity';
import type { ProjectKnowledge } from '../../../shared/maestro-lib/translation/types';
import { MEMORY_INDEX_FILE } from '../../../shared/agentMemory';
import { normalizeRootRelativePath } from '../../../shared/pathContainment';
import { expandTilde, realpathThroughAncestorStrict } from '../../../shared/pathUtils';
import { assertTranslationTarget } from '../../../shared/maestro-lib/translation/resource-projections';
import { resolveProjectMemory } from '../../../shared/maestro-lib/translation/resources';
import { claudeMemoryProjectRoot } from '../../memory-location';
import { getAppUserDataDir } from '../../utils/app-user-data';
import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';
import { getSessionsStore } from '../getters';
import type { StoredSession } from '../types';

const LOG_CONTEXT = 'Migration';
const DIRECTORY_VAR = 'MAESTRO_TRANSLATION_KNOWLEDGE';
const REMOTE_VAR = 'MAESTRO_TRANSLATION_KNOWLEDGE_REMOTE';
const LEGACY_FIELD = 'providerTranslationKnowledgeDirectory';

type EnvVars = Record<string, string>;

/** The agent's live env vars and the ones parked for each other provider. */
function envLayers(session: StoredSession): EnvVars[] {
	return [
		session.customEnvVars,
		...Object.values(session.providerOverrides ?? {}).map((parked: any) => parked?.customEnvVars),
	].filter((vars): vars is EnvVars => typeof vars === 'object' && vars !== null);
}

function isBound(session: StoredSession): boolean {
	return (
		LEGACY_FIELD in session ||
		envLayers(session).some((vars) => DIRECTORY_VAR in vars || REMOTE_VAR in vars)
	);
}

/** The switch copied memory over there, and only the host itself can merge it back. */
function isRemote(session: StoredSession): boolean {
	return (
		!!session.sessionSshRemoteConfig?.enabled ||
		!!session.sshRemoteId ||
		envLayers(session).some((vars) => !!vars[REMOTE_VAR]?.trim())
	);
}

function withoutBinding(session: StoredSession): StoredSession {
	const clean = (vars: EnvVars | undefined): EnvVars | undefined => {
		if (!vars) return vars;
		const { [DIRECTORY_VAR]: _directory, [REMOTE_VAR]: _remote, ...rest } = vars;
		return rest;
	};
	const { [LEGACY_FIELD]: _field, ...next } = session;
	return {
		...(next as StoredSession),
		...(session.customEnvVars && { customEnvVars: clean(session.customEnvVars) }),
		...(session.providerOverrides && {
			providerOverrides: Object.fromEntries(
				Object.entries(session.providerOverrides).map(([provider, parked]: [string, any]) => [
					provider,
					parked?.customEnvVars
						? { ...parked, customEnvVars: clean(parked.customEnvVars) }
						: parked,
				])
			),
		}),
	};
}

async function readOptional(file: string): Promise<Buffer | undefined> {
	try {
		return await fs.readFile(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw error;
	}
}

/** A file of the real memory folder. Throws when a link there would lead out of the folder. */
async function readStored(store: string, name: string): Promise<Buffer | undefined> {
	const file = path.join(store, name);
	await assertTranslationTarget(file, store);
	return readOptional(file);
}

/** Hashes of every file the switch archived: the bytes the copy started from. */
async function archivedHashes(userDataDir: string, copy: string): Promise<Set<string>> {
	const [agentHash, operationId] = copy.split(/[\\/]/).slice(-2);
	const operation = path.join(
		userDataDir,
		'provider-translations',
		agentHash,
		'operations',
		operationId
	);
	try {
		return new Set(
			(await fs.readdir(operation))
				.filter((name) => name.endsWith('.bytes'))
				.map((name) => name.slice(0, -'.bytes'.length))
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
		throw error;
	}
}

const INDEX_LINK = /\]\(([^)\s]+\.md)\)/g;
const linkTargets = (text: string) => [...text.matchAll(INDEX_LINK)].map((match) => match[1]);

/** Index lines from `added` for memories that exist here and that `index` does not list yet. */
async function missingIndexLines(index: string, added: string, store: string): Promise<string[]> {
	const listed = new Set(linkTargets(index));
	const lines: string[] = [];
	for (const line of added.split(/\r?\n/)) {
		const targets = linkTargets(line);
		if (targets.length === 0 || targets.some((target) => listed.has(target))) continue;
		// Text from the copy: a target outside the folder is not a memory.
		if (targets.some((target) => !normalizeRootRelativePath(target))) continue;
		const present = await Promise.all(
			targets.map(async (target) => !!(await readStored(store, target)))
		);
		if (!present.every(Boolean)) continue;
		lines.push(line);
		targets.forEach((target) => listed.add(target));
	}
	return lines;
}

/** Bring what was written in a copied memory folder into the real one. Safe to run twice. */
export async function mergeCopiedMemory(
	copy: string,
	store: string,
	unchanged: ReadonlySet<string>
): Promise<string[]> {
	let entries;
	try {
		entries = await fs.readdir(copy, { recursive: true, withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
		throw error;
	}
	const written: string[] = [];
	const keptTwice: string[] = [];
	const write = async (name: string, bytes: Buffer | string) => {
		const file = path.join(store, name);
		await assertTranslationTarget(file, store);
		await fs.mkdir(path.dirname(file), { recursive: true });
		await atomicWriteFile(file, bytes.toString());
		written.push(name);
	};
	let copiedIndex: string | undefined;
	for (const entry of entries) {
		// A link in the copy could lead anywhere, so only real Markdown files count.
		if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
		const file = path.join(entry.parentPath, entry.name);
		const name = path.relative(copy, file);
		const bytes = await fs.readFile(file);
		const hash = translationHash(bytes);
		if (unchanged.has(hash)) continue;
		// The store itself was resolved and checked; every path under it is checked as it is used.
		await fs.mkdir(store, { recursive: true });
		const current = await readStored(store, name);
		if (current?.equals(bytes)) continue;
		if (!current || unchanged.has(translationHash(current))) await write(name, bytes);
		else if (name === MEMORY_INDEX_FILE) copiedIndex = bytes.toString('utf8');
		else {
			const second = name.replace(/\.md$/i, '-provider-switch.md');
			if ((await readStored(store, second))?.equals(bytes)) continue;
			await write(second, bytes);
			keptTwice.push(second.replace(/\\/g, '/'));
		}
	}
	const additions = [
		...(copiedIndex ? [copiedIndex] : []),
		...keptTwice.map(
			(name) =>
				`- [${path.basename(name, '.md')}](${name}) - a second version from a provider switch`
		),
	].join('\n');
	if (additions) {
		const index = (await readStored(store, MEMORY_INDEX_FILE))?.toString('utf8') ?? '';
		const lines = await missingIndexLines(index, additions, store);
		if (lines.length > 0)
			await write(
				MEMORY_INDEX_FILE,
				`${index}${index && !index.endsWith('\n') ? '\n' : ''}${lines.join('\n')}\n`
			);
	}
	return written;
}

/** The project can hold the copy, so a checkout could have put a link in its place. */
function assertUnlinkedCopy(copy: string): void {
	const memory = path.join(path.resolve(copy), 'memory');
	const container = path.resolve(copy, '..', '..', '..');
	const realContainer = realpathThroughAncestorStrict(container);
	if (
		!realContainer ||
		realpathThroughAncestorStrict(memory) !==
			path.join(realContainer, path.relative(container, memory))
	)
		throw new Error(`Provider knowledge folder is behind a link: ${copy}`);
}

/** Undefined when the agent has to stay as it is. */
async function migrateAgent(
	session: StoredSession,
	userDataDir: string
): Promise<StoredSession | undefined> {
	// Only the variable ever bound a launch. A field with no variable is an agent
	// whose binding the user already removed, so its copy is not merged again.
	const copies = [
		...new Set(
			envLayers(session)
				.map((vars) => vars[DIRECTORY_VAR]?.trim())
				.filter((directory): directory is string => !!directory)
		),
	];
	if (copies.length === 0) return withoutBinding(session);
	for (const copy of copies) {
		if (!/[\\/]provider-knowledge[\\/][a-f0-9]{64}[\\/][a-f0-9-]{36}$/.test(path.resolve(copy)))
			throw new Error(`Unexpected provider knowledge folder: ${copy}`);
		assertUnlinkedCopy(copy);
	}

	const claude = getProviderProfileConfig('claude-code');
	const claudeEnv: EnvVars | undefined =
		session.toolType === 'claude-code'
			? session.customEnvVars
			: session.providerOverrides?.['claude-code']?.customEnvVars;
	const accountDir = claude && claudeEnv?.[claude.envVar]?.trim();
	const projectRoot = session.projectRoot || session.cwd;
	const { directory: store } = await resolveProjectMemory({
		provider: 'claude-code',
		version: '',
		accountRoot: expandTilde(accountDir || `~/${claude?.defaultSubdir ?? '.claude'}`),
		projectRoot,
		memoryProjectRoot: await claudeMemoryProjectRoot(projectRoot),
	});
	if (!store) {
		logger.warn(
			`${session.name} has no project memory folder of its own to merge into, so its provider switch folder was left in place`,
			LOG_CONTEXT
		);
		return undefined;
	}
	for (const copy of copies) {
		const written = await mergeCopiedMemory(
			path.join(copy, 'memory'),
			store,
			await archivedHashes(userDataDir, copy)
		);
		if (written.length > 0)
			logger.info(
				`Merged ${written.length} memory file(s) from a provider switch back into ${store} for ${session.name}: ${written.join(', ')}`,
				LOG_CONTEXT
			);
	}
	const next = withoutBinding(session);
	const boundNow = !!session.customEnvVars?.[DIRECTORY_VAR];
	const projectKnowledge: ProjectKnowledge | undefined =
		boundNow && session.toolType !== 'claude-code' ? { memoryDirectory: store } : undefined;
	return projectKnowledge ? { ...next, projectKnowledge } : next;
}

/** Never throws: one agent that cannot be migrated must not stop the app or the other agents. */
export async function migrateProviderKnowledgeBindings(): Promise<void> {
	const sessionsStore = getSessionsStore();
	const bound = (sessionsStore.get('sessions', []) as StoredSession[]).filter(isBound);
	if (bound.length === 0) return;
	const migrated = new Map<string, StoredSession>();
	for (const session of bound) {
		if (isRemote(session)) {
			logger.warn(
				`${session.name} runs on an SSH remote, so its provider switch folder was left in place`,
				LOG_CONTEXT
			);
			continue;
		}
		try {
			const next = await migrateAgent(session, getAppUserDataDir());
			if (next) migrated.set(session.id, next);
		} catch (error) {
			logger.error(`Provider knowledge migration failed for ${session.name}`, LOG_CONTEXT, error);
			void captureException(error, { operation: 'migration:providerKnowledgeBinding' });
		}
	}
	if (migrated.size === 0) return;
	sessionsStore.set(
		'sessions',
		(sessionsStore.get('sessions', []) as StoredSession[]).map((s) => migrated.get(s.id) ?? s)
	);
	logger.info(
		`Returned ${migrated.size} agent(s) to their real project memory: ${[...migrated.values()].map((s) => s.name).join(', ')}`,
		LOG_CONTEXT
	);
}
