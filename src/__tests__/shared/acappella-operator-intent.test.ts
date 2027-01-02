/**
 * The Operator's ear: a loosely spoken sentence read against everything the
 * interface can do.
 *
 * The contract has two halves and both are pinned. It must say YES to the way
 * people actually talk ("collapse the left panel", a mangled agent name, two
 * commands in one breath), and it must still say NO to a request that merely
 * contains a control's words, because a false match throws a real request away.
 */

import { describe, expect, it } from 'vitest';
import {
	MAX_PLAN_ACTIONS,
	OPERATOR_NO_CONTROL,
	commandCouldGrow,
	instantCommandPlan,
	isInstantPlan,
	matchOperatorChoice,
	nearestOperatorCommands,
	operatorPlanKey,
	planCountTopUp,
	planOperatorIntent,
	spokenCount,
	spokenNameScore,
	type OperatorPlan,
} from '../../shared/acappella/operator-intent';
import type { OperatorAction } from '../../shared/acappella/operator';
import { operatorPlanActs } from '../../shared/acappella/voice-mode';
import { agent, COMMANDS, ROSTER } from '../fixtures/acappella/voice-lines';

const context = { roster: ROSTER, commands: COMMANDS };
const plan = (utterance: string): OperatorPlan | null => planOperatorIntent(utterance, context);

/** The actions a certain plan runs, or the plan itself when it is anything else. */
function actions(utterance: string): OperatorAction[] | OperatorPlan | null {
	const result = plan(utterance);
	return result?.kind === 'run' ? result.actions : result;
}

const run = (id: string) => {
	const row = COMMANDS.find((entry) => entry.id === id)!;
	return { kind: 'run-command', id: row.id, label: row.label };
};
const surface = (id: string) => ({ kind: 'open-surface', surface: id });
const goTo = (sessionId: string, tabId?: string) => ({
	kind: 'go-to',
	sessionId,
	...(tabId ? { tabId } : {}),
});

describe('planOperatorIntent: the side panels', () => {
	it.each([
		['collapse the left panel', [{ kind: 'panel', side: 'left', mode: 'close' }]],
		['Open the right panel.', [{ kind: 'panel', side: 'right', mode: 'open' }]],
		['toggle the sidebar', [{ kind: 'panel', side: 'left', mode: 'toggle' }]],
		['hide the agent list', [{ kind: 'panel', side: 'left', mode: 'close' }]],
		[
			'hide both panels',
			[
				{ kind: 'panel', side: 'left', mode: 'close' },
				{ kind: 'panel', side: 'right', mode: 'close' },
			],
		],
		['show history', [{ kind: 'panel', side: 'right', mode: 'open', tab: 'history' }]],
		['show me the files', [{ kind: 'panel', side: 'right', mode: 'open', tab: 'files' }]],
		['go to the auto run tab', [{ kind: 'panel', side: 'right', mode: 'open', tab: 'autorun' }]],
		['close the history panel', [{ kind: 'panel', side: 'right', mode: 'close' }]],
		['Put away the sidebar.', [{ kind: 'panel', side: 'left', mode: 'close' }]],
		['Pop open the right panel.', [{ kind: 'panel', side: 'right', mode: 'open' }]],
		// A misheard "auto run" is still the Auto Run tab.
		['Autoron docs.', [{ kind: 'panel', side: 'right', mode: 'open', tab: 'autorun' }]],
	])('reads %s', (utterance, expected) => {
		expect(actions(utterance)).toEqual(expected);
	});

	it.each([
		// A panel noun in the plural is both panels.
		['Collapse the panels.', 'close'],
		// Zen mode is both panels folded away; leaving it brings them back.
		['Zen mode.', 'close'],
		['Enter zen mode.', 'close'],
		['Exit zen mode.', 'open'],
	])('reads %s as both panels %s', (utterance, mode) => {
		expect(actions(utterance)).toEqual([
			{ kind: 'panel', side: 'left', mode },
			{ kind: 'panel', side: 'right', mode },
		]);
	});

	it('leaves a bare "history" alone: it may be the start of a sentence', () => {
		expect(plan('history')).toBeNull();
	});
});

describe('planOperatorIntent: surfaces and the command palette', () => {
	it.each([
		['show running agents', [surface('agent-switcher')]],
		['switch agents', [surface('agent-switcher')]],
		['go to the memory view', [surface('memory-viewer')]],
		['show the session log', [surface('logs')]],
		['open the command palette', [surface('quick-actions')]],
		['go to graph view', [run('graph')]],
		['open a file', [run('fileSearch')]],
		['show me the git diff', [run('gitDiff')]],
		['view the git log', [run('gitLog')]],
		['change the theme', [run('theme')]],
		['make a new agent', [run('newAgent')]],
		['Open the command menu.', [surface('quick-actions')]],
		['Open automations.', [surface('cue')]],
		['Hot keys.', [surface('shortcuts')]],
		// A row that names the session is said by what is in front.
		['Restore the tab.', [run('reopenClosedTab')]],
		['Star this tab.', [run('toggleStarTab')]],
		['Unstar this tab.', [run('toggleStarTab')]],
		['Mark this tab as unread.', [run('markTabUnread')]],
		['Bookmark this agent.', [run('toggleBookmark')]],
		// A keyword alone is the palette's own search aid, never a spoken command.
		['start voice', null],
	])('reads %s', (utterance, expected) => {
		expect(actions(utterance)).toEqual(expected);
	});

	it('prefers the words said to the letter over a near miss', () => {
		// "Snoozed Tabs" is a surface and one letter away; the command is what was said.
		expect(actions('snooze this tab')).toEqual([run('snooze')]);
	});

	it('keeps "snoozes" the list and "snooze" the order', () => {
		expect(actions('Snooze it.')).toEqual([run('snooze')]);
		expect(actions('Show my snoozes.')).toEqual([surface('snoozed-tabs')]);
	});

	it('does not ask between a surface and its tab when the tab label is only a verb', () => {
		// The Settings tab "Display" reads as the verb "display": it adds no word.
		expect(actions('Settings.')).toEqual([surface('settings')]);
		expect(actions('Open preferences.')).toEqual([surface('settings')]);
	});

	it('opens a surface on a tab it names', () => {
		expect(actions('open settings shortcuts')).toEqual([
			{ kind: 'open-surface', surface: 'settings', tab: 'shortcuts' },
		]);
	});

	it('never offers a palette jump row: going to an agent is the roster', () => {
		expect(actions('jump to backend')).toEqual([goTo('a-backend')]);
	});

	it('works with no palette at all, on surfaces and panels alone', () => {
		expect(planOperatorIntent('show running agents', { roster: ROSTER })).toEqual({
			kind: 'run',
			actions: [surface('agent-switcher')],
		});
		expect(planOperatorIntent('show me the git diff', { roster: ROSTER })).toBeNull();
	});
});

describe('planOperatorIntent: agents and tabs by a name a recogniser can mangle', () => {
	it.each([
		['go to paper lantern', goTo('a-lantern')],
		['switch to the marketing agent', goTo('a-marketing')],
		['take me to acapella', goTo('a-voice')],
		['go to run maestro', goTo('a-site')],
		['go to the auth migration tab', goTo('a-main', 't-auth')],
		// The whole name beats the longer name it is half of.
		['go to maestro', goTo('a-main')],
	])('reads %s', (utterance, expected) => {
		expect(actions(utterance)).toEqual([expected]);
	});

	it('a control named whole beats an agent that only resembles what was said', () => {
		// "back" is most of "Backend", and all of Navigate Back.
		expect(actions('go back')).toEqual([run('navBack')]);
		// The Sketch Books list, named whole, beats an agent called "...-sketch-book".
		const sketchRoster = [...ROSTER, agent('a-sketch', 'burn/2026-10-15-sketch-book')];
		expect(planOperatorIntent('go to sketch books', { roster: sketchRoster })?.actions).toEqual([
			surface('sketch-books'),
		]);
	});

	it('asks when two names fit equally, naming both', () => {
		const tied = planOperatorIntent('go to the api', {
			roster: [agent('a-1', 'API Server'), agent('a-2', 'API Client')],
		});
		expect(tied).toMatchObject({ kind: 'ask', question: 'API Server, or API Client?' });
		expect(tied?.tentative).toBeUndefined();
	});

	it('scores a spoken name by letters, by words, and by a long enough run', () => {
		expect(spokenNameScore('run maestro', 'RunMaestro.ai')).toBeGreaterThan(0.5);
		expect(spokenNameScore('paper lantern', 'burn/2026-10-15-paper-lantern')).toBeGreaterThan(0.5);
		expect(spokenNameScore('maestro', 'Maestro')).toBe(1);
		expect(spokenNameScore('database', 'Backend')).toBe(0);
	});
});

describe('planOperatorIntent: files, the browser, and closing what is open', () => {
	it.each([
		['open the file read me dot md', [{ kind: 'open-file', query: 'read me.md' }]],
		['open package.json', [{ kind: 'open-file', query: 'package.json' }]],
		[
			'navigate that browser tab to hacker news dot com',
			[{ kind: 'browse', address: 'https://hackernews.com' }],
		],
		['go to github.com', [{ kind: 'browse', address: 'https://github.com' }]],
		[
			'google rust lifetimes',
			[{ kind: 'browse', address: 'https://www.google.com/search?q=rust%20lifetimes' }],
		],
		['Open the readme.', [{ kind: 'open-file', query: 'readme' }]],
		['close that', [{ kind: 'dismiss' }]],
		['escape', [{ kind: 'dismiss' }]],
		['Never mind.', [{ kind: 'dismiss' }]],
		['Forget it.', [{ kind: 'dismiss' }]],
		['Cancel that.', [{ kind: 'dismiss' }]],
		// "Back out" leaves what is on top; "back" alone is Navigate Back.
		['Back out.', [{ kind: 'dismiss' }]],
		// A surface has no close command of its own: closing the one named is Escape.
		['close settings', [{ kind: 'dismiss' }]],
		// The strict grammar still owns the tab.
		['close this tab', [{ kind: 'close-tab' }]],
	])('reads %s', (utterance, expected) => {
		expect(actions(utterance)).toEqual(expected);
	});

	it.each([
		'find the file where we register shortcuts and add one',
		'open the file that handles routing',
		'find the file with the bug',
	])('reads "%s" as a file described for an agent, not one named', (utterance) => {
		expect(plan(utterance)).toBeNull();
	});

	it('takes a name that reads like a clause when the file is called that', () => {
		expect(actions('open the file called what is new dot md')).toEqual([
			{ kind: 'open-file', query: 'what is new.md' },
		]);
	});

	it('an address is a browser tab, whatever verb opened it', () => {
		expect(actions('open github dot com')).toEqual([
			{ kind: 'open-tab', tab: 'browser', url: 'https://github.com' },
		]);
	});
});

describe('planOperatorIntent: several commands in one breath', () => {
	it('runs every step in order when every step is a command', () => {
		expect(actions('collapse the left panel and then open the right panel')).toEqual([
			{ kind: 'panel', side: 'left', mode: 'close' },
			{ kind: 'panel', side: 'right', mode: 'open' },
		]);
		expect(actions('go to backend and open a new terminal')).toEqual([
			goTo('a-backend'),
			{ kind: 'open-tab', tab: 'terminal' },
		]);
	});

	it('does not read a joined sentence as one loose command', () => {
		// Every word of Toggle Right Panel is in here; it is two steps.
		expect(actions('close that and open the right panel')).toEqual([
			{ kind: 'dismiss' },
			{ kind: 'panel', side: 'right', mode: 'open' },
		]);
	});

	it.each([
		'go to backend and tell it to run the tests',
		'open a new tab and tell it to fix the bug',
		'open the logs and find the error',
	])('leaves %s to the Brain: one step is a request', (utterance) => {
		expect(plan(utterance)).toBeNull();
	});

	it('reads sentences said one after another as steps when each is a command', () => {
		const next = { kind: 'navigate', request: { action: 'tab', direction: 'next' } };
		expect(actions('Next tab, next tab.')).toEqual([next, next]);
		expect(actions('Next tab. Next tab.')).toEqual([next, next]);
		expect(actions('Close this tab. Open a new terminal.')).toEqual([
			{ kind: 'close-tab' },
			{ kind: 'open-tab', tab: 'terminal' },
		]);
	});

	it.each([
		"Never mind, I'll do it myself later tonight.",
		"Forget it, you're useless.",
		'next, tab through the form fields and check focus',
	])('reads %s whole when one sentence is not a command', (utterance) => {
		const result = plan(utterance);
		expect(result?.kind === 'run' && !result.tentative).toBe(false);
	});

	it('keeps a command with "and" in it whole when the strict grammar reads it', () => {
		expect(actions('run git add and git commit in the terminal')).toEqual([
			expect.objectContaining({ kind: 'terminal-input', submit: true }),
		]);
	});
});

describe('planOperatorIntent: an agent or tab by place', () => {
	const place = (action: string, index: number | 'last') => ({
		kind: 'navigate',
		request: { action, index },
	});

	it('runs a place as a certain command', () => {
		const certain = plan('agent three');
		expect(certain?.kind === 'run' && !certain.tentative).toBe(true);
		expect(actions('agent three')).toEqual([place('agent', 3)]);
		expect(actions('last tab')).toEqual([place('tab', 'last')]);
		expect(actions('Tab to.')).toEqual([place('tab', 2)]);
	});

	it('runs places and walks said together as steps', () => {
		expect(actions('First agent, second tab.')).toEqual([place('agent', 1), place('tab', 2)]);
		expect(actions('go to agent two and then next tab')).toEqual([
			place('agent', 2),
			{ kind: 'navigate', request: { action: 'tab', direction: 'next' } },
		]);
	});

	it.each(['tab two is broken', 'agent three never replies', 'the first tab should be pinned'])(
		'never runs %s as a command',
		(utterance) => {
			const result = plan(utterance);
			expect(result?.kind === 'run' && !result.tentative).toBe(false);
		}
	);

	it('keys a place by its number or last', () => {
		expect(operatorPlanKey(plan('third agent')!)).toBe('nav:agent:3');
		expect(operatorPlanKey(plan('the last tab')!)).toBe('nav:tab:last');
	});
});

describe('planOperatorIntent: repeats', () => {
	const walk = (action: string, direction: string) => ({
		kind: 'navigate',
		request: { action, direction },
	});
	const times = (action: object, count: number) => Array.from({ length: count }, () => action);

	it.each([
		['next tab twice', walk('tab', 'next'), 2],
		['Next agent two times.', walk('agent', 'next'), 2],
		['previous tab three times', walk('tab', 'previous'), 3],
		['next unread twice', walk('unread', 'next'), 2],
		['next tab once', walk('tab', 'next'), 1],
		['next tab 4 times', walk('tab', 'next'), 4],
		['go to the previous agent one time', walk('agent', 'previous'), 1],
	])('runs "%s" as the walk repeated', (utterance, action, count) => {
		expect(actions(utterance)).toEqual(times(action, count));
	});

	it('clamps a count above five to five', () => {
		expect(actions('next tab ten times')).toEqual(times(walk('tab', 'next'), 5));
		expect(actions('next tab 40 times')).toEqual(times(walk('tab', 'next'), 5));
	});

	it('reads a count on any other command as an unexplained word', () => {
		for (const utterance of [
			'close this tab twice',
			'open settings twice',
			'collapse the left panel twice',
			'run npm test twice',
			'next tab third times',
		]) {
			const result = plan(utterance);
			expect(result?.kind === 'run' && !result.tentative, utterance).toBe(false);
		}
	});

	it('reads one walk said more times than a breath carries as a clamped count', () => {
		expect(actions('Next tab. Next tab. Next tab. Next tab. Next tab. Next tab.')).toEqual(
			times(walk('tab', 'next'), 5)
		);
	});

	it('caps a whole line of counted walks, not only each count', () => {
		// Two counts of five would be ten walks: each is in its cap, the line is not.
		expect(actions('Next tab five times. Next tab five times.')).toEqual(
			times(walk('tab', 'next'), MAX_PLAN_ACTIONS)
		);
	});

	describe('again', () => {
		const PHRASES = ['again', 'Do that again.', 'once more', 'Same again.', 'One more time.'];
		const withLast = (utterance: string, lastActions: OperatorAction[]) =>
			planOperatorIntent(utterance, { ...context, lastActions });

		it.each(PHRASES)('runs the last walk again on "%s"', (utterance) => {
			const last: OperatorAction[] = [
				{ kind: 'navigate', request: { action: 'tab', direction: 'next' } },
			];
			expect(withLast(utterance, last)).toEqual({ kind: 'run', actions: last });
		});

		it('leaves a request that ends in "again" to the agent it was said to', () => {
			const last: OperatorAction[] = [
				{ kind: 'navigate', request: { action: 'tab', direction: 'next' } },
			];
			// "Run it again" reruns an agent's work; "repeat that" asks for speech.
			for (const utterance of ['run it again', 'Run that again.', 'repeat that', 'repeat it']) {
				expect(withLast(utterance, last), utterance).toBeNull();
			}
		});

		it('repeats every action of the last plan when each is safe to repeat', () => {
			const last: OperatorAction[] = [
				{ kind: 'panel', side: 'left', mode: 'toggle' },
				{ kind: 'navigate', request: { action: 'agent', index: 2 } },
				{ kind: 'navigate', request: { action: 'unread', direction: 'next' } },
			];
			expect(withLast('again', last)).toEqual({ kind: 'run', actions: last });
		});

		it('is no command at all when there is no last plan', () => {
			for (const utterance of PHRASES) {
				expect(plan(utterance), utterance).toBeNull();
				expect(withLast(utterance, []), utterance).toBeNull();
			}
		});

		it('is no command at all when any of the last plan is unsafe to repeat', () => {
			for (const last of [
				[{ kind: 'close-tab' }],
				[{ kind: 'panel', side: 'left', mode: 'close' }],
				[{ kind: 'open-tab', tab: 'ai' }],
				[{ kind: 'navigate', request: { action: 'tab', direction: 'next' } }, { kind: 'dismiss' }],
			] as OperatorAction[][]) {
				expect(withLast('again', last), JSON.stringify(last)).toBeNull();
			}
		});

		it.each(['say that again', 'run the tests again', 'try that again with the other account'])(
			'never runs "%s" as a repeat',
			(utterance) => {
				const last: OperatorAction[] = [
					{ kind: 'navigate', request: { action: 'tab', direction: 'next' } },
				];
				const result = withLast(utterance, last);
				expect(result?.kind === 'run' && !result.tentative).toBe(false);
			}
		);
	});
});

describe('planOperatorIntent: commands that remove something', () => {
	it.each([
		['close all tabs', 'closeAll', 'Close All Tabs. Say yes to confirm.'],
		['remove this agent', 'removeAgent', 'Remove Agent: acappella+. Say yes to confirm.'],
	])('asks before %s', (utterance, id, question) => {
		expect(plan(utterance)).toEqual({ kind: 'confirm', action: run(id), question });
	});
});

describe('planOperatorIntent: dictating one line', () => {
	/** Words typed because a box was named: "type X here". */
	const typing = (text: string) => [{ kind: 'composer-input', text }];
	/** Words typed because the sentence opened with "dictate". */
	const dictated = (text: string, submit?: boolean) => [
		{ kind: 'composer-input', text, ...(submit ? { submit: true } : {}), dictated: true },
	];

	it.each([
		['Dictate Hello, world. How are you?', dictated('Hello, world. How are you?')],
		['dictate looks good to me, and send it.', dictated('looks good to me', true)],
		['Type auth bug here.', typing('auth bug')],
		['type auth bug in the box', typing('auth bug')],
		['type auth bug into the field', typing('auth bug')],
		['type auth bug into the input', typing('auth bug')],
		// The text is words, whatever it says: no count, no steps, no length cap.
		['dictate see you twice', dictated('see you twice')],
		['dictate open settings and then next tab', dictated('open settings and then next tab')],
		[
			'dictate the migration ran twice on staging because the lock was released before the second worker started',
			dictated(
				'the migration ran twice on staging because the lock was released before the second worker started'
			),
		],
	])('types "%s"', (utterance, expected) => {
		expect(actions(utterance)).toEqual(expected);
	});

	it('acts at once in every scope the Operator reaches, with no confirmation and no early end', () => {
		for (const utterance of ['dictate hello', 'dictate hello and send it']) {
			const result = plan(utterance);
			expect(result?.kind, utterance).toBe('run');
			expect(operatorPlanActs(result, 'full'), utterance).toBe(true);
			expect(operatorPlanActs(result, 'certain'), utterance).toBe(true);
			expect(operatorPlanActs(result, 'none'), utterance).toBe(false);
			expect(isInstantPlan(result), utterance).toBe(false);
		}
	});

	it.each(['type hello here', 'Run npm test.', 'run git status in the terminal'])(
		'leaves "%s" to the agent in Tab and Agent mode: it is what people say to one',
		(utterance) => {
			const result = plan(utterance);
			expect(result?.kind, utterance).toBe('run');
			expect(operatorPlanActs(result, 'full'), utterance).toBe(true);
			expect(operatorPlanActs(result, 'certain'), utterance).toBe(false);
		}
	);

	it.each([
		'type check the repo',
		'write a test',
		'write a function that dictates the order',
		'type the user id as a string, not a number',
		'write the validation in the field',
		'dictate',
	])('never reads "%s" as typing', (utterance) => {
		const result = plan(utterance);
		expect(operatorPlanActs(result, 'certain'), JSON.stringify(result)).toBe(false);
	});
});

describe('planOperatorIntent: saying no', () => {
	it.each([
		'fix the left panel collapse bug',
		'show me the failing tests in the auth module',
		'what are you working on',
		'tell backend to deploy',
		'create a new agent that handles billing',
		'close the deal with the client',
		'open the right thing',
		'what did I touch since this morning',
	])('leaves %s alone', (utterance) => {
		expect(plan(utterance)).toBeNull();
	});

	it('marks an order about the interface that nothing fits as a tentative refusal', () => {
		expect(plan('collapse the foo panel')).toEqual({
			kind: 'refuse',
			spoken: OPERATOR_NO_CONTROL,
			tentative: true,
		});
	});

	it('leaves a sentence too long to be a command to the Brain', () => {
		expect(
			plan('open the settings because I want to change how the theme looks in the left panel today')
		).toBeNull();
	});
});

describe('operatorPlanKey', () => {
	it('names what each step acts on, in order', () => {
		expect(operatorPlanKey(plan('go to the auth migration tab')!)).toBe('go-to:a-main/t-auth');
		expect(operatorPlanKey(plan('go to backend and open a new terminal')!)).toBe(
			'go-to:a-backend + open-tab:terminal'
		);
		expect(operatorPlanKey(plan('next unread')!)).toBe('nav:unread:next');
		expect(operatorPlanKey(plan('run git status in the terminal')!)).toBe(
			'terminal:run:git status'
		);
	});

	it('marks a confirmation, a question and a tentative refusal', () => {
		expect(operatorPlanKey(plan('close all tabs')!)).toBe('confirm command:closeAll');
		const tied = planOperatorIntent('go to the api', {
			roster: [agent('a-1', 'API Server'), agent('a-2', 'API Client')],
		});
		expect(operatorPlanKey(tied!)).toBe('ask go-to:a-1 | go-to:a-2');
		expect(operatorPlanKey(plan('collapse the foo panel')!)).toBe('tentative refuse');
	});
});

describe('matchOperatorChoice', () => {
	const options = [
		{ label: 'API Server', action: goTo('a-1') as OperatorAction },
		{ label: 'API Client', action: goTo('a-2') as OperatorAction },
	];

	it('picks by position or by the distinguishing word', () => {
		expect(matchOperatorChoice('the first one', options, false)).toBe(0);
		expect(matchOperatorChoice('the second', options, false)).toBe(1);
		expect(matchOperatorChoice('client', options, false)).toBe(1);
	});

	it('takes "yes" for a single option and never between two', () => {
		expect(matchOperatorChoice('yes', options.slice(0, 1), true)).toBe(0);
		expect(matchOperatorChoice('yes', options, true)).toBeNull();
	});

	it('is null for an answer about something else, or one that fits both', () => {
		expect(matchOperatorChoice('run the tests', options, false)).toBeNull();
		expect(matchOperatorChoice('api', options, false)).toBeNull();
	});
});

describe('nearestOperatorCommands', () => {
	it('names the controls that share a word with what was said, whatever the verb', () => {
		const nearest = nearestOperatorCommands('what does git say changed', context);
		expect(nearest).toEqual(expect.arrayContaining(['Git: View Diff', 'Git: View Log']));
		expect(nearest.length).toBeLessThanOrEqual(12);
	});

	it('is empty for a sentence with nothing to match', () => {
		expect(nearestOperatorCommands('um', context)).toEqual([]);
	});
});

describe('isInstantPlan', () => {
	const runs = (...list: OperatorAction[]): OperatorPlan => ({ kind: 'run', actions: list });
	const walk: OperatorAction = { kind: 'navigate', request: { action: 'tab', direction: 'next' } };

	it.each<[string, OperatorAction]>([
		['"where am I"', { kind: 'navigate', request: { action: 'where' } }],
		[
			'a walk through the unread',
			{ kind: 'navigate', request: { action: 'unread', direction: 'next' } },
		],
		[
			'a walk between agents',
			{ kind: 'navigate', request: { action: 'agent', direction: 'previous' } },
		],
		['a tab by place', { kind: 'navigate', request: { action: 'tab', index: 2 } }],
		[
			'the unread filter',
			{ kind: 'navigate', request: { action: 'unread-filter', scope: 'tabs', mode: 'on' } },
		],
		['a side panel', { kind: 'panel', side: 'left', mode: 'close' }],
		['a surface', { kind: 'open-surface', surface: 'settings', tab: 'shortcuts' }],
		['an agent', { kind: 'go-to', sessionId: 'a-main' }],
		['a tab of an agent', { kind: 'go-to', sessionId: 'a-main', tabId: 't-auth' }],
		['Escape', { kind: 'dismiss' }],
		['who is working', { kind: 'report-working' }],
	])('runs %s the moment it is said', (_name, action) => {
		expect(isInstantPlan(runs(action))).toBe(true);
	});

	it.each<[string, OperatorAction]>([
		[
			'a side panel asked through nav',
			{ kind: 'navigate', request: { action: 'panel', side: 'left', mode: 'close' } },
		],
		['the command list', { kind: 'navigate', request: { action: 'commands' } }],
		['Escape asked through nav', { kind: 'navigate', request: { action: 'dismiss' } }],
		[
			'a palette row asked through nav',
			{ kind: 'navigate', request: { action: 'command', id: 'toggleRight' } },
		],
		[
			'a file asked through nav',
			{ kind: 'navigate', request: { action: 'file', query: 'readme' } },
		],
		[
			'an address asked through nav',
			{ kind: 'navigate', request: { action: 'browse', address: 'example.com' } },
		],
		['a new tab in an agent', { kind: 'go-to', sessionId: 'a-main', newTab: true }],
		['a palette row', { kind: 'run-command', id: 'toggleRight', label: 'Toggle Right Panel' }],
		['a file', { kind: 'open-file', query: 'readme' }],
		['an address', { kind: 'browse', address: 'example.com' }],
		['a new tab', { kind: 'open-tab', tab: 'ai' }],
		['closing a tab', { kind: 'close-tab' }],
		['typing into the message box', { kind: 'composer-input', text: 'hello' }],
		['typing into a terminal', { kind: 'terminal-input', text: 'ls', submit: true }],
	])('waits for the sentence to end before %s', (_name, action) => {
		expect(isInstantPlan(runs(action))).toBe(false);
	});

	it('waits when any one step of several waits', () => {
		expect(isInstantPlan(runs(walk, walk))).toBe(true);
		expect(isInstantPlan(runs(walk, { kind: 'close-tab' }))).toBe(false);
	});

	it('waits for anything that is not a certain run with something in it', () => {
		const choices = [{ label: 'Escape', action: { kind: 'dismiss' } as OperatorAction }];
		for (const other of [
			null,
			runs(),
			{ kind: 'confirm', action: walk, question: 'Run that? Say yes to confirm.' },
			{ kind: 'ask', question: 'Which one?', options: choices },
			{ kind: 'ask', question: 'Did you mean Escape?', options: choices, tentative: true },
			{ kind: 'refuse', spoken: OPERATOR_NO_CONTROL, tentative: true },
		] as Array<OperatorPlan | null>) {
			expect(isInstantPlan(other), JSON.stringify(other)).toBe(false);
		}
	});
});

describe('commandCouldGrow', () => {
	const grows = (utterance: string) => commandCouldGrow(utterance, context);
	const key = (utterance: string) => operatorPlanKey(plan(utterance)!);

	it.each([
		'next tab',
		'Next tab.',
		'previous unread',
		'next agent',
		'collapse the left panel',
		'where am I',
		'who is working',
		'close it',
		'unread only',
		'open the memory view',
		'tab two',
		'go to paper lantern',
		'go to backend api',
		'never mind',
		'go to the next unread',
	])('takes "%s" as said in full', (utterance) => {
		expect(grows(utterance)).toBe(false);
	});

	it.each(['next tab and', 'next tab then', 'go to the', 'go to the next unread and'])(
		'waits on "%s": the last word joins on or opens a phrase',
		(utterance) => {
			expect(grows(utterance)).toBe(true);
		}
	);

	it.each(['close', 'hide', 'exit', 'cancel', 'please close', 'next tab and close'])(
		'waits on "%s": a verb with nothing after it',
		(utterance) => {
			expect(grows(utterance)).toBe(true);
		}
	);

	it.each([
		['next', 'next agent'],
		['previous', 'previous agent'],
		['unread', 'unread tabs'],
		['show unread', 'show unread only'],
		['close that', 'close that tab'],
	])('waits on "%s": one more word makes it "%s"', (said, longer) => {
		expect(key(longer)).not.toBe(key(said));
		expect(grows(said)).toBe(true);
	});

	it.each([
		['go to backend', 'go to backend api'],
		['backend', 'backend api'],
		['go to maestro', 'go to maestro marketing'],
		['open settings', 'open settings shortcuts'],
	])('waits on "%s": it stops inside a longer name, "%s"', (said, longer) => {
		expect(key(longer)).not.toBe(key(said));
		expect(grows(said)).toBe(true);
	});

	it('never counts a palette row as a longer name', () => {
		// Read loosely, "next unread" runs on into this row; the grammar's walk is what was said.
		expect(COMMANDS.some((row) => row.label === 'Next Unread / Draft Tab')).toBe(true);
		expect(grows('next unread')).toBe(false);
	});

	it('never counts a repeat count as growth', () => {
		expect(key('next tab twice')).not.toBe(key('next tab'));
		expect(grows('next tab')).toBe(false);
		expect(grows('next tab twice')).toBe(false);
	});

	it('reads a sentence break where the planner reads it', () => {
		expect(grows('Next tab. Next')).toBe(true);
		expect(grows('Go to backend.')).toBe(true);
	});
});

describe('instantCommandPlan', () => {
	it('is the plan of words that are an instant command and cannot grow', () => {
		for (const utterance of ['next tab', 'go to backend api', 'zen mode', 'next tab twice']) {
			expect(instantCommandPlan(utterance, context), utterance).toEqual(plan(utterance));
		}
	});

	it('is null for a command that could grow or that waits for the sentence to end', () => {
		for (const utterance of [
			'next',
			'go to backend',
			'open settings',
			'next tab and',
			'open a new tab',
			'close this tab',
			'go back',
			'run git status in the terminal',
			'tell backend to deploy',
		]) {
			expect(instantCommandPlan(utterance, context), utterance).toBeNull();
		}
	});
});

describe('a count said on its own after a walk', () => {
	const walk: OperatorAction = { kind: 'navigate', request: { action: 'tab', direction: 'next' } };

	it.each<[string, number]>([
		['twice', 2],
		['Twice.', 2],
		['two times', 2],
		['Three times.', 3],
		['5 times', 5],
		['once', 1],
		['one time', 1],
	])('hears "%s" as %i', (utterance, times) => {
		expect(spokenCount(utterance)).toBe(times);
	});

	it.each(['next tab twice', 'twice more', 'third times', 'zero times', 'times', ''])(
		'hears no count in "%s"',
		(utterance) => {
			expect(spokenCount(utterance)).toBeNull();
		}
	);

	it('owes the walk the times the count says, less the one that ran', () => {
		expect(planCountTopUp('twice', walk)).toEqual({ kind: 'run', actions: [walk] });
		expect(planCountTopUp('three times', walk)).toEqual({ kind: 'run', actions: [walk, walk] });
	});

	it('stays inside the cap a count said in one breath has', () => {
		expect(planCountTopUp('ten times', walk)).toEqual({
			kind: 'run',
			actions: [walk, walk, walk, walk],
		});
	});

	it('owes nothing for "once", for words that are not a count, or after anything but a walk', () => {
		expect(planCountTopUp('once', walk)).toBeNull();
		expect(planCountTopUp('one time', walk)).toBeNull();
		expect(planCountTopUp('next tab', walk)).toBeNull();
		expect(planCountTopUp('twice', { kind: 'dismiss' })).toBeNull();
		expect(planCountTopUp('twice', { kind: 'panel', side: 'left', mode: 'toggle' })).toBeNull();
	});
});

describe('planOperatorIntent: what is on screen', () => {
	const modalTabs = ['Overview', 'Tokens', 'Anthropic Usage'];
	const seen = (name: string) => ({
		kind: 'run',
		actions: [{ kind: 'press', request: { action: 'press', name, area: 'modal' }, seen: true }],
	});

	it('means the tab of the modal on top before a surface or an agent of that name', () => {
		const withModal = { ...context, modalTabs };
		expect(planOperatorIntent('Show me the Anthropic usage.', withModal)).toEqual(
			seen('Anthropic Usage')
		);
		expect(planOperatorIntent('open the tokens tab', withModal)).toEqual(seen('Tokens'));
		// Half a name is not the tab on screen.
		expect(planOperatorIntent('show me the usage', withModal)).not.toEqual(seen('Anthropic Usage'));
	});

	it('closes the modal on top by its name, and leaves another name alone', () => {
		const withModal = { ...context, modalName: 'Usage Dashboard' };
		const close = { kind: 'run', actions: [{ kind: 'dismiss' }] };
		expect(planOperatorIntent('close the usage dashboard', withModal)).toEqual(close);
		expect(planOperatorIntent('close the settings', withModal)).not.toEqual(close);
	});

	it('focuses a field by name, and leaves work about a field to the agent', () => {
		expect(plan('focus the search box')).toMatchObject({
			actions: [{ kind: 'press', request: { name: 'search box', mode: 'focus' } }],
		});
		expect(plan('focus on the code editor')).not.toMatchObject({ actions: [{ kind: 'press' }] });
	});

	it('holds a fold an agent could also be asked for as a guess', () => {
		expect(plan('expand the test coverage')).toMatchObject({ kind: 'run', tentative: true });
		expect(plan('expand the src folder')).not.toHaveProperty('tentative');
	});

	it('takes only a tab it has seen as a command while talking to an agent', () => {
		const press = plan('press the login button')!;
		expect(operatorPlanActs(press, 'full')).toBe(true);
		expect(operatorPlanActs(press, 'certain')).toBe(false);
		const tab = planOperatorIntent('show me the tokens', { ...context, modalTabs })!;
		expect(operatorPlanActs(tab, 'certain')).toBe(true);
	});

	it('lets a scroll run at a pause, and never a press of an unseen name', () => {
		expect(isInstantPlan(plan('scroll history down ten'))).toBe(true);
		expect(isInstantPlan(plan('press refresh'))).toBe(false);
	});
});
