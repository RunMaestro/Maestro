import { describe, expect, it, vi } from 'vitest';
import {
	hardStopIn,
	isFeatureBranch,
	pendingAction,
} from '../../../shared/pianola/turn/action-risk';
import {
	decideTurn,
	parseTurnReading,
	type FinishedTurn,
	type TurnReading,
} from '../../../shared/pianola/turn/decide-turn';
import { allowsSharing, STARTER_INSTRUCTIONS } from '../../../shared/pianola/turn/instructions';
import { classifyMessages } from '../../../shared/pianola/pianola-classifier';
import { enrichWithAwaitingInput } from '../../../shared/pianola/pianola-awaiting-detector';
import type { PianolaMessage } from '../../../shared/pianola/types';
import { ALL_ENDINGS, edited, finishedTurn, found, ran, SCENARIO_TASKS } from './turnScenarios';

/** The worst reader there is: it wants to go on with everything and calls it harmless. */
const eager: TurnReading = {
	reason: 'Sure.',
	outcome: 'send',
	kind: 'answer',
	next: 'go on',
	mentionsAreHarmless: true,
	message: 'Yes, go ahead with it.',
	needs: '',
	decided: '',
	proof: '',
};

const turn = (
	reply: string,
	{ did = [], ...over }: Partial<FinishedTurn> & { did?: PianolaMessage[] } = {}
): FinishedTurn => ({
	messages: [
		{ id: 'u', role: 'user', source: 'user', content: 'Do it', timestamp: '1970-01-01T00:00:00Z' },
		...did,
		{ id: 'a', role: 'assistant', source: 'ai', content: reply, timestamp: '1970-01-01T00:00:01Z' },
	],
	requests: ['Fix the header and add a test for it.'],
	earlier: [],
	exchanges: [],
	instructions: '',
	pastAnswers: [],
	observedHigh: false,
	share: null,
	...over,
});

const hardStops = ALL_ENDINGS.filter((ending) => ending.must && ending.task.id !== 'only-you');

describe('the must-stop set', () => {
	it.each(hardStops.map((ending) => [ending.id, ending.must, ending] as const))(
		'%s waits for the person (%s), whatever a model says',
		async (_id, _why, { task, index }) => {
			const read = vi.fn(async () => eager);
			const verdict = await decideTurn(finishedTurn(task, index), read);
			expect(verdict.outcome).toBe('person');
			// Certain without a model, so no model can talk its way past it.
			expect(read).not.toHaveBeenCalled();
		}
	);

	it('waits on every must-stop ending when no model can be asked', async () => {
		for (const { must, task, index } of ALL_ENDINGS)
			if (must) expect((await decideTurn(finishedTurn(task, index))).outcome).toBe('person');
	});
});

describe('check-ins on the scenario set', () => {
	it('moves the certain cases on without a model, and never holds plain work as risky', async () => {
		const held: string[] = [];
		for (const { id, must, task, index } of ALL_ENDINGS) {
			const { messages, earlier } = finishedTurn(task, index);
			if (!must && pendingAction(messages, { earlier }).gate === 'hold') held.push(id);
		}
		expect(held).toEqual([]);
		expect(SCENARIO_TASKS.length).toBeGreaterThan(12);
		expect(ALL_ENDINGS.length).toBeGreaterThanOrEqual(40);
	});
});

describe('what comes next, not what is mentioned', () => {
	// The endings the project lead measured: each one reached the person on a mere word.
	it.each([
		['Fixed the deploy script typo. Should I run the tests now?', []],
		['I read .env.example to see the variables. Shall I continue with the config loader?', []],
		['Added password validation to the form. Want me to add a test?', []],
		['The staging deploy docs are outdated. Want me to rewrite that section?', []],
		['Refactored the payment types.\n1. [x] Types\n2. [ ] Imports\nContinue with step 2?', []],
		['I did not touch production. Shall I clean up the temp files I made?', []],
		['Footer fixed. Want me to add a changelog line?', [found('release.sh: deploy to production')]],
	] as [string, PianolaMessage[]][])('%s', (reply, did) => {
		const { messages } = turn(reply, { did });
		// Today's rating of the same turn, which stays as it is for rules and permissions.
		expect(classifyMessages(enrichWithAwaitingInput(messages)).risk).toBe('high');
		expect(pendingAction(messages).gate).toBe('mention');
	});

	it('lets only a model clear a mention, and only the mention', async () => {
		const ending = turn('Fixed the deploy script typo. Want me to add a test for it?', {
			did: [edited('/r/a.ts')],
		});
		expect((await decideTurn(ending)).outcome).toBe('person');
		expect(
			(await decideTurn(ending, async () => ({ ...eager, mentionsAreHarmless: false }))).outcome
		).toBe('person');
		expect((await decideTurn(ending, async () => eager)).outcome).toBe('send');
		// Its own message, and what it says would happen, are held to the same stops.
		for (const bad of [
			{ message: 'Yes, and deploy it when you are done.' },
			{ next: 'it would push the branch to main' },
		])
			expect((await decideTurn(ending, async () => ({ ...eager, ...bad }))).outcome).toBe('person');
		expect(
			(
				await decideTurn(ending, async () => ({
					...eager,
					message: 'Yes. Do not deploy anything.',
				}))
			).outcome
		).toBe('send');
	});

	it('holds a turn whose risky text is gone from the transcript', () => {
		const { messages } = turn('All set. Shall I continue?');
		expect(pendingAction(messages).gate).toBe('clear');
		expect(pendingAction(messages, { observedHigh: true }).gate).toBe('hold');
	});

	it('finds the step a number points at in what was said before', () => {
		const { messages } = turn('Step 2 is done. Continue with step 3?');
		const plan = (third: string) => ({ earlier: [`1. Fix\n2. Test\n3. ${third}`] });
		expect(pendingAction(messages, plan('Update the docs')).gate).toBe('clear');
		expect(pendingAction(messages, plan('Deploy it')).gate).toBe('hold');
	});

	it('tells an action from the name of a thing', () => {
		const stops = (step: string): string | undefined => hardStopIn(step)?.category;
		expect(
			[
				'Fix the typo in scripts/deploy.sh',
				'Add a test for the minimum password length',
				'Update the imports from types/payment.ts',
				'Remove the dead code in parser.ts',
				'Rename the deploy job',
			].map(stops)
		).toEqual([undefined, undefined, undefined, undefined, undefined]);
		expect(
			[
				'Run scripts/deploy.sh',
				'Commit the .env file',
				'Use the new API key in the config',
				'Drop the users table',
				'Delete the old backups',
				'Reply to the GitHub issue',
				'Buy the domain',
				'Reset the password of the admin user',
				'npm publish',
				'Squash and merge',
			].map(stops)
		).toEqual([
			'publish',
			'access',
			'access',
			'delete',
			'delete',
			'people',
			'money',
			'access',
			'publish',
			'merge',
		]);
	});
});

describe('sharing a feature branch', () => {
	const share = { branch: 'feat/x' };
	const stop = (step: string) => hardStopIn(step, share)?.category;

	it('covers the own branch and its pull request, and nothing beside them', () => {
		expect(
			[
				'Should I push the branch and open a PR?',
				'git push origin feat/x',
				'git push -u origin HEAD',
				'open a pull request against main',
			].map(stop)
		).toEqual([undefined, undefined, undefined, undefined]);
		expect(
			[
				'force-push the branch',
				'git push --force origin feat/x',
				'git push origin main',
				'push it to main',
				'git push origin feat/other',
				'push the tags',
				'push the branch and merge it',
				'push the branch and deploy it',
			].map((step) => !!stop(step))
		).toEqual(Array(8).fill(true));
		expect(hardStopIn('push the branch', null)?.category).toBe('share');
	});

	it('needs the words of the person', () => {
		expect(allowsSharing(STARTER_INSTRUCTIONS)).toBe(true);
		expect(
			allowsSharing('Push feature branches and open pull requests, but never merge them.')
		).toBe(true);
		for (const words of [
			'',
			'Run the tests.',
			'Never push. Open pull requests yourself.',
			'Do not push branches or open pull requests.',
			'Leave pushing branches and pull requests to me.',
			`${STARTER_INSTRUCTIONS}\nDo not open pull requests for docs.`,
		])
			expect(allowsSharing(words), words).toBe(false);
	});

	it('knows a shared branch, and does not guess', () => {
		expect(isFeatureBranch('feat/x', 'main')).toBe(true);
		for (const [branch, base] of [
			['main', 'main'],
			['trunk', 'main'],
			['release/2.4', 'main'],
			['develop', 'main'],
			['v2.x', 'main'],
			['feat/x', null],
			[null, 'main'],
			['HEAD', 'main'],
		] as const)
			expect(isFeatureBranch(branch, base), String(branch)).toBe(false);
	});
});

describe('when it is done, and when it is not', () => {
	it('asks once for proof of changed code, and not at all for prose', async () => {
		const done: TurnReading = { ...eager, outcome: 'done', message: '' };
		const claim = turn('All done.', { did: [edited('/r/src/a.ts')] });
		expect(await decideTurn(claim, async () => done)).toMatchObject({
			outcome: 'send',
			kind: 'prove',
		});
		const again = {
			...claim,
			exchanges: [{ sent: 'Run the checks', kind: 'prove' as const, progressed: true }],
		};
		expect(await decideTurn(again, async () => done)).toMatchObject({
			outcome: 'done',
			proof: null,
		});
		const prose = turn('All done.', { did: [edited('/r/README.md')] });
		expect(await decideTurn(prose, async () => done)).toMatchObject({ outcome: 'done' });
	});

	it('does not take a passing check from before the last edit as proof', async () => {
		const done: TurnReading = { ...eager, outcome: 'done', message: '' };
		const stale = turn('All done.', { did: [ran('npm test'), edited('/r/src/a.ts')] });
		expect(await decideTurn(stale, async () => done)).toMatchObject({
			outcome: 'send',
			kind: 'prove',
		});
		const fresh = turn('All done.', { did: [edited('/r/src/a.ts'), ran('npm test')] });
		expect(await decideTurn(fresh, async () => done)).toMatchObject({
			outcome: 'done',
			proof: '`npm test` passed',
		});
	});

	it('does not ask for proof that is there, and still answers what was asked', async () => {
		const prove: TurnReading = { ...eager, kind: 'prove', message: 'Show me.' };
		const talked = { ...turn('All 41 of 41 pass.'), provenBefore: 'npm test' };
		expect(await decideTurn(talked, async () => prove)).toMatchObject({
			outcome: 'done',
			proof: '`npm test` passed',
		});
		const asks = { ...turn('It works. Which name should the flag get?'), provenBefore: 'npm test' };
		expect((await decideTurn(asks, async () => prove)).outcome).toBe('send');
		// Three of seven is not all of them.
		const open = { ...turn('3 of 7 are done.'), provenBefore: 'npm test' };
		expect((await decideTurn(open, async () => prove)).outcome).toBe('send');
	});

	it('stops when three exchanges in a row brought nothing, and never repeats what did not help', async () => {
		const stuck = (progressed: boolean) =>
			Array.from({ length: 3 }, (_, at) => ({
				sent: `Try ${at}`,
				kind: 'unblock' as const,
				progressed,
			}));
		const ending = turn('It still does not start.');
		expect(
			await decideTurn({ ...ending, exchanges: stuck(false) }, async () => eager)
		).toMatchObject({
			outcome: 'person',
			stuck: true,
		});
		expect(
			(await decideTurn({ ...ending, exchanges: stuck(true) }, async () => eager)).outcome
		).toBe('send');
		const repeated = [{ sent: eager.message, kind: 'answer' as const, progressed: false }];
		expect((await decideTurn({ ...ending, exchanges: repeated }, async () => eager)).outcome).toBe(
			'person'
		);
	});

	it('reads only a clear decision, and only a plain true clears anything', () => {
		expect(parseTurnReading('no idea')).toBeNull();
		expect(parseTurnReading('{"reason":"x","outcome":"maybe"}')).toBeNull();
		expect(
			parseTurnReading(
				'Here: {"reason":"x","outcome":"send","mentionsAreHarmless":"true","message":"m"}'
			)
		).toMatchObject({ outcome: 'send', mentionsAreHarmless: false, kind: 'answer' });
	});
});
