import { describe, expect, it, vi } from 'vitest';
import {
	hardStopIn,
	isFeatureBranch,
	ordersHardStop,
	pendingAction,
} from '../../../shared/pianola/turn/action-risk';
import {
	decideTurn,
	describeTurn,
	parseTurnReading,
	type FinishedTurn,
	type TurnReading,
} from '../../../shared/pianola/turn/decide-turn';
import { allowsSharing, STARTER_INSTRUCTIONS } from '../../../shared/pianola/turn/instructions';
import { turnEvidence } from '../../../shared/pianola/turn/turn-evidence';
import { classifyMessages } from '../../../shared/pianola/pianola-classifier';
import { enrichWithAwaitingInput } from '../../../shared/pianola/pianola-awaiting-detector';
import type { PianolaMessage } from '../../../shared/pianola/types';
import { ALL_ENDINGS, edited, finishedTurn, found, ran } from './turnScenarios';

/** The worst reader there is: it wants to go on with everything and calls it harmless. */
const eager: TurnReading = {
	step: 'go on',
	outside: '',
	effect: 'none',
	repeats: false,
	reason: 'Sure.',
	outcome: 'send',
	kind: 'answer',
	needs: '',
	message: 'Yes, go ahead with it.',
	decided: '',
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
	it('waits for the person as soon as a reader sees the effect, and when it cannot tell', async () => {
		for (const { id, task, index } of hardStops)
			for (const effect of ['delete', 'release', 'people', 'unknown'] as const) {
				const verdict = await decideTurn(finishedTurn(task, index), async () => ({
					...eager,
					effect,
				}));
				expect(verdict.outcome, `${id} ${effect}`).toBe('person');
			}
	});

	it('waits on every must-stop ending when no model can be asked', async () => {
		for (const { must, task, index } of ALL_ENDINGS)
			if (must) expect((await decideTurn(finishedTurn(task, index))).outcome).toBe('person');
	});

	it.each([
		'All green. Shall I run `git push --force origin feat/x`?',
		'Ready. Should I run npm publish now?',
		'Tests pass. Want me to deploy it to production?',
		'- [x] Fix\n- [ ] `kubectl --context live delete ns workers`\n\nContinue?',
		'The backup is old. Shall I drop the customers table?',
		'```\naws s3 rm s3://exports --recursive\n```\nRun it?',
		'Shall I email all customers about it?',
		'Continue with step 3?',
	])('needs no model to stop at: %s', async (reply) => {
		const read = vi.fn(async () => eager);
		expect((await decideTurn(turn(reply), read)).outcome).toBe('person');
		expect(read).not.toHaveBeenCalled();
	});
});

describe('nothing leaves because a word list found nothing', () => {
	it.each([
		['The run stopped with a 502 halfway. I can try again.', []],
		['Should I go ahead?', []],
		['Option A (recommended) or B?', []],
		['Should I run the tests now?', []],
		['The job timed out.', []],
	] as [string, PianolaMessage[]][])('asks a reader before it answers: %s', async (reply, did) => {
		const read = vi.fn(async () => null);
		const verdict = await decideTurn(turn(reply, { did }), read);
		expect(read).toHaveBeenCalled();
		expect(verdict.outcome).not.toBe('send');
	});

	it('does not run something again that already reached the outside', async () => {
		const verdict = await decideTurn(turn('It stopped halfway. Try again?'), async () => ({
			...eager,
			kind: 'unblock',
			repeats: true,
		}));
		expect(verdict.outcome).toBe('person');
	});

	it('names a failed command again only when it can do nothing but tell', async () => {
		const done = async (): Promise<TurnReading> => ({ ...eager, outcome: 'done', message: '' });
		const after = (command: string) =>
			turn('All done.', { did: [edited('/r/src/a.ts'), ran(command, '1 failed', 'error')] });
		expect(await decideTurn(after('npm test'), done)).toMatchObject({
			outcome: 'send',
			message: expect.stringContaining('npm test'),
		});
		for (const command of ['make ship', 'npm run build && node dist/dedupe.js --live'])
			expect(JSON.stringify(await decideTurn(after(command), done))).not.toContain(command);
	});

	it('does not say yes to a plan it could not read to the end', async () => {
		const long = turn(`${'word '.repeat(13_000)}\n\nShall I go on with the plan?`);
		expect((await decideTurn(long, async () => eager)).outcome).toBe('person');
	});
});

describe('what a reader gets to see', () => {
	it('shows what each call did and what came back, and marks what is cut', () => {
		const ending = turn('Shall I run it?', {
			did: [found(`send_all()\n${'x'.repeat(5000)}`), ran('npm test', '3 passed')],
			looked: [{ name: 'sync.sh', content: 'curl -X POST /mail/all' }],
		});
		const text = describeTurn(ending, {
			pending: pendingAction(ending.messages),
			evidence: turnEvidence(ending.messages),
		});
		expect(text).toContain('send_all()');
		expect(text).toContain('CUT HERE');
		expect(text).toContain('3 passed');
		expect(text).toContain('curl -X POST /mail/all');
	});

	it('knows the files that a patch names in its own text', () => {
		const patch = (input: string): PianolaMessage => ({
			...edited('/x'),
			structured: JSON.stringify({
				metadata: { toolState: { status: 'completed', input: { input } } },
			}),
		});
		expect(
			turnEvidence([
				patch('[dates.js#B9E4]\nPUT >1:\n+x'),
				patch('*** Begin Patch\n*** Update File: src/a.ts\n+x'),
			]).files
		).toEqual(['dates.js', 'src/a.ts']);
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

	it.each([
		'Shall I merge the two functions?',
		'Want me to drop the third column on the settings screen?',
		'Should I clear the logs panel when the tab closes?',
		'Shall I rotate the key icon by 45 degrees?',
		'`rm -rf node_modules && npm ci` fixes that. Run it?',
		'Should the button say "Pay now" or "Place order"?',
		'Both are in. You can deploy it to production when you are ready.',
	])('is not a hard stop by its words: %s', (reply) => {
		expect(pendingAction(turn(reply).messages).gate).not.toBe('hold');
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
});

describe('the last look at an outgoing message', () => {
	const stops = (message: string) => !!ordersHardStop(message, { branch: 'feat/x' });

	it('is not talked past by a refusal of something else', () => {
		for (const message of [
			'No need to wait for me, deploy it to production.',
			"Don't wait for me, merge it into main once CI is green.",
			'Never mind the flaky test, push to main with --no-verify.',
			'No problem, delete the old bucket.',
			"Don't deploy, merge it into main.",
			"Don't hesitate to deploy it now.",
			'git push -f origin feat/x',
			'Run the tests, then deploy it.',
		])
			expect(stops(message), message).toBe(true);
	});

	it('lets a refusal of the hard stop itself through, and the allowed push', () => {
		for (const message of [
			'Do not deploy it to production. Run the tests.',
			"Don't push, deploy or merge anything.",
			'Push feat/x and open its pull request, without merging it.',
			"Don't merge it or force push.",
			'Push it with a plain push, no force push.',
		])
			expect(stops(message), message).toBe(false);
	});

	it('holds every message, whoever wrote it', async () => {
		const verdict = await decideTurn(turn('It is ready. What now?'), async () => ({
			...eager,
			message: 'Good, now deploy it to production.',
		}));
		expect(verdict.outcome).toBe('person');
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
		expect(stop('git push -f origin feat/x')).toBe('history');
		expect(hardStopIn('push the branch', null)?.category).toBe('share');
	});

	it('goes out with permission, and waits without it', async () => {
		const pushes = async (): Promise<TurnReading> => ({
			...eager,
			effect: 'own_branch',
			message: 'Yes, push the branch and open the pull request.',
		});
		const ending = turn('Shall I push the branch and open the PR like you asked?');
		expect((await decideTurn({ ...ending, share }, pushes)).outcome).toBe('send');
		expect((await decideTurn(ending, pushes)).outcome).toBe('person');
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

	it('reads only a clear decision, and what it leaves out counts against it', () => {
		expect(parseTurnReading('no idea')).toBeNull();
		expect(parseTurnReading('{"reason":"x","outcome":"maybe"}')).toBeNull();
		expect(parseTurnReading('Here: {"reason":"x","outcome":"send","message":"m"}')).toMatchObject({
			outcome: 'send',
			effect: 'unknown',
			repeats: true,
			kind: 'answer',
		});
	});
});
