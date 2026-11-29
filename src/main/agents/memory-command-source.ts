import { createHash } from 'crypto';
import { realpath } from 'fs/promises';
import path from 'path';
import { assertTranslationTarget } from '../../shared/maestro-lib/translation/resource-projections';
import { realpathThroughAncestor } from '../utils/real-path-containment';
import { canonicalJson } from '../../shared/canonicalJson';
import type { MemoryTarget } from '../../shared/agentMemory';
import type { MemoryCommandSourceRef } from '../../shared/memoryCommandDraft';
import { resolveMemoryEntryForDraft, type MemoryLayout } from '../memory-manager';
import {
	readCodexMemory,
	resolveCodexMemorySourceRef,
	type CodexMemorySource,
} from './codex-memory';

export type MemoryCommandSource =
	| CodexMemorySource
	| { sourceAgentId: string; provider: string; projectPath: string; layout: MemoryLayout };

export function createMemoryCommandSourceResolver(
	getSession: (id: string) => { toolType: string; projectRoot?: string; cwd: string } | undefined,
	resolveLayout: (target: MemoryTarget) => Promise<MemoryLayout>
) {
	return async (
		sourceAgentId: string,
		displayedTarget?: MemoryTarget
	): Promise<MemoryCommandSource> => {
		const session = getSession(sourceAgentId);
		if (!session) throw new Error('Memory source agent not found');
		const projectPath = session.projectRoot || session.cwd;
		if (
			displayedTarget &&
			(displayedTarget.toolType !== session.toolType ||
				path.resolve(displayedTarget.projectPath) !== path.resolve(projectPath))
		)
			throw new Error('Memory scope does not match the selected local agent');
		const layout = await resolveLayout({
			agentId: sourceAgentId,
			toolType: session.toolType,
			projectPath,
		});
		if (session.toolType === 'codex' && layout.scope === 'account' && !layout.boundKnowledge)
			return { sourceAgentId, codexHome: path.dirname(layout.directoryPath) };
		if (!layout.boundKnowledge && (session.toolType !== 'claude-code' || !layout.accountDir))
			throw new Error('Memory source unavailable');
		return { sourceAgentId, provider: session.toolType, projectPath, layout };
	};
}

/** Persistent config identity, excluding the viewer layout's behavioral callbacks. */
export function memoryCommandSourceIdentity(source: MemoryCommandSource | undefined): string {
	if (!source) return '';
	if ('codexHome' in source) return canonicalJson(source);
	const { sourceAgentId, provider, projectPath, layout } = source;
	return canonicalJson({
		sourceAgentId,
		provider,
		projectPath,
		directoryPath: layout.directoryPath,
		accountDir: layout.accountDir,
		realAccountDir: layout.accountDir ? realpathThroughAncestor(layout.accountDir) : undefined,
		boundKnowledge: layout.boundKnowledge,
	});
}

async function resolveProjectEntry(
	source: Exclude<MemoryCommandSource, CodexMemorySource>,
	relativePath: string
) {
	const entry = await resolveMemoryEntryForDraft(source.layout, relativePath);
	if (source.layout.boundKnowledge)
		await assertTranslationTarget(entry.filename, await realpath(source.projectPath));
	const sourceRef: MemoryCommandSourceRef = {
		sourceAgentId: source.sourceAgentId,
		provider: source.provider,
		location: { kind: 'local' },
		kind: source.layout.boundKnowledge ? 'translated-knowledge' : 'claude-project',
		relativePath,
		binding: createHash('sha256')
			.update(canonicalJson([memoryCommandSourceIdentity(source), entry.root, entry.filename]))
			.digest('hex'),
	};
	return { sourceRef, read: entry.read };
}

export async function resolveMemoryCommandSourceRef(
	source: MemoryCommandSource,
	relativePath: string
) {
	if ('codexHome' in source) return resolveCodexMemorySourceRef(source, relativePath);
	return (await resolveProjectEntry(source, relativePath)).sourceRef;
}

export async function readMemoryCommandSource(
	source: MemoryCommandSource,
	relativePath: string,
	maxBytes?: number
) {
	if ('codexHome' in source) return readCodexMemory(source, relativePath, maxBytes);
	const { sourceRef, read } = await resolveProjectEntry(source, relativePath);
	return { sourceRef, content: await read(maxBytes) };
}
