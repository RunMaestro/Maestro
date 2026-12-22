/**
 * `maestro-cli voice say`: the text door into the Operator.
 *
 * One typed line goes through the planner and the executor a spoken sentence in
 * Conductor mode uses (`operator-line.ts`), with no microphone and no voice
 * session. It never speaks, never touches a running session, and without `yes`
 * never sends a prompt to an agent: the executor only moves the interface, and
 * a `go-to` reaches its agent with an empty prompt.
 *
 * It follows the session's rules for what a sentence heard without a press may
 * do. A `confirm` plan runs only with `yes`, and so does a press of a button
 * that stops, deletes or publishes something. Anything that would SUBMIT is typed
 * and left waiting unless `yes` was given: a terminal run ("run ls in the
 * terminal"), as a spoken one waits for "yes", and dictated words that end in
 * "and send it", which would otherwise put a prompt in front of an agent.
 */

import { describeOperatorPlan } from '../../shared/acappella/operator-intent';
import type { OperatorAction } from '../../shared/acappella/operator';
import type { RosterAgent } from '../../shared/acappella/protocol';
import {
	VOICE_SAY_NOT_A_COMMAND,
	VOICE_SAY_RUN_HELD,
	VOICE_SAY_SEND_HELD,
	type VoiceSayOutcome,
	type VoiceSayResult,
	type VoiceSayStep,
} from '../../shared/acappella/voice-control';
import { carryOutOperatorPlan, planOperatorLine, type OperatorPaletteCache } from './operator-line';
import { VoiceDispatchError, type VoiceOperatorExecutor } from './voice-session-service';

export interface VoiceSayDeps {
	/** The agents as the session would read them for this turn. */
	getRoster: () => RosterAgent[] | Promise<RosterAgent[]>;
	/** The command palette's rows, read on demand. */
	palette: OperatorPaletteCache;
	/** The Operator's executor: the one a live session is built with. */
	operate: VoiceOperatorExecutor;
}

export interface VoiceSayOptions {
	/** Return the plan and run nothing. */
	dryRun?: boolean;
	/** Answer yes: run a `confirm` plan, and submit a terminal run. */
	yes?: boolean;
}

/** Plan one line and, unless asked not to, carry it out. */
export async function sayOperatorLine(
	text: string,
	deps: VoiceSayDeps,
	options: VoiceSayOptions = {}
): Promise<VoiceSayResult> {
	const roster = await deps.getRoster();
	await deps.palette.ready();
	const plan = planOperatorLine(text, roster, deps.palette);
	if (!plan) {
		return {
			plan: null,
			summary: null,
			outcome: 'not-a-command',
			steps: [],
			line: VOICE_SAY_NOT_A_COMMAND,
		};
	}
	const summary = describeOperatorPlan(plan);
	if (options.dryRun) return { plan, summary, outcome: 'planned', steps: [] };

	const steps: VoiceSayStep[] = [];
	let outcome: VoiceSayOutcome = 'ran';
	let line: string | undefined;
	let choices: string[] | undefined;

	const step = async (action: OperatorAction): Promise<boolean> => {
		// Heard without a press, a run is typed and waits for "yes". `--yes` is the
		// press, for a terminal run and for words that would be sent to an agent.
		const heldRun = action.kind === 'terminal-input' && action.submit === true && !action.target;
		const heldSend = action.kind === 'composer-input' && action.submit === true;
		const held = (heldRun || heldSend) && !options.yes;
		const performed: OperatorAction = held ? { ...action, submit: false } : action;
		try {
			let result = await deps.operate(performed, { roster });
			if (result.confirm) {
				if (!options.yes) {
					outcome = 'question';
					line = result.spoken;
					return false;
				}
				result = await deps.operate(result.confirm, { roster });
			}
			const ranHeld = held && result.ok;
			steps.push({
				action: action.kind,
				ok: result.ok,
				line: result.spoken,
				...(ranHeld ? { held: true } : {}),
			});
			if (!result.ok) {
				outcome = 'failed';
				return false;
			}
			if (ranHeld) {
				outcome = 'question';
				line = heldSend ? VOICE_SAY_SEND_HELD : VOICE_SAY_RUN_HELD;
				return false;
			}
			return true;
		} catch (error) {
			if (!(error instanceof VoiceDispatchError)) throw error;
			steps.push({ action: action.kind, ok: false, line: error.message });
			outcome = 'failed';
			return false;
		}
	};

	await carryOutOperatorPlan(plan, {
		step,
		confirm: async (confirm) => {
			if (options.yes) {
				await step(confirm.action);
				return;
			}
			outcome = 'question';
			line = confirm.question;
		},
		ask: async (ask) => {
			outcome = 'options';
			line = ask.question;
			choices = ask.options.map((option) => option.label);
		},
		refuse: async (refuse) => {
			outcome = 'refused';
			line = refuse.spoken;
		},
	});

	return {
		plan,
		summary,
		outcome,
		steps,
		...(line !== undefined ? { line } : {}),
		...(choices ? { options: choices } : {}),
	};
}
