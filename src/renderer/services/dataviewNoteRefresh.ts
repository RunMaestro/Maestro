/**
 * dataviewNoteRefresh - the Dataview blocks of a whole note: which ones it has, running all of them again, and
 * doing that for a note that is not open (`maestro-cli dataview refresh`). The refresh button in File Preview and
 * the CLI both end in {@link refreshDataviewBlocks}.
 */

import {
	dataviewContentHash,
	dataviewJsGuestFailureText,
	extractDataviewBlocks,
	type DataviewNoteRefreshOutcome,
	type DataviewNoteRefreshProblem,
	type DataviewNoteRefreshRequest,
} from '../../shared/dataview';
import { resolveDataviewJsRunPolicy } from '../hooks/file/useDataviewJsRunPolicy';
import { cachedResourceError, readCachedResource } from '../hooks/utils/useCachedResource';
import {
	dataviewBlockKey,
	dataviewBlockOf,
	dataviewBlocksKept,
	renderDataviewBlock,
	type DataviewBlockSource,
	type DataviewJsAnswer,
	type DataviewNoteSource,
	type DataviewQueryAnswer,
} from './dataviewBlockRenders';

/** One block of a note, and the 1-based line its fence opens on. */
export interface DataviewNoteBlock {
	block: DataviewBlockSource;
	line: number;
}

/** A cheap look before the note is parsed: most notes have no such fence. */
const MAY_HOLD_BLOCK = /(?:`{3}|~{3})[ \t]*(?:dataview|dataviewjs|tasks)\b/;

/** Every Dataview block of a note's text, top to bottom. */
export function dataviewNoteBlocks(note: DataviewNoteSource, content: string): DataviewNoteBlock[] {
	if (!MAY_HOLD_BLOCK.test(content)) return [];
	return extractDataviewBlocks(content).map(({ language, source, line }) => ({
		block: dataviewBlockOf(note, language, source),
		line,
	}));
}

/** Whether a refresh may run the block: any query, a script of a trusted vault, or one the user ran once. */
export function mayRunDataviewBlock(block: DataviewBlockSource, scriptsRun: boolean): boolean {
	return (
		block.language !== 'dataviewjs' ||
		scriptsRun ||
		readCachedResource(dataviewBlockKey(block)) !== undefined
	);
}

/** Run blocks again whatever is kept, and wait until their new outputs are on disk. */
export async function refreshDataviewBlocks(blocks: readonly DataviewBlockSource[]): Promise<void> {
	await Promise.all(blocks.map(renderDataviewBlock));
	await dataviewBlocksKept(blocks);
}

/** Why the block's last run gave no output, or null when it gave one. */
function problemOf(block: DataviewBlockSource): string | null {
	const key = dataviewBlockKey(block);
	const error = cachedResourceError(key);
	if (error !== null) return error;
	const answer = readCachedResource<DataviewQueryAnswer | DataviewJsAnswer>(key);
	if (!answer) return 'The block did not run.';
	if ('result' in answer) return answer.result.kind === 'error' ? answer.result.message : null;
	if (!answer.problem) return answer.renderedAt === null ? 'This window cannot run scripts.' : null;
	return answer.problem.kind === 'script'
		? answer.problem.message
		: dataviewJsGuestFailureText(answer.problem.kind);
}

/** Refresh a note main names, open or not. */
export async function refreshDataviewNoteFile(
	request: DataviewNoteRefreshRequest
): Promise<DataviewNoteRefreshOutcome> {
	const { filePath, agentId, sshRemoteId } = request;
	const content = await window.maestro.fs.readFile(filePath, sshRemoteId ?? undefined);
	if (content === null) return { error: `Dataview: ${filePath} could not be read.`, problems: [] };
	const note = { agentId, filePath, contentHash: dataviewContentHash(content) };
	const blocks = dataviewNoteBlocks(note, content);
	const policy = blocks.some(({ block }) => block.language === 'dataviewjs')
		? await resolveDataviewJsRunPolicy(note)
		: 'disabled';

	const problems: DataviewNoteRefreshProblem[] = [];
	const report = ({ block, line }: DataviewNoteBlock, message: string) =>
		problems.push({ language: block.language, line, message });

	const runnable = blocks.filter(
		({ block }) =>
			(policy !== 'disabled' || block.language !== 'dataviewjs') &&
			mayRunDataviewBlock(block, policy === 'run')
	);
	await refreshDataviewBlocks(runnable.map(({ block }) => block));
	for (const entry of blocks) {
		if (runnable.includes(entry)) {
			const message = problemOf(entry.block);
			if (message !== null) report(entry, message);
		} else if (policy === 'disabled') {
			report(entry, 'DataviewJS is turned off in the Obsidian Compatibility settings.');
		} else {
			report(entry, 'The vault is not trusted, so its scripts do not run (dataview trust).');
		}
	}
	return { problems };
}
