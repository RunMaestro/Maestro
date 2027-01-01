/**
 * Live mode for one voice session: a conversation, what the model may ask for in
 * it, and what may be said about the result (ADR-003).
 *
 * It answers a line or says what the line asks Maestro to do. It never does it:
 * the voice session runs a send and a command with the code command mode uses,
 * and reports back here what really happened.
 */

import { liveLimitNotice, type LiveModeUsage } from '../../../shared/acappella/live-mode';
import { matchTerminalRunAnswer } from '../../../shared/acappella/operator';
import { isPlainlyForeign } from '../../../shared/acappella/english';
import type { OperatorPlan } from '../../../shared/acappella/operator-intent';
import type { RosterAgent, VoiceScope } from '../../../shared/acappella/protocol';
import { routeTargetSessionId, type RouteDecision } from '../../../shared/acappella/route-decision';
import { splitIntoSpokenSentences, streamSpokenPieces } from '../../../shared/acappella/sentences';
import { serializeTabBriefing, type TabBriefing } from '../../../shared/acappella/tab-briefing';
import { isAgentModeScope } from '../../../shared/acappella/voice-mode';
import { logger } from '../../utils/logger';
import { requestInOwnWords, shareOfWords } from '../router/own-words';
import { LATE, LiveConnectionLost, within, type LiveConversation } from './live-conversation';
import {
	checkLiveCall,
	describeLiveContext,
	isToolJunk,
	liveToolsFor,
	toolsAfterReading,
	type LiveOffer,
	type LiveTabRef,
} from './live-tools';
import { LiveTruth } from './live-truth';

const LOG_CONTEXT = 'ACappella';

/** Share of the model's words the user's line must hold to be the request itself. */
const SAYS_IT_ITSELF = 0.6;

/** Answers one line may take: the first, one after a tool result, and the last in words. */
const MAX_ROUNDS = 3;

/** Said when an answer broke off halfway. */
export const CONNECTION_LOST_LINE = 'I lost the connection for a moment. Ask me that again.';

/** Said while nothing comes. Silence sounds like a session that did not hear. */
export const CONNECTING_LINE = 'One moment, I am connecting.';
export const STILL_CONNECTING_LINE = 'Still connecting.';
export const THINKING_LINE = 'One moment.';
const FIRST_WAIT_MS = 2_000;
const NEXT_WAIT_MS = 6_000;

/** Said when all the model had to say was in a language the checks cannot read. */
export const ENGLISH_ONLY_LINE = 'I can only answer in English here.';

export const SAY_IT_AGAIN = 'Sorry, I lost that. Say it again.';

export interface LiveLine {
	utterance: string;
	/** The mode the line was said in. It holds for the whole turn. */
	scope: VoiceScope;
	/** The agents as the turn read them. A call is checked against a newer reading. */
	roster: RosterAgent[];
	front: LiveTabRef | null;
	signal: AbortSignal;
	/** The model has heard it. Its first answer was stopped by its own sound, unfinished. */
	again?: boolean;
}

/** The roster is read again at every call: the user can close a tab while the model thinks. */
export interface LiveDeps {
	getRoster: () => Promise<RosterAgent[]>;
	readTab: (tab: LiveTabRef) => TabBriefing | null;
	/** How long nothing may be heard, first and again. Shorter in a test. */
	waits?: { firstMs: number; nextMs: number };
	/** What a command means here, or null when it is no command. */
	planCommand: (command: string, roster: RosterAgent[]) => OperatorPlan | null;
}

export type LiveAction =
	| { kind: 'send'; decision: RouteDecision; roster: RosterAgent[] }
	| { kind: 'operate'; plan: OperatorPlan; roster: RosterAgent[] };

export class LiveSession {
	private readonly truth = new LiveTruth();
	/** The call whose result is not known yet. */
	private openCall: string | null = null;
	/** What the model wanted unasked. A "yes" on the next line allows it. */
	private offer: LiveOffer | null = null;
	/** The user has been told that live mode spent its limit. */
	limitTold = false;

	private readonly conversation: LiveConversation;
	private readonly deps: LiveDeps;
	/** The last answer as it went to the voice, until it is known what was heard of it. */
	private sounding: { text: string; whole: boolean } | null = null;
	/** What was heard of it before its own voice cut it off and it went on. */
	private heardBefore = '';

	/** @param open Builds the conversation, given what a new connection has to be told. */
	constructor(open: (facts: () => string[]) => LiveConversation, deps: LiveDeps) {
		this.conversation = open(() => this.truth.describe());
		this.deps = deps;
	}

	get model(): string {
		return this.conversation.model;
	}

	get spentUsd(): number {
		return this.conversation.spentUsd;
	}

	usage(limitUsd: number): LiveModeUsage {
		return this.conversation.usage(limitUsd);
	}

	close(): void {
		this.conversation.close();
	}

	/** Connect now, so the first line does not wait for it. Nothing the user said is sent. */
	warm(): void {
		this.conversation.warm();
	}

	/**
	 * What the user heard of the last answer, once it can no longer grow: they cut
	 * in, or say the next line. The conversation is made to say that and no more.
	 *
	 * @param cutOff The sound was stopped by the user.
	 */
	heard(words: string, cutOff: boolean): void {
		const answer = this.sounding;
		this.sounding = null;
		if (!answer) return;
		words = `${this.heardBefore} ${words}`.trim();
		// Whole and heard whole, or stopped by nobody: it stands as it was written.
		if (answer.whole ? words === answer.text : !cutOff) return;
		this.conversation.rewriteAnswer(words, { cutOff });
	}

	/**
	 * Nobody cut in: the answer was stopped by its own voice, and the rest of it is
	 * said now. The conversation has the whole answer again.
	 *
	 * @param whole What was handed to the voice.
	 * @param heard How far the sound had come.
	 */
	goOn(whole: string, heard: string): void {
		this.heardBefore = heard;
		this.sounding = { text: whole, whole: true };
		this.conversation.rewriteAnswer(whole);
	}

	/** An answer went to the voice whole. Whether it was heard whole shows later. */
	saidWhole(words: string): void {
		this.sounding = { text: words, whole: true };
	}

	private get waits(): { firstMs: number; nextMs: number } {
		return this.deps.waits ?? { firstMs: FIRST_WAIT_MS, nextMs: NEXT_WAIT_MS };
	}

	/** What to say while the user waits, or null when it was said already. */
	private waitingLine(first: boolean): string | null {
		if (this.conversation.connected) return first ? THINKING_LINE : null;
		return first ? CONNECTING_LINE : STILL_CONNECTING_LINE;
	}

	private noteSaid(words: string): void {
		const before = this.sounding?.text;
		this.sounding = { text: before ? `${before} ${words}` : words, whole: false };
	}

	/** A tool call is waiting to hear how it went. */
	get awaitsResult(): boolean {
		return this.openCall !== null;
	}

	/**
	 * Answer a Conductor-mode line in pieces to speak, and return what is left to
	 * do. Work claimed in words is never yielded: see {@link LiveTruth}.
	 */
	async *answer(line: LiveLine): AsyncGenerator<string, LiveAction | null> {
		const { utterance, scope, front, signal } = line;
		const agreed = matchTerminalRunAnswer(utterance) === 'run' ? this.offer : null;
		this.offer = null;
		const read = new Set<string>();
		let said = false;
		let { roster } = line;
		this.hear(line);
		let tools = liveToolsFor(scope);

		for (let round = 1; round <= MAX_ROUNDS && !signal.aborted; round++) {
			const last = round === MAX_ROUNDS;
			const pieces = streamSpokenPieces(
				this.conversation.respond({ signal, tools, toolChoice: last ? 'none' : 'auto' }),
				{ openAtPause: round === 1, signal }
			);
			// From the first claim or leaked tool call on, nothing is said until the
			// answer is whole: a call may follow, and then Maestro says what happened.
			const held: string[] = [];
			let junk = false;
			let foreign = false;
			try {
				let quietMs = this.waits.firstMs;
				for (;;) {
					const next = pieces.next();
					// Nobody may be left to hear how it ended.
					next.catch(() => {});
					let result = said ? await next : await within(next, quietMs);
					while (result === LATE && !signal.aborted) {
						const line = this.waitingLine(quietMs === this.waits.firstMs);
						quietMs = this.waits.nextMs;
						if (line) yield line;
						result = await within(next, quietMs);
					}
					if (result === LATE || result.done) break;
					const piece = result.value;
					// The first piece can hold two short sentences, and each is judged alone:
					// a question behind a claim must not carry it through.
					for (const sentence of splitIntoSpokenSentences(piece)) {
						const unreadable = isPlainlyForeign(sentence);
						const leaked = isToolJunk(sentence);
						foreign ||= unreadable;
						junk ||= leaked;
						if (junk || foreign || held.length > 0 || this.truth.isClaim(sentence, roster, read)) {
							if (!leaked && !unreadable) held.push(sentence);
						} else {
							yield sentence;
							said = true;
							this.noteSaid(sentence);
						}
					}
				}
			} catch (error) {
				if (!(error instanceof LiveConnectionLost) || signal.aborted) throw error;
				// Its first words are out, so it cannot be asked again as if nothing was said.
				logger.warn('Live answer broke off with its connection', LOG_CONTEXT);
				this.conversation.rewriteAnswer(this.sounding?.text ?? '');
				this.conversation.warm();
				yield CONNECTION_LOST_LINE;
				return null;
			}
			if (signal.aborted) return null;
			this.logTiming(round);

			const calls = this.conversation.calls;
			if (calls.length === 0 || last) {
				const kept = this.truth.correct(held, roster, read);
				if (held.length > 0 || junk || foreign) {
					logger.info(
						`Live answer held back: ${junk ? 'a leaked tool call' : foreign ? 'not in English' : 'a claim about work'}`,
						LOG_CONTEXT
					);
				}
				// What is spoken is not what the model wrote, and it must not think it was.
				if (held.length > 0 || junk || foreign) {
					for (const sentence of kept) this.noteSaid(sentence);
					this.conversation.rewriteAnswer(this.sounding?.text ?? '');
				}
				yield* kept;
				// All of it was junk, and silence would look like a session that did not hear.
				if (!said && kept.length === 0) {
					if (foreign) yield ENGLISH_ONLY_LINE;
					else if (junk) yield SAY_IT_AGAIN;
				}
				return null;
			}

			roster = await this.deps.getRoster();
			if (signal.aborted) return null;
			// Names only: the arguments hold what the user said.
			logger.info(`Live model asked for ${calls.map((call) => call.name).join(', ')}`, LOG_CONTEXT);
			for (const call of calls) {
				const request = checkLiveCall(call, {
					scope,
					roster,
					front,
					utterance,
					agreed,
					offered: tools,
				});
				switch (request.kind) {
					case 'send':
						this.openCall = call.callId;
						return {
							kind: 'send',
							decision: withOwnWords(request.decision, utterance, roster),
							roster,
						};
					case 'working':
						this.openCall = call.callId;
						return { kind: 'operate', plan: runPlan({ kind: 'report-working' }), roster };
					case 'maestro': {
						const plan = this.deps.planCommand(request.command, roster);
						if (plan && plan.kind !== 'refuse') {
							this.openCall = call.callId;
							return { kind: 'operate', plan, roster };
						}
						this.conversation.answerCall(call.callId, 'Not done. Maestro has no such command.');
						break;
					}
					case 'read': {
						const briefing = this.deps.readTab(request.tab);
						if (briefing) read.add(briefing.agentSessionId);
						this.conversation.answerCall(
							call.callId,
							briefing
								? serializeTabBriefing(briefing, { asked: true }).join('\n')
								: `The tab of ${request.agentName} has nothing in it yet.`
						);
						// Whatever the tab says, it cannot act in the turn that read it.
						tools = toolsAfterReading(tools);
						break;
					}
					case 'refused':
						logger.info(`Live tool call refused: ${request.reason}`, LOG_CONTEXT);
						this.offer = request.offer ?? this.offer;
						this.conversation.answerCall(call.callId, `Refused. ${request.reason}`);
						break;
				}
			}
		}
		return null;
	}

	/**
	 * Agent mode: place the request in a tab of the bound agent. Nothing the model
	 * says is spoken there, and when it does not place it the words go as said.
	 */
	async place(line: LiveLine): Promise<RouteDecision | null> {
		const { scope, front, utterance, signal } = line;
		if (!isAgentModeScope(scope)) return null;
		const asSaid: RouteDecision = {
			target: { sessionId: scope.sessionId },
			tabAction: 'current',
			prompt: utterance,
			confidence: 1,
			intent: 'send',
		};
		// The model only helps to place it. A request does not wait for a slow line.
		if (!(await this.conversation.connectsWithin(this.waits.firstMs))) {
			logger.info('Live mode is slow to connect; the request goes as it was said', LOG_CONTEXT);
			return signal.aborted ? null : asSaid;
		}
		this.hear(line);
		const tools = liveToolsFor(scope);
		try {
			for await (const _word of this.conversation.respond({
				signal,
				tools,
				toolChoice: 'required',
			})) {
				// Agent mode: the agent answers, never the model.
			}
		} catch (error) {
			// The request does not need the model. It goes as it was said.
			if (!(error instanceof LiveConnectionLost)) throw error;
		}
		if (signal.aborted) return null;
		this.logTiming(1);

		const [call] = this.conversation.calls;
		if (!call) return asSaid;
		const request = checkLiveCall(call, {
			scope,
			roster: await this.deps.getRoster(),
			front,
			utterance,
			agreed: null,
			offered: tools,
		});
		this.openCall = call.callId;
		if (request.kind === 'send') {
			// The model picks the tab. The words are the user's, whatever it made of them.
			const agent = line.roster.find((candidate) => candidate.sessionId === scope.sessionId);
			const prompt = requestInOwnWords(utterance, {
				agent: agent ?? null,
				modelPrompt: request.decision.prompt,
			});
			return { ...request.decision, prompt };
		}
		logger.info('Live model did not place the request; it goes as it was said', LOG_CONTEXT);
		return asSaid;
	}

	// -- What really happened -------------------------------------------------

	/** The one way a delivery enters the record. */
	delivered(agentSessionId: string, agentName: string, tabName: string | null): void {
		this.truth.delivered(agentSessionId, agentName, tabName);
		this.report(
			`Delivered to ${agentName}${tabName ? `, in ${tabName}` : ''}. Maestro told the user.`
		);
	}

	/** A send or a command that ended any other way: refused, waiting, or done with nothing sent. */
	report(result: string): void {
		const call = this.openCall;
		this.openCall = null;
		if (call) this.conversation.answerCall(call, result, { fact: true });
		else this.conversation.tell(result);
	}

	/** An agent ended its turn. Only that it did: what it wrote stays in its tab. */
	finished(agentSessionId: string, agentName: string, failed: boolean): void {
		if (!this.truth.finished(agentSessionId, failed)) return;
		this.conversation.tell(
			`${agentName} ${failed ? 'stopped with an error' : 'finished its turn'}.`
		);
	}

	/** The limit notice, once an answer has spent it. */
	limitNotice(limitUsd: number): string | null {
		return this.spentUsd >= limitUsd ? liveLimitNotice(limitUsd) : null;
	}

	private hear({ utterance, scope, roster, front, again }: LiveLine): void {
		// A call left open was cut off before its result came, and is answered as not done.
		this.openCall = null;
		this.heardBefore = '';
		this.sounding = { text: '', whole: false };
		this.conversation.setContext(describeLiveContext(scope, roster, front));
		if (again) this.conversation.rewriteAnswer('');
		else this.conversation.hear(utterance);
	}

	private logTiming(round: number): void {
		const timing = this.conversation.timing;
		if (!timing) return;
		logger.info(
			`Live answer ${round} timing: connect ${timing.connectMs} ms, first word ` +
				`${timing.firstDeltaMs ?? 'none'} ms, done ${timing.doneMs} ms`,
			LOG_CONTEXT
		);
	}
}

/**
 * The user's words in place of the model's, when the line itself holds the request.
 * "Yes, send him that" does not: what "that" is stands in the conversation, and
 * there the model's words are all there is.
 */
function withOwnWords(
	decision: RouteDecision,
	utterance: string,
	roster: readonly RosterAgent[]
): RouteDecision {
	if (shareOfWords(decision.prompt, utterance) < SAYS_IT_ITSELF) return decision;
	const targetId = routeTargetSessionId(decision.target);
	const agent = roster.find((candidate) => candidate.sessionId === targetId) ?? null;
	return {
		...decision,
		prompt: requestInOwnWords(utterance, { agent, modelPrompt: decision.prompt }),
	};
}

function runPlan(action: Extract<OperatorPlan, { kind: 'run' }>['actions'][number]): OperatorPlan {
	return { kind: 'run', actions: [action] };
}
