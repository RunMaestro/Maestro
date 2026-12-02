import * as fs from 'fs/promises';
import * as path from 'path';
import { readMemoryFile } from '../memory-manager';
import { hasGitMetadataSegment, normalizeRootRelativePath } from '../../shared/pathContainment';
import { isPathWithin, foldPathCase } from '../utils/real-path-containment';

import type { CodexMemorySourceRef } from '../../shared/codexMemory';
export type { CodexMemorySourceRef } from '../../shared/codexMemory';

export interface CodexMemorySource {
	sourceAgentId: string;
	codexHome: string;
	remoteId?: string | null;
}

function sourceHome(source: CodexMemorySource): string {
	if (source.remoteId !== undefined) throw new Error('Remote Codex memory resolution unavailable');
	return path.resolve(source.codexHome);
}

function ref(
	source: CodexMemorySource,
	home: string,
	root: string,
	relativePath: string
): CodexMemorySourceRef {
	return {
		sourceAgentId: source.sourceAgentId,
		provider: 'codex',
		location: { kind: 'local' },
		codexHome: home,
		memoryRoot: root,
		relativePath,
	};
}

async function resolveRoot(home: string): Promise<string> {
	return fs.realpath(path.join(home, 'memories'));
}

function validateRelative(relativePath: string): void {
	if (
		!relativePath ||
		normalizeRootRelativePath(relativePath) !== relativePath ||
		relativePath.split('/').some((segment) => segment.startsWith('.')) ||
		!relativePath.toLowerCase().endsWith('.md')
	)
		throw new Error('Unsafe Codex memory path');
}

async function resolveFile(source: CodexMemorySource, relativePath: string) {
	validateRelative(relativePath);
	const home = sourceHome(source);
	const root = await resolveRoot(home);
	const resolved = await fs.realpath(path.join(root, relativePath));
	if (
		!isPathWithin(foldPathCase(resolved), foldPathCase(root)) ||
		hasGitMetadataSegment(path.relative(root, resolved))
	)
		throw new Error('Codex memory path escapes root');
	if (!(await fs.stat(resolved)).isFile()) throw new Error('Codex memory is not a file');
	return { resolved, sourceRef: ref(source, home, root, relativePath) };
}

/** Revalidate a displayed source against the effective home without rereading its text. */
export async function resolveCodexMemorySourceRef(source: CodexMemorySource, relativePath: string) {
	return (await resolveFile(source, relativePath)).sourceRef;
}

export async function readCodexMemory(
	source: CodexMemorySource,
	relativePath: string,
	maxBytes?: number
) {
	const { resolved, sourceRef } = await resolveFile(source, relativePath);
	return { content: await readMemoryFile(resolved, maxBytes), sourceRef };
}
