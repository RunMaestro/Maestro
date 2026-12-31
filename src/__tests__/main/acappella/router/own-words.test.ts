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
	requestInOwnWords,
	vagueMatches,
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
		['ask the frontend agent about dark mode', FRONTEND, '?', 'about dark mode'],
		['Backend, run the tests.', BACKEND, '?', 'run the tests.'],
		['Go to the backend agent and run the tests', BACKEND, '?', 'run the tests'],
		['in the auth tab, clean up the imports', BACKEND, '?', 'clean up the imports'],
		['have backend run the tests', BACKEND, 'run the tests', 'run the tests'],
		['fix the login in a new tab', BACKEND, 'fix the login', 'fix the login'],
		['be infra begoo version cluster ro bebare bala', INFRA, '?', 'version cluster ro bebare bala'],
		['به infra بگو نسخه‌ی کلاستر رو ببره بالا', INFRA, '?', 'نسخه‌ی کلاستر رو ببره بالا'],
		// The name is in another script, and the model's words show where it ends.
		[
			'از ایجنت فرانت‌اند درباره‌ی checkout flow بپرس',
			FRONTEND,
			'درباره‌ی checkout flow بپرس',
			'درباره‌ی checkout flow بپرس',
		],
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
