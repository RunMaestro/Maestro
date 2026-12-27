/**
 * dataviewBlockRenders - the one owner of every Dataview block's output in a window: `dataview` and `tasks`
 * queries and `dataviewjs` scripts alike.
 *
 * A block on screen shows a render; it does not own one. The render lives here, in the module-level resource
 * cache (`useCachedResource`), keyed by agent, note, language, and source. So switching tab, agent, or file ends no
 * run: it finishes, lands in memory and on disk (`dataview:renderCachePut`), and a block that comes back shows
 * the output or joins the run still going.
 *
 * - {@link ensureDataviewBlock}: make a block's output exist and be current. What memory or the render cache holds
 *   for this text of the note shows at once; main then says whether anything in the vault changed since
 *   (`dataview:renderCacheCheck`), and only then does the block run again.
 * - {@link renderDataviewBlock}: run it now, whatever is kept (the refresh button, a task that was ticked).
 * - {@link rerunDataviewBlockAfterChange}: a `dataview:changed` event reached a block on screen.
 *
 * Every one of them joins a run in flight, so a block never runs twice at once.
 *
 * A block with no note version (an agent's message) and the browser build, which has no render cache, keep their
 * output in memory only, and run on every mount.
 */

import {
	isDataviewJsCachedOutput,
	reviveDataviewResult,
	type DataviewJsCachedOutput,
	type DataviewJsGuestFailure,
	type DataviewQueryResponse,
	type DataviewRenderCacheKey,
	type DataviewRenderKind,
	type DataviewResult,
	type RevivedDataviewResult,
} from '../../shared/dataview';
import {
	cachedResourceFetch,
	readCachedResource,
	revalidateCachedResource,
	writeCachedResource,
} from '../hooks/utils/useCachedResource';
import { ipcErrorMessage } from '../utils/ipcErrorMessage';
import { logger } from '../utils/logger';
import { isWebDesktop } from '../utils/runtimeContext';
import { dataviewJsHostReady, runDataviewJsInBackground } from './dataviewJsBackgroundRuns';

const LOG_CONTEXT = 'Dataview';

/** The note (or message) a block sits in, as its render is keyed. */
export interface DataviewNoteSource {
	agentId: string;
	/** Null for an agent's message, which is no note. */
	filePath: string | null;
	/** `dataviewContentHash()` of the note's text. Without one, nothing is kept on disk. */
	contentHash?: string;
}

/** One block of one text of a note. Build it with {@link dataviewBlockOf}. */
export interface DataviewBlockSource extends DataviewNoteSource {
	language: DataviewRenderKind;
	source: string;
}

interface AnswerBase {
	root: string;
	sshRemoteId: string | null;
	/** The index revision the output is current at; -1 for a kept output nobody has checked yet. */
	revision: number;
	/** When the output was rendered (ms since epoch). Null when nothing was. */
	renderedAt: number | null;
}

/** The answer of a `dataview` or `tasks` block. */
export type DataviewQueryAnswer = DataviewQueryResponse<RevivedDataviewResult> & AnswerBase;

/** What stopped a script. After anything but its own error, only the user or an edit runs it again. */
export type DataviewJsRunProblem =
	| { kind: 'script'; message: string }
	| { kind: DataviewJsGuestFailure };

/** The answer of a `dataviewjs` block. */
export interface DataviewJsAnswer extends AnswerBase, Omit<DataviewJsCachedOutput, 'html'> {
	/** The output, to paint into a guest. Null when only a live run can show it (a canvas, or too much of it). */
	html: string | null;
	problem: DataviewJsRunProblem | null;
	/** Set when a block on screen ran the script itself rather than the background host. */
	ranInBlock?: boolean;
}

type BlockAnswer = DataviewQueryAnswer | DataviewJsAnswer;

/** What a window without a background host answers for a script: the block has to run it itself. */
const RUN_IN_BLOCK: DataviewJsAnswer = {
	root: '',
	sshRemoteId: null,
	path: '',
	revision: -1,
	renderedAt: null,
	html: null,
	height: 0,
	problem: null,
};

/** The text of the note each key's answer in the resource cache was computed for. */
const answeredVersions = new Map<string, string>();
/** Cache writes in flight by key: a check or a status read must see what the last run kept. */
const pendingPuts = new Map<string, Promise<void>>();
/** The {@link ensureDataviewBlock} in flight by key. */
const settling = new Map<string, { version: string | null; done: Promise<void> }>();

/** Forget which versions were answered (tests). */
export function clearDataviewBlockRenders(): void {
	answeredVersions.clear();
	pendingPuts.clear();
	settling.clear();
}

/** A block of `note`. Line endings are normalized, so every scan of the same note names the same block. */
export function dataviewBlockOf(
	note: DataviewNoteSource,
	language: DataviewRenderKind,
	source: string
): DataviewBlockSource {
	return {
		agentId: note.agentId,
		filePath: note.filePath,
		contentHash: note.contentHash,
		language,
		source: source.replace(/\r\n?/g, '\n'),
	};
}

/** The block's key in the resource cache. The note's version is no part of it: an edit keeps the old output shown. */
export function dataviewBlockKey(block: DataviewBlockSource): string {
	return JSON.stringify([
		'dataview:block',
		block.agentId,
		block.filePath,
		block.source,
		block.language,
	]);
}

/** The version of the note the block's output is kept for, or null when it is kept in memory only. */
export function dataviewBlockVersion(block: DataviewBlockSource): string | null {
	return block.filePath && block.contentHash && !isWebDesktop() ? block.contentHash : null;
}

function cacheKeyOf(block: DataviewBlockSource, contentHash: string): DataviewRenderCacheKey {
	return {
		filePath: block.filePath!,
		agentId: block.agentId,
		contentHash,
		kind: block.language,
		source: block.source,
	};
}

/** Whether memory holds the block's answer for this version of the note. */
function isAnswered(key: string, version: string): boolean {
	return answeredVersions.get(key) === version && readCachedResource(key) !== undefined;
}

/** Whether a render-cache hit is a query response this version can show. */
function isCachedQueryResponse(value: unknown): value is DataviewQueryResponse<DataviewResult> {
	if (!value || typeof value !== 'object') return false;
	const record = value as Record<string, unknown>;
	const result = record.result as Record<string, unknown> | null | undefined;
	return (
		typeof record.root === 'string' &&
		typeof record.path === 'string' &&
		!!result &&
		typeof result === 'object' &&
		typeof result.kind === 'string'
	);
}

/** The output a past run left on disk for this version of the note, or null. */
async function readKept(block: DataviewBlockSource, version: string): Promise<BlockAnswer | null> {
	try {
		const hit = await window.maestro.dataview.renderCacheGet(cacheKeyOf(block, version));
		if (!hit) return null;
		const { value, renderedAt } = hit;
		if (block.language === 'dataviewjs') {
			return isDataviewJsCachedOutput(value)
				? { ...value, revision: -1, renderedAt, problem: null }
				: null;
		}
		return isCachedQueryResponse(value)
			? { ...value, result: reviveDataviewResult(value.result), revision: -1, renderedAt }
			: null;
	} catch (error) {
		logger.warn(`Dataview render cache read failed: ${ipcErrorMessage(error)}`, LOG_CONTEXT);
		return null;
	}
}

/** Keep a run's output on disk. Never rejects: a block whose output was not kept runs again next time. */
function keep(
	block: DataviewBlockSource,
	version: string,
	answer: Pick<AnswerBase, 'root' | 'revision'>,
	value: unknown
): void {
	const key = dataviewBlockKey(block);
	const put = window.maestro.dataview
		.renderCachePut({
			...cacheKeyOf(block, version),
			value,
			root: answer.root,
			revision: answer.revision,
		})
		.then(
			() => undefined,
			(error: unknown) =>
				logger.warn(`Dataview render cache write failed: ${ipcErrorMessage(error)}`, LOG_CONTEXT)
		)
		.finally(() => {
			if (pendingPuts.get(key) === put) pendingPuts.delete(key);
		});
	pendingPuts.set(key, put);
}

function keepJsAnswer(
	block: DataviewBlockSource,
	version: string | null,
	answer: DataviewJsAnswer
): void {
	if (version === null || answer.html === null || answer.problem) return;
	const { root, sshRemoteId, path, html, height, omittedListPages } = answer;
	const value: DataviewJsCachedOutput = {
		root,
		sshRemoteId,
		path,
		html,
		height,
		...(omittedListPages === undefined ? {} : { omittedListPages }),
	};
	keep(block, version, answer, value);
}

async function runQuery(
	block: DataviewBlockSource,
	language: 'dataview' | 'tasks',
	version: string | null
): Promise<DataviewQueryAnswer> {
	const { filePath, agentId, source } = block;
	const response = await window.maestro.dataview.query({ filePath, source, agentId, language });
	// An error is not worth keeping: the next start of the app should try again.
	if (version !== null && response.result.kind !== 'error') {
		keep(block, version, response, response);
	}
	return { ...response, result: reviveDataviewResult(response.result), renderedAt: Date.now() };
}

/** Run a block and answer its output. The one place a block's query or script starts. */
async function runBlock(block: DataviewBlockSource, version: string | null): Promise<BlockAnswer> {
	const key = dataviewBlockKey(block);
	let answer: BlockAnswer;
	try {
		if (block.language !== 'dataviewjs') {
			answer = await runQuery(block, block.language, version);
		} else if (await dataviewJsHostReady()) {
			answer = await runDataviewJsInBackground(key, block);
			keepJsAnswer(block, version, answer);
		} else {
			answer = RUN_IN_BLOCK;
		}
	} catch (error) {
		throw new Error(ipcErrorMessage(error));
	}
	if (version !== null && answer !== RUN_IN_BLOCK) answeredVersions.set(key, version);
	return answer;
}

/**
 * Run a block now and show the new output, keeping the old one on screen meanwhile. Joins a run of the same
 * version already in flight. Never rejects: a failure is on the block's entry.
 */
export async function renderDataviewBlock(block: DataviewBlockSource): Promise<void> {
	const key = dataviewBlockKey(block);
	const version = dataviewBlockVersion(block);
	const inFlight = cachedResourceFetch(key);
	if (inFlight) {
		await inFlight;
		if (version === null || isAnswered(key, version)) return;
	}
	await revalidateCachedResource(key, () => runBlock(block, version));
}

/** Whether the answer in memory is still what a run would give. A check that fails keeps what is shown. */
async function isCurrent(block: DataviewBlockSource, version: string): Promise<boolean> {
	const key = dataviewBlockKey(block);
	const shown = readCachedResource<BlockAnswer>(key);
	if (!shown) return false;
	await pendingPuts.get(key);
	let revision: number | null;
	try {
		revision = await window.maestro.dataview.renderCacheCheck({
			...cacheKeyOf(block, version),
			...(shown.revision >= 0 ? { revision: shown.revision } : {}),
		});
	} catch (error) {
		logger.warn(`Dataview could not check a kept output: ${ipcErrorMessage(error)}`, LOG_CONTEXT);
		return true;
	}
	if (revision === null) return false;
	// Later change events compare with the state the output was checked against.
	if (readCachedResource(key) === shown && shown.revision !== revision) {
		writeCachedResource(key, { ...shown, revision });
	}
	return true;
}

/** Whether an answer is a script's output that only a run in the block itself can show. */
export function needsLiveRun(answer: BlockAnswer | undefined): boolean {
	return !!answer && 'problem' in answer && answer.html === null && answer.problem === null;
}

async function settle(block: DataviewBlockSource, version: string | null): Promise<void> {
	if (version === null) return renderDataviewBlock(block);
	const key = dataviewBlockKey(block);
	await cachedResourceFetch(key);
	if (!isAnswered(key, version)) {
		const kept = await readKept(block, version);
		// A run that started meanwhile answers better than the file did.
		if (!kept || cachedResourceFetch(key)) return renderDataviewBlock(block);
		answeredVersions.set(key, version);
		writeCachedResource(key, kept);
	}
	// Output only a live run can show runs in the block's own guest whenever it is on screen.
	if (needsLiveRun(readCachedResource<BlockAnswer>(key))) return;
	if (!(await isCurrent(block, version))) await renderDataviewBlock(block);
}

/**
 * Make sure the block has a current output, showing what is kept meanwhile (see the module comment). Calls for one
 * block share one pass. Resolves when it is done, whoever still watches. Never rejects.
 */
export function ensureDataviewBlock(block: DataviewBlockSource): Promise<void> {
	const key = dataviewBlockKey(block);
	const version = dataviewBlockVersion(block);
	const pending = settling.get(key);
	if (pending) {
		return pending.version === version
			? pending.done
			: pending.done.then(() => ensureDataviewBlock(block));
	}
	const done = settle(block, version).finally(() => {
		if (settling.get(key)?.done === done) settling.delete(key);
	});
	settling.set(key, { version, done });
	return done;
}

/** Whether a script was stopped by the sandbox. A save elsewhere does not start it again; the user does. */
function isHalted(answer: BlockAnswer): boolean {
	return 'problem' in answer && answer.problem !== null && answer.problem.kind !== 'script';
}

/**
 * The vault reached `revision` while the block is on screen: run it again, unless a run that began in the meantime
 * already read that state.
 */
export async function rerunDataviewBlockAfterChange(
	block: DataviewBlockSource,
	revision: number
): Promise<void> {
	const key = dataviewBlockKey(block);
	await settling.get(key)?.done;
	await cachedResourceFetch(key);
	const shown = readCachedResource<BlockAnswer>(key);
	if (!shown || shown.revision >= revision || isHalted(shown)) return;
	await renderDataviewBlock(block);
}

/** A script ran in the block's own guest (see {@link DataviewJsAnswer.html}): its output is the block's now. */
export function recordDataviewJsRender(block: DataviewBlockSource, answer: DataviewJsAnswer): void {
	const key = dataviewBlockKey(block);
	const version = dataviewBlockVersion(block);
	if (version !== null) answeredVersions.set(key, version);
	keepJsAnswer(block, version, answer);
	writeCachedResource(key, answer);
}

/** Resolves once every output of these blocks that is on its way to disk has landed. */
export async function dataviewBlocksKept(blocks: readonly DataviewBlockSource[]): Promise<void> {
	await Promise.all(blocks.map((block) => pendingPuts.get(dataviewBlockKey(block))));
}
