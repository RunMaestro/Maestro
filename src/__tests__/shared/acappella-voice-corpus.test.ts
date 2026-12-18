/**
 * The Operator's phrase corpus, held to its two rules.
 *
 * A command line keeps the plan it has today, so a grammar change that sends
 * one somewhere else fails by name. A request line never runs as a certain
 * command, because a request read as a command is thrown away: the person asked
 * an agent for something and the window moved instead. A request that opens
 * with an instant command may be ended early after that command, and at no
 * other word. A line opened with the escape word ("literally") is words, and
 * no other line opens with it.
 *
 * The lines and the fixture roster and palette live in
 * `fixtures/acappella/voice-lines.ts`.
 */

import { describe, expect, it } from 'vitest';
import {
	instantCommandPlan,
	operatorPlanKey,
	planOperatorIntent,
} from '../../shared/acappella/operator-intent';
import { operatorPlanActs, stripVerbatimEscape } from '../../shared/acappella/voice-mode';
import {
	COMMAND_LINES,
	COMMANDS,
	INSTANT_PREFIX_LINES,
	MISREAD_REQUEST_LINES,
	PENDING_COMMAND_LINES,
	REQUEST_LINES,
	ROSTER,
	VERBATIM_LINES,
} from '../fixtures/acappella/voice-lines';

const context = { roster: ROSTER, commands: COMMANDS };

describe('the voice phrase corpus', () => {
	it('holds enough lines on each side to judge a grammar change by', () => {
		expect(COMMAND_LINES.length).toBeGreaterThanOrEqual(60);
		expect(REQUEST_LINES.length).toBeGreaterThanOrEqual(60);
	});

	it('lists every line once, and never on both sides', () => {
		const commands = COMMAND_LINES.map((entry) => entry.line);
		const pending = PENDING_COMMAND_LINES.map((entry) => entry.line);
		const misread = MISREAD_REQUEST_LINES.map((entry) => entry.line);
		const verbatim = VERBATIM_LINES.map((entry) => entry.line);
		const all = [...commands, ...REQUEST_LINES, ...pending, ...misread, ...verbatim];
		expect(all.filter((line, index) => all.indexOf(line) !== index)).toEqual([]);
	});

	it.each(COMMAND_LINES)('reads "$line" as $expect', ({ line, expect: key }) => {
		const plan = planOperatorIntent(line, context);
		expect(plan, `"${line}" gave no plan`).not.toBeNull();
		expect(plan!.tentative, `"${line}" gave a tentative plan`).toBeFalsy();
		expect(plan!.kind === 'run' || plan!.kind === 'confirm', `"${line}" gave ${plan!.kind}`).toBe(
			true
		);
		expect(operatorPlanKey(plan!), `"${line}"`).toBe(key);
	});

	it.each(REQUEST_LINES)('never runs "%s" as a command', (line) => {
		const plan = planOperatorIntent(line, context);
		const certain = operatorPlanActs(plan, 'certain');
		expect(certain, `"${line}" planned as ${plan ? operatorPlanKey(plan) : 'nothing'}`).toBe(false);
	});

	it.each(VERBATIM_LINES)('sends "$line" as the words "$rest"', ({ line, rest }) => {
		expect(stripVerbatimEscape(line)).toBe(rest);
		// The rest alone is a command, so only the escape keeps the line words.
		expect(operatorPlanActs(planOperatorIntent(rest, context), 'certain'), `"${rest}"`).toBe(true);
	});

	it('takes no command or request line for an escaped one', () => {
		const escaped = [...COMMAND_LINES.map((entry) => entry.line), ...REQUEST_LINES].filter(
			(line) => stripVerbatimEscape(line) !== null
		);
		expect(escaped).toEqual([]);
	});

	// A pause right after the opening command runs that command: the accepted
	// cost of the early look. What it can guarantee is that no OTHER point in the
	// sentence ends it early, and the sentence as a whole never does.
	it.each(INSTANT_PREFIX_LINES)('ends "$line" early only after "$command"', ({ line, command }) => {
		expect(instantCommandPlan(command, context), `"${command}"`).not.toBeNull();
		const words = line.split(' ');
		const ending = words
			.map((_, index) => words.slice(0, index + 1).join(' '))
			.filter((prefix) => instantCommandPlan(prefix, context) !== null);
		expect(ending).toEqual([command]);
		expect(instantCommandPlan(line, context)).toBeNull();
	});
});
