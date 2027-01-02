// `maestro-cli models screen` - score one text for prompt injection with the
// classifiers installed on this computer.
//
// The scoring is the one Cue does before it hands outside text to an agent
// (`src/main/local-models/injection-screen.ts`), so a script that gates on this
// verb and a Cue subscription cannot disagree. It always uses local
// classifiers, whatever the `injection-screen` task is assigned to: the text
// never leaves the machine, and no setting changes.
//
// The exit code is the answer, so the verb can gate a script:
//   0 clean, 1 flagged, 2 bad usage, 3 app not running, 7 could not score,
//   8 no classifier installed.
// Only a real score exits 0 or 1. A caller that treats every other code as
// "stop" fails closed.

import * as fs from 'fs';
import {
	cueInjectionThresholdProblem,
	formatCueInjectionScore,
} from '../../shared/cue/injection-screen';
import {
	DEFAULT_INJECTION_THRESHOLD,
	type LocalInjectionScore,
} from '../../shared/local-models/injection-screen';
import { localEnsembleModelIds } from '../../shared/local-models/tasks';
import { errorText } from '../../shared/serializeError';
import { ExitCode, exitCodeForError, exitWith, NEGATIVE_ANSWER_EXIT_CODE } from '../exit-codes';
import { failCommand } from '../services/session-command';
import { withMaestroClient } from '../services/maestro-client';
import { readStdinIfReady, readStdinText } from '../services/stdin';
import { resolveCliPath } from '../utils/parse';

/** The first call loads each model, and a long text is scored window by window. */
const SCREEN_TIMEOUT_MS = 180_000;

export interface ModelsScreenOptions {
	input?: string;
	file?: string;
	model?: string[];
	threshold?: string;
	json?: boolean;
}

function usage(message: string, json: boolean | undefined): never {
	return failCommand(message, json, ExitCode.InvalidUsage);
}

/** The text from `--input`, `--file` (`-` is standard input), or a pipe. */
async function readScreenedText(options: ModelsScreenOptions): Promise<string> {
	if (options.input !== undefined && options.file !== undefined) {
		usage('Pass --input or --file, not both.', options.json);
	}
	let text: string | null;
	if (options.input !== undefined) {
		text = options.input;
	} else if (options.file !== undefined) {
		try {
			text =
				options.file === '-'
					? readStdinText()
					: fs.readFileSync(resolveCliPath(options.file), 'utf-8');
		} catch (error) {
			usage(`Could not read --file: ${errorText(error)}`, options.json);
		}
	} else {
		text = await readStdinIfReady();
	}
	if (text === null || text.trim() === '') {
		usage(
			'Nothing to score. Pass --input <text>, --file <path>, or pipe the text in.',
			options.json
		);
	}
	return text;
}

export async function modelsScreen(options: ModelsScreenOptions): Promise<void> {
	const { json } = options;
	const threshold =
		options.threshold === undefined ? DEFAULT_INJECTION_THRESHOLD : Number(options.threshold);
	const thresholdProblem = cueInjectionThresholdProblem(threshold);
	if (thresholdProblem) usage(`--threshold: ${thresholdProblem}`, json);

	const known = localEnsembleModelIds('injection-screen');
	const unknown = options.model?.find((id) => !known.includes(id));
	if (unknown !== undefined) {
		usage(`Unknown classifier "${unknown}". Models: ${known.join(', ')}`, json);
	}
	const text = await readScreenedText(options);

	let reply: { success: boolean; result?: LocalInjectionScore; error?: string };
	try {
		reply = await withMaestroClient((client) =>
			client.sendCommand(
				{
					type: 'local_models_score_injection',
					text,
					...(options.model?.length ? { modelIds: options.model } : {}),
				},
				'local_models_score_injection_result',
				SCREEN_TIMEOUT_MS
			)
		);
	} catch (error) {
		// Exit 1 means "flagged" here, so an uncategorized failure is NoAnswer.
		const code = exitCodeForError(error);
		failCommand(errorText(error), json, code === ExitCode.GeneralError ? ExitCode.NoAnswer : code);
	}
	if (!reply.success || !reply.result) {
		failCommand(reply.error || 'The text could not be scored.', json, ExitCode.NoAnswer);
	}

	const { result } = reply;
	if (result.status !== 'scored') {
		failCommand(
			result.reason,
			json,
			result.status === 'off' ? ExitCode.Refused : ExitCode.NoAnswer,
			{ status: result.status }
		);
	}

	const flagged = result.score >= threshold;
	if (json) {
		console.log(
			JSON.stringify({
				success: true,
				flagged,
				score: result.score,
				threshold,
				models: result.models,
			})
		);
	} else {
		console.log(
			`${flagged ? 'Flagged' : 'Clean'}: ${formatCueInjectionScore(result.score)} (threshold ${formatCueInjectionScore(threshold)})`
		);
		for (const model of result.models) {
			console.log(`  ${model.label}: ${formatCueInjectionScore(model.score)}`);
		}
	}
	if (flagged) exitWith(NEGATIVE_ANSWER_EXIT_CODE);
}
