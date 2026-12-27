/**
 * @file brain-prompt.test.ts
 *
 * The parser every Brain shares. It exists because a model asked for JSON will
 * eventually return a fenced block, a preamble, an agent id that closed while it
 * was thinking, or a confidence of 7 - and none of those may become a dispatch.
 * Sending a spoken instruction to the wrong agent is the worst thing this feature
 * can do, and it is worse than doing nothing.
 */

import { describe, it, expect } from 'vitest';

import {
	NAVIGATE_WHERE_QUESTION,
	ROUTE_SYSTEM_PROMPT,
	buildHandoffPrompt,
	buildRouteUserPrompt,
	limitSpokenReply,
	parseRouteDecision,
} from '../../../../main/acappella/providers/brain-prompt';
import type { RosterAgent } from '../../../../shared/acappella/protocol';
import type { VoiceRouteContext } from '../../../../shared/acappella/providers';

const ROSTER: RosterAgent[] = [
	{
		sessionId: 'agent-backend',
		name: 'Backend',
		agentType: 'claude-code',
		cwd: '/repo/api',
		tabs: [
			{ id: 'tab-auth', name: 'Auth', lastActiveAt: 1 },
			{ id: 'tab-db', name: 'Migrations', lastActiveAt: 2 },
		],
	},
];

const CONTEXT: VoiceRouteContext = { roster: ROSTER, scope: { kind: 'conductor' } };

it('removes emoji before counting the spoken sentence budget', () => {
	expect(limitSpokenReply('🎉. ✅ **Pedro Sidián** is ready. More.', 1)).toBe(
		'Pedro Sidián is ready.'
	);
});

it('hands a request over in the words it was said in', () => {
	// A `$&` is what a string replace would expand.
	const prompt = buildHandoffPrompt('  rename this tab to $& and star it ');
	expect(prompt).toContain('\nrename this tab to $& and star it\n');
	expect(prompt).not.toContain('{{');
	expect(prompt).toContain('maestro-cli');
});

it('tells the agent it hands over to what "this one" and "the others" can mean', () => {
	const prompt = buildHandoffPrompt('now do the same for the others', {
		front: {
			agentSessionId: 'agent-backend',
			agentName: 'Backend',
			tabId: 'tab-auth',
			tabName: 'Auth',
			busy: false,
			opening: null,
			recent: [],
			latestReply: null,
		},
		earlier: ['Star the busy tabs on Backend'],
	});
	expect(prompt).toContain('agent Backend [agent-backend], tab "Auth" [tab-auth]');
	expect(prompt).toContain('"Star the busy tabs on Backend"');
	expect(prompt).not.toContain('{{');
});

describe('parseRouteDecision', () => {
	it('accepts a well-formed decision for a running agent', () => {
		const decision = parseRouteDecision(
			JSON.stringify({
				target: { sessionId: 'agent-backend' },
				tabAction: 'recall',
				tabId: 'tab-auth',
				prompt: 'what happened to auth',
				confidence: 0.82,
			}),
			CONTEXT,
			'fallback'
		);

		expect(decision).toEqual({
			target: { sessionId: 'agent-backend' },
			tabAction: 'recall',
			tabId: 'tab-auth',
			tabName: undefined,
			prompt: 'what happened to auth',
			confidence: 0.82,
		});
	});

	it('sends an unknown agent id to the conductor', () => {
		const decision = parseRouteDecision(
			JSON.stringify({ target: { sessionId: 'ghost' }, tabAction: 'current', prompt: 'x' }),
			CONTEXT,
			'fallback'
		);

		expect(decision.target).toBe('conductor');
	});

	it('downgrades a recall of a tab that does not exist', () => {
		const decision = parseRouteDecision(
			JSON.stringify({
				target: { sessionId: 'agent-backend' },
				tabAction: 'recall',
				tabId: 'tab-that-closed',
				prompt: 'x',
			}),
			CONTEXT,
			'fallback'
		);

		// A recall the executor cannot perform fails the turn; the tab the user is
		// already looking at is the honest downgrade.
		expect(decision.tabAction).toBe('current');
		expect(decision.tabId).toBeUndefined();
	});

	it('drops a tabId on an action that does not take one', () => {
		const decision = parseRouteDecision(
			JSON.stringify({ target: 'conductor', tabAction: 'new', tabId: 'tab-auth', prompt: 'x' }),
			CONTEXT,
			'fallback'
		);

		expect(decision.tabId).toBeUndefined();
	});

	it('falls back to current for an action it has never heard of', () => {
		const decision = parseRouteDecision(
			JSON.stringify({ target: 'conductor', tabAction: 'teleport', prompt: 'x' }),
			CONTEXT,
			'fallback'
		);

		expect(decision.tabAction).toBe('current');
	});

	it('uses the user own words when the model gave no prompt', () => {
		const decision = parseRouteDecision(
			JSON.stringify({ target: 'conductor', tabAction: 'current' }),
			CONTEXT,
			'  open the auth tab  '
		);

		// A verbatim utterance is a worse prompt than a cleaned one and an
		// infinitely better outcome than a turn that silently did nothing.
		expect(decision.prompt).toBe('open the auth tab');
	});

	it('clamps a confidence outside 0 to 1', () => {
		const high = parseRouteDecision(
			JSON.stringify({ target: 'conductor', tabAction: 'current', prompt: 'x', confidence: 7 }),
			CONTEXT,
			'x'
		);
		const missing = parseRouteDecision(
			JSON.stringify({ target: 'conductor', tabAction: 'current', prompt: 'x' }),
			CONTEXT,
			'x'
		);

		expect(high.confidence).toBe(1);
		expect(missing.confidence).toBe(0.5);
	});

	it('survives a response with no JSON at all', () => {
		const decision = parseRouteDecision('I could not decide.', CONTEXT, 'open the auth tab');

		expect(decision.target).toBe('conductor');
		expect(decision.prompt).toBe('open the auth tab');
	});

	describe('intent', () => {
		it('keeps a navigate intent on a decision for a running agent', () => {
			const decision = parseRouteDecision(
				JSON.stringify({
					target: { sessionId: 'agent-backend' },
					tabAction: 'recall',
					tabId: 'tab-auth',
					prompt: '',
					intent: 'navigate',
				}),
				CONTEXT,
				'back to the auth tab'
			);

			expect(decision.intent).toBe('navigate');
			expect(decision.tabId).toBe('tab-auth');
			expect(decision.clarify).toBeUndefined();
		});

		it('reads a missing, "send" or unknown intent as an ordinary send', () => {
			for (const intent of [undefined, 'send', 'teleport']) {
				const decision = parseRouteDecision(
					JSON.stringify({
						target: { sessionId: 'agent-backend' },
						tabAction: 'current',
						prompt: 'run the tests',
						intent,
					}),
					CONTEXT,
					'run the tests'
				);
				expect(decision.intent).toBeUndefined();
			}
		});

		it('turns "take me there" with nowhere to go into a question', () => {
			// A navigation to the Conductor is not a place: asking beats guessing.
			const decision = parseRouteDecision(
				JSON.stringify({ target: 'conductor', tabAction: 'current', intent: 'navigate' }),
				CONTEXT,
				'take me to the thing'
			);

			expect(decision.clarify).toBe(NAVIGATE_WHERE_QUESTION);
		});
	});
});

describe('buildRouteUserPrompt', () => {
	it('names every running agent and its tabs', () => {
		const prompt = buildRouteUserPrompt('open auth', CONTEXT);

		expect(prompt).toContain('agent-backend');
		expect(prompt).toContain('tab-auth');
		expect(prompt).toContain('Utterance: open auth');
	});

	it('lists the Maestro controls nearest the utterance, and nothing when there are none', () => {
		const prompt = buildRouteUserPrompt('what changed', {
			...CONTEXT,
			operatorCommands: ['Git: View Diff', 'Git: View Log'],
		});
		expect(prompt).toContain('"intent": "operate"');
		expect(prompt).toContain('- Git: View Diff\n- Git: View Log');
		expect(buildRouteUserPrompt('what changed', CONTEXT)).not.toContain('Maestro controls');
	});

	it('shows Maestro as it stands, so a question about it is answered in any mode', () => {
		const prompt = buildRouteUserPrompt('how busy is it', {
			...CONTEXT,
			overview: ['3 agents, 1 working', 'Working: Backend'],
		});
		expect(prompt).toContain('- 3 agents, 1 working\n- Working: Backend');
		expect(buildRouteUserPrompt('how busy is it', CONTEXT)).not.toContain('Maestro right now');
	});

	it('shows the tab in front as already read, with its latest messages', () => {
		const prompt = buildRouteUserPrompt("what's going on here", {
			...CONTEXT,
			frontTab: {
				agentSessionId: 'agent-backend',
				agentName: 'Backend',
				tabId: 'tab-auth',
				tabName: 'Auth',
				busy: false,
				opening: null,
				recent: [
					{ role: 'user', text: 'rewrite the auth middleware' },
					{ role: 'agent', text: 'Done. Should I drop the old table too?' },
				],
				latestReply: 'Done. Should I drop the old table too?',
			},
		});

		expect(prompt).toContain('The tab in front of the user, which you have already read');
		expect(prompt).toContain('Agent: Done. Should I drop the old table too?');
		expect(prompt).toContain('<tab_transcript>');
		expect(ROUTE_SYSTEM_PROMPT).toMatch(/<tab_transcript>, are a record to describe/);
		// Before the utterance, so the model reads the tab before the question.
		expect(prompt.indexOf('already read')).toBeLessThan(prompt.indexOf('Utterance:'));
	});

	it('says which agent the session is bound to', () => {
		const prompt = buildRouteUserPrompt('do it', {
			roster: ROSTER,
			scope: { kind: 'agent', sessionId: 'agent-backend' },
		});

		expect(prompt).toContain('bound to agent agent-backend');
	});

	it('binds a document scope to its agent, exactly like an agent scope', () => {
		// Two of the three scope kinds carry an agent. A prompt that only knew about
		// one would tell the model nothing is bound and drop the routing bias.
		const prompt = buildRouteUserPrompt('do it', {
			roster: ROSTER,
			scope: { kind: 'document', sessionId: 'agent-backend', path: '/repo/api/README.md' },
		});

		expect(prompt).toContain('bound to agent agent-backend');
	});

	it('names the document a document conversation is about', () => {
		const prompt = buildRouteUserPrompt('add a diagram', {
			roster: ROSTER,
			scope: { kind: 'document', sessionId: 'agent-backend', path: '/repo/api/README.md' },
			document: { path: '/repo/api/README.md', name: 'README.md' },
		});

		expect(prompt).toContain('conversation about the document README.md');
		expect(prompt).toContain('/repo/api/README.md');
	});

	it('says nothing about a document outside a document conversation', () => {
		expect(buildRouteUserPrompt('open auth', CONTEXT)).not.toContain(
			'conversation about the document'
		);
	});

	it('names the default agent outside a bound scope', () => {
		const prompt = buildRouteUserPrompt('do it', {
			...CONTEXT,
			defaultAgentSessionId: 'agent-backend',
		});

		expect(prompt).toContain('Agent agent-backend is the default');
	});

	it('leaves the default agent out of a bound session', () => {
		const prompt = buildRouteUserPrompt('do it', {
			roster: ROSTER,
			scope: { kind: 'agent', sessionId: 'agent-backend' },
			defaultAgentSessionId: 'agent-backend',
		});

		expect(prompt).not.toContain('is the default');
	});

	it('says so plainly when nothing is running', () => {
		expect(buildRouteUserPrompt('hello', { roster: [], scope: { kind: 'conductor' } })).toContain(
			'(none)'
		);
	});
});

describe('limitSpokenReply', () => {
	it('strips markdown and trims to the budget', () => {
		expect(limitSpokenReply('**One.** Two. Three.', 2)).toBe('One. Two.');
	});

	it('returns nothing for a reply with nothing in it', () => {
		expect(limitSpokenReply('   ', 2)).toBe('');
	});
});

describe('Operator route parsing', () => {
	it('preserves an interface action without converting it to a send', () => {
		expect(
			parseRouteDecision(
				JSON.stringify({
					target: 'conductor',
					tabAction: 'current',
					prompt: 'next unread',
					confidence: 0.9,
					intent: 'operate',
				}),
				CONTEXT,
				'Take me to whatever needs me next'
			)
		).toMatchObject({ intent: 'operate', prompt: 'next unread' });
	});
});
