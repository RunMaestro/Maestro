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
 * added. Each name therefore starts from the earliest proof that the pipeline
 * existed: now, the file's last write, or the day of its first recorded run.
 *
 * Entries are never dropped. A `cue.yaml` that is briefly missing or invalid
 * must not make its pipelines look new again, at the price that a pipeline
 * deleted and built again under the same name keeps its first date.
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

/** Start of the first day each pipeline ran, for the names that ever did. */
export type FirstRunLookup = (pipelineNames: readonly string[]) => PipelineFirstSeen;

function recordPath(): string {
	return path.join(resolveUserDataDir(), FILE_NAME);
}

function isMissingFile(err: unknown): boolean {
	return (err as NodeJS.ErrnoException).code === 'ENOENT';
}

/** The whole record. Empty when nothing was recorded yet or the file is unusable. */
export function loadPipelineFirstSeen(): Map<string, number> {
	const filePath = recordPath();
	try {
		const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as {
			pipelines?: Record<string, unknown>;
		} | null;
		return new Map(
			Object.entries(parsed?.pipelines ?? {}).filter(
				(entry): entry is [string, number] =>
					typeof entry[1] === 'number' && Number.isFinite(entry[1])
			)
		);
	} catch (err) {
		if (!isMissingFile(err)) {
			void captureException(err, { filePath, operation: 'cue.loadPipelineFirstSeen' });
		}
		return new Map();
	}
}

function save(record: PipelineFirstSeen): void {
	const body = { version: 1, pipelines: Object.fromEntries(record) };
	atomicWriteFileSync(recordPath(), JSON.stringify(body, null, 2));
}

function configWrittenAt(projectRoot: string): number {
	const configPath = resolveCueConfigPath(projectRoot);
	if (!configPath) return Infinity;
	try {
		return fs.statSync(configPath).mtimeMs;
	} catch (err) {
		if (isMissingFile(err)) return Infinity;
		throw err;
	}
}

/**
 * Record every pipeline in a just-loaded config that the record does not hold.
 * Writes nothing when all of them are known, which is every load but the first.
 *
 * Never throws: it runs while the engine wires an agent's triggers, and a date
 * used for sorting must not stop automation. A failed write leaves the name
 * unrecorded, so the next load tries again.
 */
export function recordPipelinesSeen(
	projectRoot: string,
	subscriptions: readonly Pick<CueSubscription, 'name' | 'pipeline_name'>[],
	lookUpFirstRuns: FirstRunLookup
): void {
	try {
		const record = loadPipelineFirstSeen();
		const unseen = Array.from(new Set(subscriptions.map(pipelineKeyForSubscription))).filter(
			(name) => !record.has(name)
		);
		if (unseen.length === 0) return;

		const firstRuns = lookUpFirstRuns(unseen);
		const upperBound = Math.min(Date.now(), configWrittenAt(projectRoot));
		for (const name of unseen) {
			record.set(name, Math.floor(Math.min(upperBound, firstRuns.get(name) ?? Infinity)));
		}
		save(record);
	} catch (err) {
		void captureException(err, { projectRoot, operation: 'cue.recordPipelinesSeen' });
	}
}

/** Carry a pipeline's date over to its new name, so a rename does not make it new. */
export function renamePipelineFirstSeen(oldName: string, newName: string): void {
	const record = loadPipelineFirstSeen();
	const firstSeenAt = record.get(oldName);
	if (firstSeenAt === undefined) return;
	record.delete(oldName);
	record.set(newName, firstSeenAt);
	save(record);
}
