/**
 * Chain of thought export: the age limit of a log.
 *
 * A person can say how many days of an agent's log to keep. This module is the
 * one place Maestro deletes a turn file, and it does so only for an agent that
 * is recorded now, in the folder it writes to now. A folder the agent used
 * before is a log the person set aside, and it is left alone.
 *
 * WHY IT DOES NOT SIMPLY DELETE BY DATE
 * Every record links to the one before it, so a log that lost its first files
 * reads exactly like one somebody cut. Two rules keep the two apart:
 * - Only the START of the chain goes. The files of two tabs interleave in the
 *   chain, and a turn can run past midnight, so an old file can hold a record
 *   that comes after one in a file that stays. Such a file waits for a later
 *   pass.
 * - The last record that went is kept as a mark in the sealed store, BEFORE a
 *   file is deleted. The verifier starts from that mark. An app that stops
 *   between the two leaves files the mark already covers, and the next pass
 *   deletes them.
 *
 * WHAT IT NEVER DELETES
 * - The file that holds the newest record: the check of the stored head, at
 *   start and in a verify, needs that record on disk.
 * - Anything from a log that does not add up. An edited, reordered or missing
 *   record is what the log exists to show, so every file is then kept and the
 *   person is told.
 * - A file that holds a record from the kept days. The folder a file is in is
 *   only a name, and anyone can move a file into an older one. The time in the
 *   record is under its hash, so that is what decides.
 * - Anything while the saved settings are not the ones the person last left
 *   (`getTrustedSince`). An older copy could bring back a limit they removed.
 * - A file with no record in it. Maestro cannot show that it wrote that file.
 *
 * WHEN IT RUNS
 * Every `RETENTION_SWEEP_INTERVAL_MS`, and never at the moment of the choice:
 * a choice younger than `RETENTION_GRACE_MS` is left for a later pass, so a
 * wrong click can be taken back before it costs a file.
 *
 * This feature is hidden from agents on purpose. Read the header of
 * `src/shared/cotExport/types.ts` before you change or expose anything here.
 * It writes nothing to Maestro's logs.
 */

import * as fs from 'fs';
import * as path from 'path';
import { COT_GENESIS_CHAIN_SEQ } from '../../shared/cotExport/types';
import type { CotAgentConfig, CotChainMark } from '../../shared/cotExport/types';
import { DURATION_MS } from '../../shared/duration';
import { addLocalDays, parseLocalYmd, toLocalYmd } from '../../shared/localDay';
import { listTurnFiles } from './layout';
import { findFirstBreak, readTurnFile, splitAtMark } from './verify';
import type { FirstBreak, RecordTuple, Suspect } from './verify';
import type { CotWriter } from './writer';

/** How often the logs are checked against their age limits. */
export const RETENTION_SWEEP_INTERVAL_MS = 6 * DURATION_MS.hour;

/** How long after the app starts the first check runs, so it is no part of startup. */
export const RETENTION_FIRST_SWEEP_DELAY_MS = 5 * DURATION_MS.minute;

/** How long a changed choice rests before it can delete a file. */
export const RETENTION_GRACE_MS = DURATION_MS.hour;

/** What one pass over a log may delete. */
export interface CotRetentionPlan {
	/** The files to delete. */
	files: string[];
	/** The last record that goes with them, or null when the mark does not move. */
	mark: CotChainMark | null;
	/** Why nothing may be deleted, in one sentence. `files` is then empty. */
	problem?: string;
}

/** Whether some turn file filed on `fromDay` or later holds the record at `position`. */
async function isHeldByNewerFile(
	folder: string,
	fromDay: string,
	position: number
): Promise<boolean> {
	// Oldest first: the record is nearly always in a turn of the first day.
	const files = (await listTurnFiles(folder, { fromDay })).reverse();
	for (const file of files) {
		const records: RecordTuple[] = [];
		await readTurnFile(file, 0, records, [], []);
		if (records.some((record) => record.chainSeq === position)) return true;
	}
	return false;
}

/**
 * Works out which turn files filed before `beforeDay` (a local `YYYY-MM-DD`)
 * can go. It reads and never writes.
 *
 * `prunedTo` is the mark of the last pass, or null when there was none, and
 * `headSeq` is the position of the newest record of the chain. Call it while
 * nothing is written to the chain (`CotWriter.whileQuiet`).
 */
export async function planRetention(
	folder: string,
	options: {
		beforeDay: string;
		/** When the kept days begin, in epoch milliseconds. */
		keptSince: number;
		prunedTo: CotChainMark | null;
		headSeq: number;
	}
): Promise<CotRetentionPlan> {
	const { beforeDay, keptSince, prunedTo, headSeq } = options;
	const start = prunedTo?.chainSeq ?? COT_GENESIS_CHAIN_SEQ;
	const files = await listTurnFiles(folder, { beforeDay });
	const records: RecordTuple[] = [];
	const suspects: Suspect[] = [];
	const misplaced: FirstBreak[] = [];
	/** The first and last position in each file that holds a record. */
	const spans: Array<{ file: string; min: number; max: number }> = [];
	for (let index = 0; index < files.length; index++) {
		const from = records.length;
		const complete = await readTurnFile(files[index], index, records, suspects, misplaced);
		if (records.length === from) continue;
		let min = Infinity;
		let max = -Infinity;
		let isOld = true;
		for (let i = from; i < records.length; i++) {
			min = Math.min(min, records[i].chainSeq);
			max = Math.max(max, records[i].chainSeq);
			// A record with no readable time is not known to be old.
			if (!(records[i].at < keptSince)) isOld = false;
		}
		// A file with a record from the kept days stays. So does one that could not
		// be read to the end, since what the rest of it holds is not known.
		spans.push({ file: files[index], min, max: complete && isOld ? max : Infinity });
	}

	const refuse = (problem: string): CotRetentionPlan => ({ files: [], mark: null, problem });
	const { records: live, strays } = splitAtMark(records, files, prunedTo);
	const moved = [...strays, ...misplaced.filter((found) => found.chainSeq > start)][0];
	if (moved) return refuse(moved.reason);

	/** The last position up to which the old files hold every record. */
	let reach = live.length > 0 ? live[live.length - 1].chainSeq : start;
	const firstBreak = findFirstBreak(live, files, suspects, prunedTo);
	if (firstBreak) {
		const position = firstBreak.chainSeq;
		// A position no old file holds is either in a file that stays, which is
		// normal, or gone. Any other break is a record that was tampered with.
		const isMissing = !live.some((record) => record.chainSeq === position);
		if (!isMissing || !(await isHeldByNewerFile(folder, beforeDay, position))) {
			return refuse(firstBreak.reason);
		}
		reach = position - 1;
	}

	// The files that go must hold the start of the chain and nothing past it. A
	// file that reaches past the end stays, and then everything from its first
	// record on stays too. Taken from the highest end down, one pass settles it.
	let end = Math.min(reach + 1, headSeq);
	const doomed: string[] = [];
	for (const span of spans.sort((a, b) => b.max - a.max)) {
		if (span.max >= end) end = Math.min(end, span.min);
		else doomed.push(span.file);
	}
	const last = live.find((record) => record.chainSeq === end - 1);
	if (!last) return { files: doomed, mark: null };
	// Never an earlier day than the last pass used, which a longer limit gives:
	// what that pass left behind is still a leftover.
	const markDay = prunedTo && prunedTo.beforeDay > beforeDay ? prunedTo.beforeDay : beforeDay;
	return {
		files: doomed,
		mark: { chainSeq: last.chainSeq, hash: last.hash, beforeDay: markDay },
	};
}

/** Everything the sweep needs from outside. */
export interface CotRetentionDeps {
	listEnabledAgents: () => string[];
	getAgentConfig: (agentId: string) => CotAgentConfig;
	/**
	 * Since when the saved settings are known to be the ones the person last
	 * left, in epoch milliseconds, or null while they are not. The rest after a
	 * change (`RETENTION_GRACE_MS`) counts from here too.
	 */
	getTrustedSince: () => number | null;
	/** The last record an earlier pass removed from the chain in `folder`. */
	getPrunedTo: (agentId: string, folder: string) => CotChainMark | null;
	/**
	 * Saves that the chain in `folder` now starts after `mark`, and that no run
	 * of the command line from before `keptSince` may be taken in again. It
	 * throws when that could not be saved, and then no file is deleted.
	 */
	markPruned: (agentId: string, folder: string, mark: CotChainMark, keptSince: number) => void;
	/** The app's one writer. A pass runs while it holds the chain at rest. */
	writer: Pick<CotWriter, 'whileQuiet'>;
	onError: (agentId: string, error: Error) => void;
	/** The clock, in epoch milliseconds. */
	now: () => number;
}

export interface CotRetention {
	/** Checks every recorded agent's log once. It never rejects. */
	sweep(): Promise<void>;
}

/** Removes the hour, day, month and year folders that `files` left empty. */
async function removeEmptyFolders(files: string[]): Promise<void> {
	for (const hourDir of new Set(files.map((file) => path.dirname(file)))) {
		let dir = hourDir;
		// Four levels, so the folder the person chose is never reached.
		for (let level = 0; level < 4; level++) {
			try {
				await fs.promises.rmdir(dir);
			} catch {
				// Not empty: another turn, or a file that is not Maestro's.
				break;
			}
			dir = path.dirname(dir);
		}
	}
}

export function createCotRetention(deps: CotRetentionDeps): CotRetention {
	/** The first local day the agent keeps, or null when nothing may be deleted now. */
	function firstKeptDay(config: CotAgentConfig): string | null {
		if (!config.enabled || config.folder === null || config.retentionDays === undefined)
			return null;
		const trustedSince = deps.getTrustedSince();
		if (trustedSince === null) return null;
		if (deps.now() - Math.max(config.updatedAt, trustedSince) < RETENTION_GRACE_MS) return null;
		return addLocalDays(toLocalYmd(deps.now()), -config.retentionDays);
	}

	async function prune(agentId: string): Promise<void> {
		const { folder } = deps.getAgentConfig(agentId);
		const due = firstKeptDay(deps.getAgentConfig(agentId));
		if (folder === null || due === null) return;
		// The usual answer, without holding the agent's writes.
		if ((await listTurnFiles(folder, { beforeDay: due })).length === 0) return;

		await deps.writer.whileQuiet(agentId, folder, async (state) => {
			// Asked again: the person can have changed the choice while this waited.
			const config = deps.getAgentConfig(agentId);
			const beforeDay = firstKeptDay(config);
			const keptSince = beforeDay === null ? null : parseLocalYmd(beforeDay);
			if (!state || beforeDay === null || keptSince === null || config.folder !== folder) return;

			const plan = await planRetention(folder, {
				beforeDay,
				keptSince: keptSince.getTime(),
				prunedTo: deps.getPrunedTo(agentId, folder),
				headSeq: state.chainSeq,
			});
			if (plan.problem) {
				throw new Error(`Old files were kept because the log is not intact. ${plan.problem}`);
			}
			if (plan.files.length === 0) return;
			// The choice once more, after the read: from here on files go.
			if (firstKeptDay(deps.getAgentConfig(agentId)) !== beforeDay) return;
			if (plan.mark) deps.markPruned(agentId, folder, plan.mark, keptSince.getTime());

			let failure: unknown = null;
			for (const file of plan.files) {
				try {
					await fs.promises.rm(file, { force: true });
				} catch (error) {
					// The mark covers the file, so the next pass takes it.
					failure ??= error;
				}
			}
			await removeEmptyFolders(plan.files);
			if (failure !== null) throw failure;
		});
	}

	async function sweepNow(): Promise<void> {
		for (const agentId of deps.listEnabledAgents()) {
			try {
				await prune(agentId);
			} catch (error) {
				deps.onError(agentId, error instanceof Error ? error : new Error(String(error)));
			}
		}
	}

	let running: Promise<void> | null = null;

	return {
		sweep() {
			// A pass that is still going is the answer to a second call.
			running ??= sweepNow()
				.catch(() => {
					// `onError` was the last place a failure could go.
				})
				.finally(() => {
					running = null;
				});
			return running;
		},
	};
}
