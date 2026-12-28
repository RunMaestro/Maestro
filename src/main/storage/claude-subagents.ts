/**
 * The subagents of one Claude Code session, read from the files Claude Code keeps
 * beside its transcript, on this machine or over SSH. The parsing is shared
 * (`src/shared/subagents/claudeSubagentTranscript.ts`); this file only gets the text.
 *
 * A session with no subagent folder has none. A folder or a host that cannot be
 * read rejects, so the view says so instead of showing an empty list.
 *
 * Every time that leaves this file is on this machine's clock, which is the one the tab's
 * turns are timed by.
 */

import fs from 'fs/promises';
import path from 'path';
import { claudeSubagentDir } from '../../shared/claudeSessionUsage';
import {
	createClaudeSubagentReader,
	parseClaudeSubagentRecord,
	SUBAGENT_END_PATTERN,
	SUBAGENT_TIME_PATTERN,
} from '../../shared/subagents/claudeSubagentTranscript';
import type { SubagentDetail, SubagentRecord } from '../../shared/subagents/types';
import type { SshRemoteConfig } from '../../shared/types';
import { LOCAL_SESSION_READ_CONCURRENCY, mapWithConcurrency } from '../utils/concurrency';
import { readMetaFilesRemote, type RemoteClockOffset } from '../utils/remote-fs';
import {
	forEachLocalTranscriptLine,
	isMissingFileError,
	readLocalTranscript,
	readRemoteTranscript,
} from './transcript-read';

const META_SUFFIX = '.meta.json';
const TRANSCRIPT_SUFFIX = '.jsonl';
const FILE_PREFIX = 'agent-';
/** Finished transcripts kept as facts, so a poll re-reads only the ones that grew. */
const MAX_CACHED_TRANSCRIPTS = 500;

const factPattern = new RegExp(`${SUBAGENT_TIME_PATTERN}|${SUBAGENT_END_PATTERN}`, 'g');
const factCache = new Map<string, { stamp: string; matches: string[] }>();

const OWN_CLOCK: RemoteClockOffset = { offsetMs: 0, errorMs: 0 };

/** Subagents as their files state them, and the clock those files were written by. */
interface SubagentListing {
	records: (SubagentRecord | null)[];
	/** Undefined when the clock could not be read: the times then say nothing here. */
	clock?: RemoteClockOffset;
}

const agentIdOf = (stem: string): string =>
	stem.startsWith(FILE_PREFIX) ? stem.slice(FILE_PREFIX.length) : stem;

/** The remote folder of a session's subagents. POSIX whatever this machine runs. */
const remoteSubagentDir = (sessionFile: string): string =>
	`${sessionFile.replace(/\.jsonl$/, '')}/subagents`;

/** The pattern matches of a local transcript, or none when it is not written yet. */
async function readLocalFacts(transcript: string): Promise<string[]> {
	let stamp: string;
	try {
		const stat = await fs.stat(transcript);
		stamp = `${stat.size}:${stat.mtimeMs}`;
	} catch (error) {
		if (isMissingFileError(error)) return [];
		throw error;
	}
	const cached = factCache.get(transcript);
	if (cached?.stamp === stamp) return cached.matches;

	const matches: string[] = [];
	await forEachLocalTranscriptLine(transcript, (line) => {
		for (const [match] of line.matchAll(factPattern)) matches.push(match);
	});
	factCache.delete(transcript);
	factCache.set(transcript, { stamp, matches });
	if (factCache.size > MAX_CACHED_TRANSCRIPTS) {
		factCache.delete(factCache.keys().next().value as string);
	}
	return matches;
}

async function listLocal(sessionFile: string): Promise<(SubagentRecord | null)[]> {
	const dir = claudeSubagentDir(sessionFile);
	let names: string[];
	try {
		names = await fs.readdir(dir);
	} catch (error) {
		if (isMissingFileError(error)) return [];
		throw error;
	}
	return mapWithConcurrency(
		names.filter((name) => name.endsWith(META_SUFFIX)),
		LOCAL_SESSION_READ_CONCURRENCY,
		async (name) => {
			const stem = name.slice(0, -META_SUFFIX.length);
			const meta = await readLocalTranscript(path.join(dir, name));
			if (meta === null) return null;
			const facts = await readLocalFacts(path.join(dir, `${stem}${TRANSCRIPT_SUFFIX}`));
			return parseClaudeSubagentRecord(agentIdOf(stem), meta, facts);
		}
	);
}

async function listRemote(
	sessionFile: string,
	sshConfig: SshRemoteConfig
): Promise<SubagentListing> {
	const result = await readMetaFilesRemote(remoteSubagentDir(sessionFile), sshConfig, {
		metaSuffix: META_SUFFIX,
		dataSuffix: TRANSCRIPT_SUFFIX,
		edgePattern: SUBAGENT_TIME_PATTERN,
		tailPattern: SUBAGENT_END_PATTERN,
	});
	if (!result.success || !result.data) {
		throw new Error(result.error || 'The remote subagent folder could not be read');
	}
	const { files, clock } = result.data;
	return {
		records: files.map(({ stem, meta, matches }) =>
			parseClaudeSubagentRecord(agentIdOf(stem), meta, matches)
		),
		clock,
	};
}

/** A session's subagents, oldest first, and what puts another time of their files on this clock. */
async function listOnOwnClock(sessionFile: string, sshConfig?: SshRemoteConfig) {
	const { records, clock }: SubagentListing = sshConfig
		? await listRemote(sessionFile, sshConfig)
		: { records: await listLocal(sessionFile), clock: OWN_CLOCK };
	const toOwnClock = (time: number | undefined): number | undefined =>
		time === undefined || !clock ? undefined : time + clock.offsetMs;
	return {
		toOwnClock,
		records: records
			.filter((record): record is SubagentRecord => record !== null)
			.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
			.map((record) => ({
				...record,
				startedAt: toOwnClock(record.startedAt),
				lastActivityAt: toOwnClock(record.lastActivityAt),
				...(clock?.errorMs ? { timeErrorMs: clock.errorMs } : {}),
			})),
	};
}

/** Every subagent of a session, oldest first. */
export async function listClaudeSubagents(
	sessionFile: string,
	sshConfig?: SshRemoteConfig
): Promise<SubagentRecord[]> {
	return (await listOnOwnClock(sessionFile, sshConfig)).records;
}

/** One subagent's prompt, steps and answer, or null when no file names that tool call. */
export async function readClaudeSubagent(
	sessionFile: string,
	toolCallId: string,
	sshConfig?: SshRemoteConfig
): Promise<SubagentDetail | null> {
	const { records, toOwnClock } = await listOnOwnClock(sessionFile, sshConfig);
	const record = records.find((candidate) => candidate.toolCallId === toolCallId);
	if (!record) return null;

	const reader = createClaudeSubagentReader();
	const fileName = `${FILE_PREFIX}${record.agentId}${TRANSCRIPT_SUFFIX}`;
	if (sshConfig) {
		const file = `${remoteSubagentDir(sessionFile)}/${fileName}`;
		const content = await readRemoteTranscript(file, sshConfig);
		for (const line of (content ?? '').split('\n')) reader.push(line);
	} else {
		await forEachLocalTranscriptLine(path.join(claudeSubagentDir(sessionFile), fileName), (line) =>
			reader.push(line)
		);
	}
	const detail = reader.finish(record);
	return {
		...detail,
		steps: detail.steps.map((step) => ({ ...step, timestamp: toOwnClock(step.timestamp) })),
	};
}
