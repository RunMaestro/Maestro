/**
 * Read an agent's start context out of the transcripts Claude Code kept.
 *
 * Read only, bounded and run once per request: it lists one project folder of
 * one provider account, takes the newest transcripts of the window, and folds
 * each through the `claude-start-context` parse task. What the figures mean is
 * `src/shared/startContext.ts`.
 *
 * Electron-free, so `maestro-cli` imports it. The caller says where a parse
 * runs: the app gives the worker pool, the CLI its own thread.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { encodeClaudeProjectPath } from '../shared/pathUtils';
import {
	START_CONTEXT_DEFAULT_DAYS,
	summarizeStartContext,
	type StartContextParse,
	type StartContextReport,
} from '../shared/startContext';
import { isMissingFileError } from './storage/transcript-read';
import { mapWithConcurrency } from './utils/concurrency';
import type { TranscriptParseTask } from './transcript-parse/transcript-parse-tasks';

/** The newest transcripts read. More sessions than this do not move an average. */
export const START_CONTEXT_MAX_FILES = 60;
/** The parse pool's own ceiling, so a report never holds the whole queue. */
const PARSE_CONCURRENCY = 4;
const DAY_MS = 86_400_000;

export type StartContextTask = Extract<TranscriptParseTask, { kind: 'claude-start-context' }>;

export interface StartContextTarget {
	toolType: string;
	/** The folder the agent's process runs in. */
	cwd: string;
	/** Absolute provider account dir. */
	accountDir?: string;
	/** The agent runs on an SSH remote, so its transcripts are on another host. */
	remote?: boolean;
}

export interface StartContextOptions {
	parse: (task: StartContextTask) => Promise<StartContextParse>;
	days?: number;
	now?: number;
}

/** The project's transcripts changed since `since`, newest first. */
async function listTranscripts(folder: string, since: number): Promise<string[]> {
	let names: string[];
	try {
		names = await fs.readdir(folder);
	} catch (error) {
		if (isMissingFileError(error)) return [];
		throw error;
	}
	const files = await mapWithConcurrency(
		names.filter((name) => name.endsWith('.jsonl')),
		32,
		async (name) => {
			const filePath = path.join(folder, name);
			try {
				return { filePath, mtimeMs: (await fs.stat(filePath)).mtimeMs };
			} catch (error) {
				// Removed between the listing and the stat.
				if (isMissingFileError(error)) return { filePath, mtimeMs: 0 };
				throw error;
			}
		}
	);
	return files
		.filter((file) => file.mtimeMs >= since)
		.sort((a, b) => b.mtimeMs - a.mtimeMs)
		.map((file) => file.filePath);
}

export async function collectStartContext(
	target: StartContextTarget,
	options: StartContextOptions
): Promise<StartContextReport> {
	if (target.toolType !== 'claude-code') {
		return {
			state: 'unavailable',
			reason: 'Measured for Claude Code only: it is the one provider that records what it loaded.',
		};
	}
	if (target.remote) {
		return {
			state: 'unavailable',
			reason: 'This agent runs on an SSH remote, and its transcripts are on that host.',
		};
	}
	if (!target.accountDir) {
		return { state: 'unavailable', reason: "This agent's Claude account folder is not known." };
	}

	const days = options.days ?? START_CONTEXT_DEFAULT_DAYS;
	const since = (options.now ?? Date.now()) - days * DAY_MS;
	const folder = path.join(target.accountDir, 'projects', encodeClaudeProjectPath(target.cwd));
	const files = await listTranscripts(folder, since);
	const chosen = files.slice(0, START_CONTEXT_MAX_FILES);
	let unreadableFiles = 0;
	const parsed = await mapWithConcurrency(chosen, PARSE_CONCURRENCY, async (filePath) => {
		try {
			return await options.parse({ kind: 'claude-start-context', filePath });
		} catch {
			// One transcript that cannot be read is counted and named in the
			// report. It must not cost the user the other fifty-nine.
			unreadableFiles += 1;
			return null;
		}
	});
	const sessions = parsed.flatMap((result) =>
		result?.state === 'fresh' && result.session.startedAt >= since ? [result.session] : []
	);
	return summarizeStartContext(sessions, {
		days,
		omittedFiles: files.length - chosen.length,
		unreadableFiles,
	});
}
