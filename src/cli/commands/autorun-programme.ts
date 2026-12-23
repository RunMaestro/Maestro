// `maestro-cli autorun programme [run]` - a finished Auto Run as a printed
// theatre programme, the CLI half of the programme modal.
//
// The data comes straight from History (`HistoryEntry.autoRunProgramme` on the
// run's final entry) through the same `buildAutoRunProgramme()` the modal uses,
// so `--json` works with the desktop closed. `--output <png>` needs the app:
// the CLI has no canvas, so the renderer draws the image with the modal's own
// "Save as image" renderer and the CLI writes the bytes. No dialog opens.
//
// The review queue (the finished runs waiting to be reviewed, which the modal
// steps through) is the app's state, so `--queue`, `--step`, `--dismiss` and
// `--dismiss-all` ask the renderer, through the same functions the modal's
// strip calls, and print the queue as it is afterwards.

import * as fs from 'fs';
import * as path from 'path';
import {
	buildAutoRunProgramme,
	findLatestProgrammeEntry,
	hasAutoRunProgramme,
	programmeAgentLine,
	programmeHeadline,
	programmeRunWindow,
	type AutoRunProgramme,
} from '../../shared/autoRunProgramme';
import type {
	ProgrammeCommandRequest,
	ProgrammeCommandResult,
	ProgrammeQueueSnapshot,
} from '../../shared/autoRunProgrammeCommands';
import { parseBase64DataUrl } from '../../shared/dataUrl';
import {
	findHistoryEntries,
	findHistoryEntriesContaining,
	readRecentHistory,
	type FoundHistoryEntry,
} from '../../shared/maestro-lib/store/read-history';
import { errorText } from '../../shared/serializeError';
import { getTimelinePaths, readLiveSessions, resolveAgentId } from '../services/storage';
import { failCommand, sendSimpleCommand } from '../services/session-command';
import { resolveCliPath } from '../utils/parse';

export interface AutoRunProgrammeOptions {
	agent?: string;
	json?: boolean;
	output?: string;
	queue?: boolean;
	step?: string;
	dismiss?: boolean;
	dismissAll?: boolean;
}

/** The field every programme-bearing History line holds: a cheap prefilter. */
const PROGRAMME_FIELD = '"autoRunProgramme"';

/** Find the run: by id prefix when given, else the newest run with a programme. */
async function findProgrammeEntry(
	run: string | undefined,
	agentIds: string[]
): Promise<FoundHistoryEntry> {
	const paths = getTimelinePaths();
	const prefix = run?.trim();
	if (prefix) {
		const found = (await findHistoryEntries(paths, agentIds, prefix)).filter((f) =>
			hasAutoRunProgramme(f.entry)
		);
		if (found.length === 0) {
			throw new Error(
				`No Auto Run with a programme starts with ${prefix}. Runs from before programmes were recorded have none.`
			);
		}
		if (found.length > 1) {
			const ids = found.map((f) => f.entry.id).join(', ');
			throw new Error(`${prefix} matches ${found.length} runs, give more of the id: ${ids}`);
		}
		return found[0];
	}
	const found = await findHistoryEntriesContaining(
		paths,
		agentIds,
		PROGRAMME_FIELD,
		hasAutoRunProgramme
	);
	const latest = findLatestProgrammeEntry(found.map((f) => f.entry));
	const match = latest && found.find((f) => f.entry === latest);
	if (!match) throw new Error('No finished Auto Run has a programme yet.');
	return match;
}

/** The programme for a reader: what the printed sheet says, line by line. */
export function formatProgramme(programme: AutoRunProgramme): string {
	const banner = [programmeHeadline(programme).toUpperCase(), programmeAgentLine(programme)];
	const lines = [banner.filter(Boolean).join(' '), '', programme.title, programme.subtitle, ''];
	const nameWidth = Math.min(48, Math.max(...programme.acts.map((act) => act.name.length), 4));
	const numeralWidth = Math.max(...programme.acts.map((act) => act.numeral.length));
	for (const act of programme.acts) {
		lines.push(
			`  ${act.numeral.padEnd(numeralWidth)}  ${act.name.padEnd(nameWidth)}  ${act.time.padStart(7)}  ${act.tally}`
		);
	}
	if (programme.omittedActs > 0) lines.push(`  and ${programme.omittedActs} more`);
	if (programme.notes.length > 0) {
		lines.push('', 'Programme notes');
		for (const note of programme.notes) {
			lines.push(`  ${note.act ? `${note.act}. ` : ''}${note.text}`);
		}
	}
	if (programme.undoneLine) lines.push('', programme.undoneLine);
	const conductor =
		programme.conductor === programme.provider
			? programme.conductor
			: `${programme.conductor} (${programme.provider})`;
	lines.push('', `Conductor: ${conductor}`, `Running time: ${programme.runningTime}`);
	if (programme.boxOffice) lines.push(`Box office: ${programme.boxOffice}`);
	lines.push(`Run: ${programme.entryId}`);
	return lines.join('\n');
}

/** Send one programme command to the desktop; a failure throws its message. */
async function sendProgrammeCommand(
	request: ProgrammeCommandRequest
): Promise<ProgrammeCommandResult> {
	const result = (await sendSimpleCommand(
		{ type: 'auto_run_programme_command', ...request },
		'auto_run_programme_command_result'
	)) as ProgrammeCommandResult;
	if (!result.success) throw new Error(result.error || 'Maestro could not answer the request');
	return result;
}

/**
 * The review queue for a reader: one line per run, the one on screen marked
 * `>`, and a run whose agent waits to show it marked `(waiting)`.
 */
export function formatReviewQueue(
	queue: ProgrammeQueueSnapshot,
	agentNames: Map<string, string> = new Map()
): string {
	if (queue.reviews.length === 0) return 'The review queue is empty.';
	const lines = [
		`${queue.counter ?? `${queue.reviews.length} runs`}${queue.open ? ' (on screen)' : ''}`,
	];
	for (const review of queue.reviews) {
		const agent =
			review.agentName ??
			(review.sessionId ? (agentNames.get(review.sessionId) ?? review.sessionId) : '');
		const parts = [
			new Date(review.finishedAt).toLocaleString(),
			review.title ?? '(programme not built yet)',
			agent,
			review.waiting ? '(waiting)' : '',
		].filter(Boolean);
		lines.push(`${review.current ? '>' : ' '} ${review.entryId}  ${parts.join('  ')}`);
	}
	return lines.join('\n');
}

/** `--queue`, `--step`, `--dismiss`, `--dismiss-all`: the review queue, read or changed. */
async function reviewQueueCommand(
	run: string | undefined,
	options: AutoRunProgrammeOptions,
	sessions: ReturnType<typeof readLiveSessions>,
	agentIds: string[]
): Promise<void> {
	let request: ProgrammeCommandRequest;
	if (options.dismissAll) {
		// With --agent, only that agent's runs, as the modal's Dismiss all does.
		request = options.agent
			? { action: 'dismiss-all', sessionId: resolveAgentId(options.agent, sessions) }
			: { action: 'dismiss-all' };
	} else if (options.step !== undefined) {
		if (options.step !== 'next' && options.step !== 'prev') {
			throw new Error('--step takes next or prev');
		}
		request = { action: 'step', direction: options.step };
	} else if (options.dismiss && run?.trim()) {
		const match = await findProgrammeEntry(run, agentIds);
		request = { action: 'dismiss', entryId: match.entry.id, sessionId: match.agentId };
	} else if (options.dismiss) {
		// No run named: the one the review is on, as the modal's Dismiss does.
		const { queue } = await sendProgrammeCommand({ action: 'queue' });
		const current = queue?.reviews.find((review) => review.current);
		if (!current) throw new Error('The review queue is empty.');
		request = {
			action: 'dismiss',
			entryId: current.entryId,
			...(current.sessionId ? { sessionId: current.sessionId } : {}),
		};
	} else {
		request = { action: 'queue' };
	}
	const { queue } = await sendProgrammeCommand(request);
	if (!queue) throw new Error('Maestro returned no review queue');
	if (options.json) {
		console.log(JSON.stringify({ success: true, action: request.action, queue }, null, 2));
		return;
	}
	console.log(formatReviewQueue(queue, new Map(sessions.map((s) => [s.id, s.name]))));
}

/** Ask the desktop to draw the programme and write the PNG to `output`. */
async function writeProgrammeImage(programme: AutoRunProgramme, output: string): Promise<string> {
	const sessionId = programme.sessionId;
	if (!sessionId) throw new Error('This run does not name the agent that ran it');
	const result = await sendProgrammeCommand({
		action: 'render',
		sessionId,
		entryId: programme.entryId,
	});
	if (!result.dataUrl) throw new Error('Maestro could not draw the programme');
	const parsed = parseBase64DataUrl(result.dataUrl);
	if (!parsed) throw new Error('Maestro returned an image that is not base64 data');
	const target = resolveCliPath(output);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, Buffer.from(parsed.base64, 'base64'));
	return target;
}

export async function autoRunProgramme(
	run: string | undefined,
	options: AutoRunProgrammeOptions
): Promise<void> {
	try {
		const sessions = readLiveSessions();
		const agentIds = options.agent
			? [resolveAgentId(options.agent, sessions)]
			: sessions.map((s) => s.id);
		const queueActions = [
			options.queue,
			options.step !== undefined,
			options.dismiss,
			options.dismissAll,
		].filter(Boolean).length;
		if (queueActions > 0) {
			if (queueActions > 1 || options.output) {
				throw new Error(
					'Use one of --queue, --step, --dismiss and --dismiss-all, without --output'
				);
			}
			await reviewQueueCommand(run, options, sessions, agentIds);
			return;
		}
		const match = await findProgrammeEntry(run, agentIds);
		// The run's own turns, for the notes of a run that kept no summaries.
		const runWindow = programmeRunWindow(match.entry);
		const runEntries = runWindow
			? await readRecentHistory(getTimelinePaths(), match.agentId, runWindow)
			: [];
		const agentName = sessions.find((s) => s.id === match.agentId)?.name;
		const built = buildAutoRunProgramme(match.entry, runEntries, { agentName });
		if (!built) throw new Error(`Run ${match.entry.id} has no programme`);
		// Older entries may not carry the agent id; the file they came from does.
		const programme: AutoRunProgramme = { ...built, sessionId: built.sessionId ?? match.agentId };

		const written = options.output
			? await writeProgrammeImage(programme, options.output)
			: undefined;

		if (options.json) {
			console.log(
				JSON.stringify(
					{
						success: true,
						agentId: match.agentId,
						agentName,
						programme,
						...(written ? { output: written } : {}),
					},
					null,
					2
				)
			);
			return;
		}
		console.log(formatProgramme(programme));
		if (written) console.log(`\nSaved: ${written}`);
	} catch (error) {
		failCommand(errorText(error), options.json);
	}
}
