/**
 * The prompt-injection gate on the dialog rows a `cycle` reports. A saved
 * terminal screen holds conversation text, web pages and tool output, and the
 * agent that reads the report can push to rc, so it gets dialog rows only, and
 * only after a local classifier passed the exact text it will see.
 *
 * The scorer is not in this repository: it is the publisher machine's shared
 * text-screen.mjs. Anything but a clean answer for every row block withholds
 * all of them.
 *
 * It runs at the scorer's default (strictest) policy on purpose. That flags
 * most real dialogs too, so most dialog failures go to a person: the right side
 * to err on for a job that can push.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const SCORER_TIMEOUT_MS = 5 * 60 * 1000;

/** The shared scorer. No option or variable redirects it: that would be a way around the gate. */
const SCORER = path.join(
	os.homedir(),
	'Projects/Maestro-DevOps/Maestro/.maestro/scripts/text-screen.mjs'
);

/** Part of a cycle report that may quote dialog rows. */
export interface RowHolder {
	dialogRows?: string[];
	/** Set in place of `dialogRows` when the gate held them back. */
	rowsWithheld?: true;
}

export interface GatedRows {
	/** Where the rows came from, for a person: never text from the screen. */
	id: string;
	holder: RowHolder;
}

export type RowGateVerdict =
	| { verdict: 'clean'; scored: number }
	| {
			verdict: 'flagged';
			key: string;
			hits: Array<{ id: string; model: string; score: number }>;
	  }
	| { verdict: 'error'; key: string; reason: string };

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

function score(items: Array<{ id: string; text: string }>, scorer: string): RowGateVerdict {
	const error = (reason: string): RowGateVerdict => ({
		verdict: 'error',
		key: `error:${reason}`,
		reason,
	});
	const r = spawnSync(process.execPath, [scorer], {
		input: JSON.stringify(items),
		encoding: 'utf8',
		timeout: SCORER_TIMEOUT_MS,
	});
	let results: Array<Record<string, unknown>>;
	try {
		const out = JSON.parse(r.stdout) as { results?: unknown };
		if (!Array.isArray(out.results)) return error(`the scorer gave no scores (exit ${r.status})`);
		results = out.results;
	} catch {
		// Its output may quote the input, so only the exit is reported.
		return error(`the scorer did not run (exit ${r.status ?? r.signal})`);
	}
	const hits: Array<{ id: string; model: string; score: number }> = [];
	for (const [i, item] of items.entries()) {
		const result = results[i];
		// A score counts only for the exact text the report will show.
		if (result?.id !== item.id || result.hash !== sha256(item.text))
			return error('the scorer answered for other text');
		if (result.flagged !== false)
			hits.push({ id: item.id, model: String(result.model), score: Number(result.score) });
	}
	if (hits.length > 0) {
		const flagged = new Set(hits.map((hit) => hit.id));
		const hashes = items.filter((item) => flagged.has(item.id)).map((item) => sha256(item.text));
		return { verdict: 'flagged', key: hashes.sort().join(','), hits };
	}
	if (r.status !== 0) return error(`the scorer exited ${r.status ?? r.signal}`);
	return { verdict: 'clean', scored: items.length };
}

/**
 * Score every holder's rows, one text per dialog as the report prints it. When
 * any is flagged, or the scorer cannot answer, every holder loses its rows.
 */
export function gateDialogRows(gated: GatedRows[], scorer = SCORER): RowGateVerdict {
	const withRows = gated.filter(({ holder }) => holder.dialogRows !== undefined);
	if (withRows.length === 0) return { verdict: 'clean', scored: 0 };
	const verdict = score(
		withRows.map(({ id, holder }) => ({ id, text: holder.dialogRows!.join('\n') })),
		scorer
	);
	if (verdict.verdict !== 'clean') {
		for (const { holder } of withRows) {
			delete holder.dialogRows;
			holder.rowsWithheld = true;
		}
	}
	return verdict;
}

/** Post through the scorer's own alert route. Returns why it did not post, or null. */
export async function postRowAlert(lines: string[], scorer = SCORER): Promise<string | null> {
	try {
		const module = (await import(pathToFileURL(scorer).href)) as {
			postAlert(lines: string[]): void;
		};
		module.postAlert(lines);
		return null;
	} catch (err) {
		return (err as Error).message.split('\n')[0];
	}
}
