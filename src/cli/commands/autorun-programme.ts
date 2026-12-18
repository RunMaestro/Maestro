// `maestro-cli autorun programme [run]` - a finished Auto Run as a printed
// theatre programme, the CLI half of the programme modal.
//
// The data comes straight from History (`HistoryEntry.autoRunProgramme` on the
// run's final entry) through the same `buildAutoRunProgramme()` the modal uses,
// so `--json` works with the desktop closed. `--output <png>` needs the app:
// the CLI has no canvas, so the renderer draws the image with the modal's own
// "Save as image" renderer and the CLI writes the bytes. No dialog opens.

import * as fs from 'fs';
import * as path from 'path';
import {
	buildAutoRunProgramme,
	findLatestProgrammeEntry,
	hasAutoRunProgramme,
	programmeRunWindow,
	type AutoRunProgramme,
} from '../../shared/autoRunProgramme';
import type { ProgrammeCommandResult } from '../../shared/autoRunProgrammeCommands';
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
	const lines = [programme.title, programme.subtitle, ''];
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
	lines.push('', `Conductor: ${programme.conductor}`, `Running time: ${programme.runningTime}`);
	if (programme.boxOffice) lines.push(`Box office: ${programme.boxOffice}`);
	lines.push(`Run: ${programme.entryId}`);
	return lines.join('\n');
}

/** Ask the desktop to draw the programme and write the PNG to `output`. */
async function writeProgrammeImage(programme: AutoRunProgramme, output: string): Promise<string> {
	const sessionId = programme.sessionId;
	if (!sessionId) throw new Error('This run does not name the agent that ran it');
	const result = (await sendSimpleCommand(
		{ type: 'auto_run_programme_command', action: 'render', sessionId, entryId: programme.entryId },
		'auto_run_programme_command_result'
	)) as ProgrammeCommandResult;
	if (!result.success || !result.dataUrl) {
		throw new Error(result.error || 'Maestro could not draw the programme');
	}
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
		const match = await findProgrammeEntry(run, agentIds);
		// The run's own turns, for the notes of a run that kept no summaries.
		const runWindow = programmeRunWindow(match.entry);
		const runEntries = runWindow
			? await readRecentHistory(getTimelinePaths(), match.agentId, runWindow)
			: [];
		const built = buildAutoRunProgramme(match.entry, runEntries);
		if (!built) throw new Error(`Run ${match.entry.id} has no programme`);
		// Older entries may not carry the agent id; the file they came from does.
		const programme: AutoRunProgramme = { ...built, sessionId: built.sessionId ?? match.agentId };
		const agentName = sessions.find((s) => s.id === match.agentId)?.name;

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
