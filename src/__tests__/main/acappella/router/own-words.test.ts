/**
 * @file own-words.test.ts
 *
 * The routing rules that are not left to a model: the agent gets the user's own
 * words, an old tab comes back only when it is asked for, and "the auth one" is a
 * question when it can be two things. In English, Farsi, and Farsi in Latin letters.
 */

import { describe, expect, it } from 'vitest';

import {
	asksForOldTab,
	onlyGoesThere,
	requestInOwnWords,
	tellsAnAgent,
	vagueMatches,
	withoutFillers,
} from '../../../../main/acappella/router/own-words';
import type { RosterAgent, RosterTab } from '../../../../shared/acappella/protocol';
import { FARSI_LINES } from '../../../../../scripts/acappella-farsi-lines';

const tab = (id: string, name: string, extra: Partial<RosterTab> = {}): RosterTab => ({
	id,
	name,
	lastActiveAt: 1,
	state: 'open',
	...extra,
});
const agent = (name: string, tabs: RosterTab[]): RosterAgent =>
	({
		sessionId: name.toLowerCase(),
		name,
		agentType: 'claude-code',
		cwd: '/',
		tabs,
	}) as RosterAgent;

const SPIKE = tab('spike', 'Rate Limit Spike', { state: 'snoozed' });
const BACKEND = agent('Backend', [tab('auth', 'Auth Refactor', { lastActiveAt: 9 }), SPIKE]);
const API = agent('API', [tab('old', 'Old Auth Spike', { state: 'closed' }), tab('gw', 'Gateway')]);
const FRONTEND = agent('Frontend', [tab('dark', 'Dark Mode')]);
const INFRA = agent('Infra', [tab('cluster', 'Cluster Upgrade')]);
const ROSTER = [BACKEND, API, FRONTEND, INFRA];

describe('requestInOwnWords', () => {
	const send = (utterance: string, to: RosterAgent | null, modelPrompt: string) =>
		requestInOwnWords(utterance, { agent: to, modelPrompt });

	it.each<[string, RosterAgent | null, string, string]>([
		// What the live runs did: a translation, a new sentence, another script.
		['test ha ro ejra kon', BACKEND, 'Run the tests.', 'test ha ro ejra kon'],
		[
			'oon spike rate limit ro dobare edame bede',
			BACKEND,
			'ادامهٔ همان آزمایش rate limit را پیش ببر.',
			'oon spike rate limit ro dobare edame bede',
		],
		[
			'alan kodoomeshoon saresh shoologhe',
			null,
			'Which agents are busy right now?',
			'alan kodoomeshoon saresh shoologhe',
		],
		['run the tests', BACKEND, 'Please run the entire test suite.', 'run the tests'],
	])('sends "%s" as it was said', (utterance, to, modelPrompt, expected) => {
		expect(send(utterance, to, modelPrompt)).toBe(expected);
	});

	it.each<[string, RosterAgent, string, string]>([
		['tell infra to bump the cluster version', INFRA, 'Bump it', 'bump the cluster version'],
		['ask the frontend agent to fix dark mode', FRONTEND, '?', 'fix dark mode'],
		['Backend, run the tests.', BACKEND, '?', 'run the tests.'],
		['Go to the backend agent and run the tests', BACKEND, '?', 'run the tests'],
		['in the auth tab, clean up the imports', BACKEND, '?', 'clean up the imports'],
		['have backend run the tests', BACKEND, 'run the tests', 'run the tests'],
		['fix the login in a new tab', BACKEND, 'fix the login', 'fix the login'],
		['be infra begoo version cluster ro bebare bala', INFRA, '?', 'version cluster ro bebare bala'],
		['به infra بگو نسخه‌ی کلاستر رو ببره بالا', INFRA, '?', 'نسخه‌ی کلاستر رو ببره بالا'],
		// The name is in another script, and the model's words show where it ends.
		['به ایجنت فرانت‌اند بگو تست بنویسه', FRONTEND, 'تست بنویسه', 'تست بنویسه'],
	])('takes only the address off "%s"', (utterance, to, modelPrompt, expected) => {
		expect(send(utterance, to, modelPrompt)).toBe(expected);
	});

	it.each<[string, RosterAgent, string]>([
		['auth middleware needs a test', BACKEND, 'needs a test'],
		['get the API docs updated', API, 'update the docs'],
		['tell backend the tests fail on CI and fix them', BACKEND, 'fix them'],
		['Backend', BACKEND, 'hello'],
	])('never takes part of the request with it: "%s"', (utterance, to, modelPrompt) => {
		const sent = send(utterance, to, modelPrompt);
		expect(utterance).toContain(sent);
		expect(sent).toMatch(/middleware|docs|tests fail|Backend/);
	});

	it.each([
		['ask the frontend agent about the checkout flow', 'about the checkout flow'],
		[FARSI_LINES[4].farsi, 'درباره‌ی checkout flow بپرس'],
		[FARSI_LINES[4].latin, 'darbareye checkout flow bepors'],
	])('keeps the whole line when what is left would be a fragment: %s', (utterance, modelPrompt) => {
		expect(send(utterance, FRONTEND, modelPrompt)).toBe(utterance);
	});

	it('always sends a piece of what was said, whatever the model wrote', () => {
		for (const line of Object.values(FARSI_LINES)) {
			for (const utterance of [line.farsi, line.latin]) {
				for (const to of [...ROSTER, null]) {
					expect(utterance).toContain(send(utterance, to, 'Something else entirely.'));
				}
			}
		}
	});

	it('sends the request a question was about, not the answer to the question', () => {
		const answer = { agent: BACKEND, modelPrompt: 'do the auth work', asked: 'do the auth one' };
		expect(requestInOwnWords('the backend one', answer)).toBe('do the auth one');
		expect(
			requestInOwnWords('forget it, lint the repo', { ...answer, modelPrompt: 'lint the repo' })
		).toBe('forget it, lint the repo');
	});

	it('takes "the same for" from the line it leans on', () => {
		expect(
			requestInOwnWords('and the same for the API', {
				agent: API,
				modelPrompt: 'run the tests',
				recentUtterances: ['tell backend to run the tests'],
			})
		).toBe('run the tests');
	});
});

describe('asksForOldTab', () => {
	it.each([
		'pick up that rate limit spike again',
		'continue with rate limiting',
		'back to the limiter',
		'finish the rate limit spike',
		'what about the old rate thing',
		FARSI_LINES[9].farsi,
		FARSI_LINES[9].latin,
	])('hears the user go back: %s', (utterance) => {
		expect(asksForOldTab(utterance, SPIKE)).toBe(true);
	});

	it.each([
		'add a rate limiter to the public endpoints',
		'limit the rate of retries to that server please',
		'roll back the deploy',
		FARSI_LINES[3].farsi,
		FARSI_LINES[3].latin,
	])('takes a shared word for new work: %s', (utterance) => {
		expect(asksForOldTab(utterance, SPIKE)).toBe(false);
	});
});

describe('vagueMatches', () => {
	const names = (utterance: string, inFront?: string) =>
		vagueMatches(utterance, ROSTER, inFront).map(({ tab: match }) => match.name);

	it.each(['do the auth one', FARSI_LINES[14].farsi, FARSI_LINES[14].latin])(
		'finds both tabs, the latest first: %s',
		(utterance) => {
			expect(names(utterance)).toEqual(['Auth Refactor', 'Old Auth Spike']);
		}
	);

	it.each([
		['the gateway one', 'one tab has the name'],
		['back to the auth thing', 'going back means the last of them'],
		[FARSI_LINES[6].farsi, 'the same in Farsi'],
		[FARSI_LINES[6].latin, 'the same in Latin letters'],
		['do the auth one on backend', 'the agent settles it'],
		['fix the second one', 'no tab has the name'],
		['run the auth tests', 'it is not vague'],
	])('has nothing to ask about "%s": %s', (utterance) => {
		expect(names(utterance)).toEqual([]);
	});

	it('takes it for an answer when the tab in front just offered it', () => {
		expect(names('do the auth one', 'Should I do the auth one or the billing one?')).toEqual([]);
	});
});

describe('tellsAnAgent', () => {
	it.each([
		'ask the frontend agent about the checkout flow',
		'go to backend and tell it to stop',
		FARSI_LINES[4].farsi,
		FARSI_LINES[4].latin,
		FARSI_LINES[5].latin,
	])('hears that an agent is to be told something: %s', (utterance) => {
		expect(tellsAnAgent(utterance)).toBe(true);
	});

	it.each([
		'take me to the frontend agent',
		'tell me where the auth tab is',
		'back to the auth thing',
		'به من بگو کدوم تب بازه',
		'behem begoo kodoom tab baze',
		FARSI_LINES[6].latin,
	])('does not take going somewhere for it: %s', (utterance) => {
		expect(tellsAnAgent(utterance)).toBe(false);
	});
});

describe('onlyGoesThere', () => {
	const goes = (utterance: string, to: RosterAgent | null = BACKEND) =>
		onlyGoesThere(utterance, to);

	it.each([
		'back to the auth thing',
		'go back to the old auth spike',
		'Take me to the backend agent, please.',
		'can you open the auth tab?',
		"let's go over to backend",
		'show me the auth tab',
		'show me where the auth tab is',
		'take me back to what we did yesterday',
		'open a new tab on backend',
		'um, switch to auth',
		'auth refactor',
		'the auth one',
		'تب auth رو باز کن',
		'منو ببر به backend',
		'tab auth ro baz kon',
		FARSI_LINES[6].farsi,
		FARSI_LINES[6].latin,
		FARSI_LINES[10].farsi,
		FARSI_LINES[10].latin,
	])('is a bare move: %s', (utterance) => {
		expect(goes(utterance)).toBe(true);
	});

	it('is a bare move when it only names a tab, in any of the three', () => {
		for (const line of ['the gateway one', FARSI_LINES[8].farsi, FARSI_LINES[8].latin]) {
			expect(goes(line, API)).toBe(true);
		}
	});

	it.each([
		'what did we decide about the webhook retries',
		'is the auth work done',
		'how far is the auth refactor',
		'where are we with auth',
		'show me why the auth tests fail',
		'go to backend and run the tests',
		'open the auth tab, then clean it up',
		'go back to auth. What broke?',
		'go ahead with the auth refactor',
		'move the auth button to the left',
		'switch the auth database to postgres',
		'get the auth tests passing',
		'pick up that rate limit spike again',
		'auth is broken',
		'برو تو تب auth و تست‌ها رو اجرا کن',
		'برگرد به auth، چی خراب شد',
		'باز تست‌ها خراب شد',
		...[2, 4, 5, 7, 9, 13].flatMap((n) => [FARSI_LINES[n].farsi, FARSI_LINES[n].latin]),
	])('holds something to send, or may: %s', (utterance) => {
		expect(goes(utterance)).toBe(false);
	});
});

describe('withoutFillers', () => {
	it.each([
		['um run the tests', 'run the tests'],
		['Um, uh, run the tests.', 'run the tests.'],
		['run, um, the tests', 'run, the tests'],
		['run the tests, uh.', 'run the tests.'],
		['run the tests um', 'run the tests'],
		['fix auth, uh, docs, and the db', 'fix auth, docs, and the db'],
		['clean up the, you know, old runs', 'clean up the, old runs'],
		['clean up the old runs, you know?', 'clean up the old runs?'],
		['اممم، تست‌ها رو اجرا کن', 'تست‌ها رو اجرا کن'],
		['تست‌ها رو، می‌دونی، اجرا کن', 'تست‌ها رو، اجرا کن'],
		['test ha ro, khob, ejra kon', 'test ha ro, ejra kon'],
	])('drops it at a pause: "%s"', (said, expected) => {
		expect(withoutFillers(said)).toBe(expected);
	});

	it.each([
		'do you know why the tests fail',
		'let me know, you know the answer',
		'run the um tests',
		'draw the ER diagram',
		'ER, or class diagram',
		'UM, the university site, is down',
		'uh-huh, do that',
		'name the variable "um, thing"',
		'یه چیز جدید بساز',
		'khob nist, dobare ejra kon',
		'ye chiz begoo',
		'um',
	])('leaves it where it means something, or may: "%s"', (said) => {
		expect(withoutFillers(said)).toBe(said);
	});

	it('takes nothing out of the lines of the routing set', () => {
		for (const { farsi, latin } of Object.values(FARSI_LINES)) {
			expect(withoutFillers(farsi)).toBe(farsi);
			expect(withoutFillers(latin)).toBe(latin);
		}
	});

	it('is applied to what the agent gets, after the address', () => {
		expect(
			requestInOwnWords('Um, tell infra to, uh, bump the version', {
				agent: INFRA,
				modelPrompt: '?',
			})
		).toBe('bump the version');
	});
});
