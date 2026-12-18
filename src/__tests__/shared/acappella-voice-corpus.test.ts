/**
 * The Operator's phrase corpus, held to its two rules.
 *
 * A command line keeps the plan it has today, so a grammar change that sends
 * one somewhere else fails by name. A request line never runs as a certain
 * command, because a request read as a command is thrown away: the person asked
 * an agent for something and the window moved instead.
 *
 * The lines and the fixture roster and palette live in
 * `fixtures/acappella/voice-lines.ts`.
 */

import { describe, expect, it } from 'vitest';
import { operatorPlanKey, planOperatorIntent } from '../../shared/acappella/operator-intent';
import {
	COMMAND_LINES,
	COMMANDS,
	MISREAD_REQUEST_LINES,
	PENDING_COMMAND_LINES,
	REQUEST_LINES,
	ROSTER,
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
		const all = [...commands, ...REQUEST_LINES, ...pending, ...misread];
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
		const certain =
			plan !== null && !plan.tentative && (plan.kind === 'run' || plan.kind === 'confirm');
		expect(certain, `"${line}" planned as ${plan ? operatorPlanKey(plan) : 'nothing'}`).toBe(false);
	});
});
