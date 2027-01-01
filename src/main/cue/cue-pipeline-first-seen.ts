/**
 * When each Cue pipeline was first seen on this install.
 *
 * A pipeline is not an object on disk: it is the set of subscriptions sharing a
 * pipeline key, and `cue.yaml` carries no creation date. So the engine writes
 * down the moment it first loads a pipeline name, and the Pipeline List sorts
 * newest first on that.
 *
 * A name the record does not hold yet can still be old: every pipeline is, on
 * the first launch with this record, and so is one in a project that was just
 * added. Each name therefore takes the earliest proof that the pipeline
 * existed: now, the last write of a file that holds it, or the day of its first
 * recorded run.
 *
 * A rename is read from the subscriptions, whose names never change with the
 * pipeline's: when a file's subscriptions move to a new name and the old one is
 * gone from that file, the new name takes the old date. That covers the
 * Pipeline List, the graph editor, and an edit by hand without any of them
 * having to report it.
 *
 * A date is never dropped because its pipeline is missing: a `cue.yaml` that is
 * briefly absent or invalid must not make its pipelines look new again. The
 * price is that a pipeline deleted and built again under the same name keeps
 * its first date.
 *
 * No Electron imports: the CLI bundles this module to read the record with the
 * desktop app closed.
 */

import * as fs from 'fs';
import * as path from 'path';
import { atomicWriteFileSync } from '../../shared/crossProcessLock';
import { pipelineKeyForSubscription } from '../../shared/cue/subscription-id';
import type { CueSubscription } from '../../shared/cue/contracts';
import { resolveUserDataDir } from '../../shared/userDataDir';
import { captureException } from '../utils/sentry';
import { resolveCueConfigPath } from './config/cue-config-repository';

const FILE_NAME = 'cue-pipeline-first-seen.json';

/** Pipeline name to epoch ms. */
export type PipelineFirstSeen = ReadonlyMap<string, number>;

/** One subscription of a pipeline, with the agents it runs on. */
export interface PipelineMember {
	subscription: string;
	sessionIds: readonly string[];
}

/** Pipeline name to its subscriptions, which identify runs recorded without a pipeline. */
export type PipelineRunQuery = ReadonlyMap<string, readonly PipelineMember[]>;

/** Start of the first day each pipeline ran, for the names that ever did. */
export type FirstRunLookup = (query: PipelineRunQuery) => PipelineFirstSeen;

/** The agent a config was loaded for. */
export interface PipelineConfigSource {
	id: string;
	projectRoot: string;
}

interface FirstSeenRecord {
	pipelines: Map<string, number>;
	/** Project root, then subscription name, to the pipeline it was last seen in. */
	memberships: Map<string, Map<string, string>>;
}

function recordPath(): string {
	return path.join(resolveUserDataDir(), FILE_NAME);
}

function isMissingFile(err: unknown): boolean {
	return (err as NodeJS.ErrnoException).code === 'ENOENT';
}

function entriesOf(value: unknown): Array<[string, unknown]> {
	return value && typeof value === 'object' ? Object.entries(value) : [];
}

/**
 * Empty when nothing was recorded yet, or when the file is not JSON and so holds
 * nothing to keep. Any other read failure throws: a caller that took it for an
 * empty record would save over every date in it.
 */
function readRecord(): FirstSeenRecord {
	const filePath = recordPath();
	let parsed: { pipelines?: unknown; memberships?: unknown } | null = null;
	try {
		parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
	} catch (err) {
		if (err instanceof SyntaxError) {
			void captureException(err, { filePath, operation: 'cue.readPipelineFirstSeen' });
		} else if (!isMissingFile(err)) {
			throw err;
		}
	}
	return {
		pipelines: new Map(
			entriesOf(parsed?.pipelines).filter(
				(entry): entry is [string, number] =>
					typeof entry[1] === 'number' && Number.isFinite(entry[1])
			)
		),
		memberships: new Map(
			entriesOf(parsed?.memberships).map(([root, members]) => [
				root,
				new Map(
					entriesOf(members).filter(
						(entry): entry is [string, string] => typeof entry[1] === 'string'
					)
				),
			])
		),
	};
}

function serialize(record: FirstSeenRecord): string {
	return JSON.stringify({
		version: 1,
		pipelines: Object.fromEntries(record.pipelines),
		memberships: Object.fromEntries(
			Array.from(record.memberships, ([root, members]) => [root, Object.fromEntries(members)])
		),
	});
}

/** Every recorded date. Empty when there is none, or the record cannot be read. */
export function loadPipelineFirstSeen(): PipelineFirstSeen {
	try {
		return readRecord().pipelines;
	} catch (err) {
		void captureException(err, { operation: 'cue.loadPipelineFirstSeen' });
		return new Map();
	}
}

function configWrittenAt(projectRoot: string): number {
	const configPath = resolveCueConfigPath(projectRoot);
	if (!configPath) return Infinity;
	try {
		return Math.floor(fs.statSync(configPath).mtimeMs);
	} catch (err) {
		if (isMissingFile(err)) return Infinity;
		throw err;
	}
}

function keepEarliest(record: FirstSeenRecord, name: string, date: number): void {
	record.pipelines.set(name, Math.min(date, record.pipelines.get(name) ?? Infinity));
}

/** Give each renamed pipeline its old date, and forget a name no file uses any more. */
function followRenames(
	record: FirstSeenRecord,
	previous: ReadonlyMap<string, string>,
	current: ReadonlyMap<string, string>
): void {
	const namesInFile = new Set(current.values());
	const renamed = new Map<string, string[]>();
	for (const [subscription, name] of current) {
		const oldName = previous.get(subscription);
		if (oldName === undefined || namesInFile.has(oldName)) continue;
		renamed.set(oldName, [...(renamed.get(oldName) ?? []), name]);
	}
	for (const [oldName, newNames] of renamed) {
		const date = record.pipelines.get(oldName);
		if (date === undefined) continue;
		for (const name of newNames) keepEarliest(record, name, date);
		// A pipeline can span several files, and each one is loaded on its own.
		const stillUsed = Array.from(record.memberships.values()).some((members) =>
			Array.from(members.values()).includes(oldName)
		);
		if (!stillUsed) record.pipelines.delete(oldName);
	}
}

/**
 * Bring the record up to date with a config the engine just loaded. Writes
 * nothing when that changes nothing, which is almost every load.
 *
 * Never throws: it runs while the engine wires an agent's triggers, and a date
 * used for sorting must not stop automation. After a failure the record is left
 * as it was, so the next load tries again.
 */
export function recordPipelinesSeen(
	source: PipelineConfigSource,
	subscriptions: readonly CueSubscription[],
	lookUpFirstRuns: FirstRunLookup
): void {
	const { projectRoot } = source;
	try {
		const record = readRecord();
		const before = serialize(record);

		const pipelineOf = new Map(
			subscriptions.map((sub) => [sub.name, pipelineKeyForSubscription(sub)])
		);
		const previous = record.memberships.get(projectRoot) ?? new Map<string, string>();
		record.memberships.set(projectRoot, pipelineOf);
		followRenames(record, previous, pipelineOf);

		// Run history is read once per subscription, when this file first shows it.
		// Asking by pipeline would stop at the first file of one that spans several.
		const unread = new Map<string, PipelineMember[]>();
		for (const sub of subscriptions) {
			const name = pipelineKeyForSubscription(sub);
			if (previous.has(sub.name) && record.pipelines.has(name)) continue;
			const sessionIds = [sub.agent_id ?? source.id, ...(sub.fan_out_ids ?? [])];
			unread.set(name, [...(unread.get(name) ?? []), { subscription: sub.name, sessionIds }]);
		}
		if (unread.size > 0) {
			const firstRuns = lookUpFirstRuns(unread);
			const now = Date.now();
			for (const name of unread.keys()) {
				keepEarliest(record, name, Math.min(now, firstRuns.get(name) ?? Infinity));
			}
		}

		// Checked on every load: of the files a pipeline spans, the one loaded
		// first is not always the oldest.
		const writtenAt = configWrittenAt(projectRoot);
		if (writtenAt !== Infinity) {
			for (const name of new Set(pipelineOf.values())) keepEarliest(record, name, writtenAt);
		}

		const after = serialize(record);
		if (after !== before) atomicWriteFileSync(recordPath(), after);
	} catch (err) {
		void captureException(err, { projectRoot, operation: 'cue.recordPipelinesSeen' });
	}
}
