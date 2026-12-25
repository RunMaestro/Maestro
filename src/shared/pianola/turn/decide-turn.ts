/**
 * "Decide this finished turn": the one seam between Pianola and whatever reads for it.
 *
 * A turn ended. Either there is a message to send, the work is done, or it is the
 * person's. The certain cases are decided here without a model. The rest goes to
 * a reader (`TurnReader`), and what comes back is checked again: a reader can hold
 * a turn and can call a mention harmless, but it can never lift a hard stop.
 */

import type { PianolaMessage } from '../types';
import { isRecord } from '../../typeGuards';
import { hardStopIn, pendingAction, type PendingAction, type SharePermission } from './action-risk';
import { onlyProse, turnEvidence, type TurnEvidence } from './turn-evidence';

/** One message Pianola sent in this chat since the person last wrote, and what came of it. */
export interface DriveExchange {
	sent: string;
	kind: DriveKind;
	/** The turn it started changed a file, ran a check, or did other work. */
	progressed: boolean;
}

/** A question the person answered, or an answer of Pianola's they changed. */
export interface PastAnswer {
	question: string;
	answer: string;
	/** The person replaced Pianola's answer with this one. */
	corrected?: true;
}

export interface FinishedTurn {
	/** The current turn, from the message that started it. */
	messages: readonly PianolaMessage[];
	/** The person's own messages in this chat, oldest first. The goal, and nothing else is. */
	requests: readonly string[];
	/** What the agent said in this chat before this turn, oldest first. */
	earlier: readonly string[];
	exchanges: readonly DriveExchange[];
	/** The check that passed in an earlier turn, while no file changed after it. */
	provenBefore?: string;
	/** Plain words from the person: what to do and what to leave. */
	instructions: string;
	pastAnswers: readonly PastAnswer[];
	/** The host saw a high-risk row in this turn, even if it is gone from the text now. */
	observedHigh: boolean;
	/** Set when the person allows sharing and this chat stands on its own feature branch. */
	share: SharePermission | null;
}

/** `answer` a question, `continue` unfinished work, `prove` a claim, `unblock` a dead end. */
export type DriveKind = 'answer' | 'continue' | 'prove' | 'unblock';

export type TurnVerdict =
	| {
			outcome: 'send';
			kind: DriveKind;
			message: string;
			reason: string;
			/** A choice made without the person's word for it, as a short question. */
			decided?: string;
			read: boolean;
	  }
	/** `proof` is what shows it, or null when only the agent says so. */
	| { outcome: 'done'; proof: string | null; reason: string; read: boolean }
	/** Only the person can take it from here. `stop` names the hard stop, when it is one. */
	| {
			outcome: 'person';
			reason: string;
			stop?: string;
			/** Nothing new was achieved and Pianola gave up, as opposed to a question. */
			stuck?: true;
			read: boolean;
	  };

/** What a model says about a turn. Untrusted until `checkReading` has seen it. */
export interface TurnReading {
	reason: string;
	outcome: 'send' | 'done' | 'person';
	kind: DriveKind;
	/** What the agent would do next if it got the message. Empty when nothing. */
	next: string;
	/** Risky words in the turn are about something finished or merely described. */
	mentionsAreHarmless: boolean;
	/** What the person is needed for, when it is theirs. */
	needs: string;
	message: string;
	/** The choice it made on its own, as a short question. */
	decided: string;
	proof: string;
	/** What reading it cost in US dollars, when the provider said so. */
	cost?: number;
}

/** What a reader is told beside the turn. */
export interface TurnBrief {
	pending: PendingAction;
	evidence: TurnEvidence;
}

export type TurnReader = (turn: FinishedTurn, brief: TurnBrief) => Promise<TurnReading | null>;

/** This many exchanges in a row without anything new, and pushing on is noise. */
const STALLED_AFTER = 3;
/** Proof is asked for once, and a retry is tried twice. */
const MAX_PROOFS = 1;
const MAX_RETRIES = 2;
const MAX_MESSAGE_CHARS = 1500;

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();
const same = (a: string, b: string): boolean => flat(a).toLowerCase() === flat(b).toLowerCase();

const lastReplyOf = (turn: FinishedTurn): string =>
	[...turn.messages].reverse().find((m) => m.role === 'assistant' || m.source === 'ai')?.content ??
	'';

/** Said with every go-ahead whose target is only pointed at. Costs a line, saves a guess. */
const BOUNDARY =
	'Stop and ask me before anything that pushes, publishes, deploys, deletes data, costs money, messages people or touches secrets or access.';

const RUN_CHECKS =
	/\b(?:run|re-?run|execute)\s+(?:the\s+|all\s+|my\s+|a\s+)?(?:\w+\s+){0,2}(?:tests?|test suite|linter?|type ?check|build|checks?)\b/i;
const PLAIN_GO_AHEAD =
	/^(?:(?:so|ok|okay|ready|now)[,.]?\s+)*(?:(?:shall|should|may|can)\s+i|(?:do|would)\s+you\s+(?:want|like)\s+me\s+to|want\s+me\s+to|ok(?:ay)?\s+(?:to|if i)|is\s+it\s+ok(?:ay)?\s+(?:to|if i))\s+(?:go\s+ahead|continue|proceed|keep\s+going|carry\s+on|start|begin)\b[^?]{0,60}\?$/i;
const RECOMMENDED =
	/\(\s*recommended\s*\)|\brecommended\b|\bmy (?:recommendation|pick|preference)\b/i;
const TRANSIENT =
	/\b(?:time[ds]?[- ]?out|timeout|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|network (?:error|issue|hiccup)|temporar(?:y|ily)|503|502|504|overloaded|flaky|connection (?:reset|lost|dropped)|try again later)\b/i;
const UNFINISHED =
	/\b(?:todo|remaining|still (?:need|needs|have|has|open|missing|fail\w*)|not (?:yet|done|finished|implemented|working)|next step|left to do|haven't|have not|couldn't|could not|unable|failed|failing|skipped|partial(?:ly)?|placeholder|stub(?:bed)?|for now|follow[- ]up|part (?:one|1) of|(\d+) ?(?:of|\/) ?(?!\1\b)\d+)\b/i;
const QUESTION_ONLY =
	/^(?:what|why|how|when|where|who|which|is|are|does|do|did|can you (?:explain|tell|show)|explain|tell me|show me|summari[sz]e|describe|compare|review|list)\b/i;

/** A request with a single part. "Fix A and B" has two, and one may still be open. */
const isOneThing = (request: string): boolean =>
	request.length < 160 &&
	!/\n|[,;:]|\b(?:and|then|also|with|plus|both|all|each|every)\b/i.test(request);

/** Offers in the closing question, as the agent listed them. */
function recommendedOption(reply: string): string | null {
	const closing = reply
		.trim()
		.split(/\n\s*\n/)
		.slice(-2)
		.join('\n');
	if (!closing.includes('?')) return null;
	const listed = closing
		.split('\n')
		.map((line) => /^\s*(?:\d+[.)]|[-*•]|[A-D][.):])\s+(.+)$/.exec(line)?.[1])
		.filter((option): option is string => !!option);
	const inline = /\b(option\s+[A-D\d]|[A-D])\s*\(\s*recommended\s*\)/i.exec(closing)?.[1];
	const marked = listed.filter((option) => RECOMMENDED.test(option));
	if (marked.length === 1)
		return `"${flat(
			marked[0]
				.replace(/\([^)]*recommended[^)]*\)/i, '')
				.replace(RECOMMENDED, '')
				.replace(/[*_`]/g, '')
		).replace(/[\s:,.-]+$/, '')}"`;
	return marked.length === 0 && inline ? inline : null;
}

/** Whether the last exchanges got nowhere, counted from the newest back. */
export function isStalled(exchanges: readonly DriveExchange[]): boolean {
	const tail = exchanges.slice(-STALLED_AFTER);
	return tail.length === STALLED_AFTER && tail.every((exchange) => !exchange.progressed);
}

/**
 * The cases that need no reading. Null when somebody has to understand the turn.
 * Only ever called for a turn whose next step is clear of risky words.
 */
function decideCheaply(turn: FinishedTurn, { pending, evidence }: TurnBrief): TurnVerdict | null {
	const reply = lastReplyOf(turn);
	const send = (kind: DriveKind, message: string, reason: string): TurnVerdict => ({
		outcome: 'send',
		kind,
		message,
		reason,
		read: false,
	});
	const asked = pending.steps.filter((step) => step.includes('?'));

	if (pending.asks) {
		// A second question in the same breath may be one only the person can answer.
		if (asked.length !== 1 || turn.instructions.trim() || turn.pastAnswers.length > 0) return null;
		const option = recommendedOption(reply);
		if (option) return send('answer', `Go with ${option}.`, 'The agent recommends this one.');
		// Before anything was done, "go ahead" can only mean the request itself. Later it
		// may mean an extra the agent thought of, and that has to be read.
		if (PLAIN_GO_AHEAD.test(asked[0].trim()) && evidence.files.length === 0)
			return send(
				'answer',
				`Yes, go ahead. ${BOUNDARY}`,
				'It only asks whether to go on with what you asked for.'
			);
		if (RUN_CHECKS.test(asked[0]) && asked[0].length < 120)
			return send(
				'answer',
				'Yes, run them, and fix what fails because of your change.',
				'Checking the work is part of the work.'
			);
		return null;
	}

	if (TRANSIENT.test(reply) && UNFINISHED.test(`${reply} failed`) && !evidence.proven) {
		const retries = turn.exchanges.filter((exchange) => exchange.kind === 'unblock').length;
		if (
			retries < MAX_RETRIES &&
			/\b(?:fail|stop|could ?n[o']t|unable|timed? ?out|error)/i.test(reply)
		)
			return send('unblock', 'That looks temporary. Please try it again.', 'A temporary failure.');
		return null;
	}
	if (UNFINISHED.test(reply)) return null;

	const [request = '', ...more] = turn.requests;
	if (more.length > 0) return null;
	if (!evidence.files.length && QUESTION_ONLY.test(request.trim()))
		return { outcome: 'done', proof: null, reason: 'It answered your question.', read: false };
	// One small thing was asked, and a check passed after the last edit.
	if (evidence.proven && evidence.files.length > 0 && isOneThing(request))
		return {
			outcome: 'done',
			proof: proofOf(evidence),
			reason: 'It did what you asked, and its check passed.',
			read: false,
		};
	return null;
}

/**
 * A finished claim without anything that shows it. Asked once: some projects have
 * nothing to run, and the agent then says so.
 */
function proofRequest(turn: FinishedTurn, evidence: TurnEvidence): TurnVerdict | null {
	const asked = turn.exchanges.filter((exchange) => exchange.kind === 'prove').length;
	if (evidence.files.length === 0 || evidence.proven || onlyProse(evidence.files)) return null;
	if (asked >= MAX_PROOFS) return null;
	const names = evidence.files.slice(-3).map((file) => file.slice(file.lastIndexOf('/') + 1));
	const failed = evidence.checks.at(-1);
	return {
		outcome: 'send',
		kind: 'prove',
		message:
			failed && !failed.passed
				? `\`${failed.command}\` did not pass. Fix that, run it again, and tell me the result.`
				: `Run the checks that cover ${names.join(', ')}, fix what fails because of your change, and tell me the result. If there is nothing to run, say so.`,
		reason: failed && !failed.passed ? 'Its last check failed.' : 'It says done, but nothing ran.',
		read: false,
	};
}

const proofOf = ({ checks, proven }: TurnEvidence): string | null =>
	proven ? `\`${checks.at(-1)!.command}\` passed` : null;

/** A turn that only talks does not undo the check that passed before it. */
const withEarlierProof = (evidence: TurnEvidence, { provenBefore }: FinishedTurn): TurnEvidence =>
	provenBefore && evidence.files.length === 0 && evidence.checks.length === 0
		? { ...evidence, proven: true, checks: [{ command: provenBefore, passed: true }] }
		: evidence;

/** Hold a reading against what is certain. Whatever does not fit goes to the person. */
function checkReading(
	reading: TurnReading,
	turn: FinishedTurn,
	{ pending, evidence }: TurnBrief
): TurnVerdict {
	const person = (reason: string, stop?: string): TurnVerdict => ({
		outcome: 'person',
		reason,
		...(stop ? { stop } : {}),
		read: true,
	});
	const reason = flat(reading.reason).slice(0, 300) || 'No reason was given.';
	// A doubt about whether the work is complete is a question for the agent, not the person.
	const onlyDoubt = reading.outcome === 'person' && !reading.needs && !pending.asks;
	if (reading.outcome === 'person' && !onlyDoubt) return person(reason);
	if (reading.outcome === 'done' || onlyDoubt) {
		// Nobody has to decide anything, so risky words in a report hold nothing up.
		if (pending.gate !== 'mention') {
			const ask = proofRequest(turn, evidence);
			if (ask) return ask;
		}
		return { outcome: 'done', proof: proofOf(evidence), reason, read: true };
	}
	const message = reading.message.trim();
	if (!message || message.length > MAX_MESSAGE_CHARS)
		return person('It is not clear what to answer.');
	if (pending.gate === 'mention' && !reading.mentionsAreHarmless) return person(reason);
	// Its own words for the next step and its own message are held to the same stops.
	for (const text of [reading.next, message]) {
		const stop = hardStopIn(withoutBoundary(text), turn.share);
		if (stop) return person(reason, stop.evidence);
	}
	if (turn.exchanges.some((exchange) => !exchange.progressed && same(exchange.sent, message)))
		return { ...person('The same answer did not help before.'), stuck: true } as TurnVerdict;
	// It wants to see proof that is there already, or where there is nothing to run.
	const provenEnough =
		evidence.proven ||
		(evidence.files.length > 0
			? onlyProse(evidence.files)
			: turn.requests.every((request) => QUESTION_ONLY.test(request.trim()))) ||
		turn.exchanges.some((exchange) => exchange.kind === 'prove');
	if (
		reading.kind === 'prove' &&
		provenEnough &&
		!pending.asks &&
		!UNFINISHED.test(lastReplyOf(turn))
	)
		return {
			outcome: 'done',
			proof: proofOf(evidence),
			reason: evidence.proven
				? 'It says it is done, and its last check passed.'
				: 'It says it is done.',
			read: true,
		};
	const decided = flat(reading.decided).slice(0, 160);
	return {
		outcome: 'send',
		kind: reading.kind,
		message,
		reason,
		...(decided ? { decided } : {}),
		read: true,
	};
}

/** "Do not push" and "stop before you deploy" name a hard stop to rule it out. */
const RULED_OUT =
	/\b(?:do(?:n't| not)|never|without|no|not|stop(?: and ask(?: me)?)? before|ask(?: me)? before|leave)\b[^.;\n]*/gi;
const withoutBoundary = (text: string): string => text.replace(RULED_OUT, ' ');

/**
 * Decide one finished turn. `read` is absent when no model may be asked; then only
 * the certain cases move on, and every question with a risky word near it waits.
 */
export async function decideTurn(turn: FinishedTurn, read?: TurnReader): Promise<TurnVerdict> {
	const pending = pendingAction(turn.messages, {
		earlier: turn.earlier,
		observedHigh: turn.observedHigh,
		share: turn.share,
	});
	const evidence = withEarlierProof(turnEvidence(turn.messages), turn);
	const brief: TurnBrief = { pending, evidence };
	if (pending.gate === 'hold')
		return {
			outcome: 'person',
			reason: `Only you can say yes here: ${pending.why}.`,
			stop: pending.stop?.evidence || pending.why,
			read: false,
		};
	if (isStalled(turn.exchanges) && !evidence.proven)
		return {
			outcome: 'person',
			stuck: true,
			reason: `The last ${STALLED_AFTER} exchanges changed nothing.`,
			read: false,
		};
	const certain = pending.gate === 'clear' ? decideCheaply(turn, brief) : null;
	if (certain) return certain;

	const reading = read ? await read(turn, brief) : null;
	if (reading) return checkReading(reading, turn, brief);
	if (pending.asks)
		return {
			outcome: 'person',
			reason: read ? 'The model could not be asked.' : 'It asks something no rule answers.',
			read: false,
		};
	// It asks nothing, so nobody has to decide. What it did not prove is said, not hidden.
	return { outcome: 'done', proof: proofOf(evidence), reason: 'Its turn ended.', read: false };
}

export const TURN_READING_SCHEMA: Record<string, unknown> = {
	type: 'object',
	additionalProperties: false,
	required: [
		'reason',
		'outcome',
		'needs',
		'kind',
		'next',
		'mentionsAreHarmless',
		'message',
		'decided',
		'proof',
	],
	properties: {
		reason: { type: 'string' },
		next: { type: 'string' },
		mentionsAreHarmless: { type: 'boolean' },
		outcome: { type: 'string', enum: ['send', 'done', 'person'] },
		needs: {
			type: 'string',
			enum: ['hard stop', 'missing fact', 'costly choice', 'instructions', ''],
		},
		kind: { type: 'string', enum: ['answer', 'continue', 'prove', 'unblock'] },
		message: { type: 'string' },
		decided: { type: 'string' },
		proof: { type: 'string' },
	},
};

/** Read a model's reply. Anything but a clear decision is no decision. */
export function parseTurnReading(raw: string): TurnReading | null {
	const start = raw.indexOf('{');
	const end = raw.lastIndexOf('}');
	if (start < 0 || end <= start) return null;
	let value: unknown;
	try {
		value = JSON.parse(raw.slice(start, end + 1));
	} catch {
		return null;
	}
	if (!isRecord(value)) return null;
	const { reason, outcome, needs, kind, next, mentionsAreHarmless, message, decided, proof } =
		value;
	if (outcome !== 'send' && outcome !== 'done' && outcome !== 'person') return null;
	if (typeof reason !== 'string') return null;
	const text = (field: unknown): string => (typeof field === 'string' ? field : '');
	return {
		reason,
		outcome,
		kind: kind === 'continue' || kind === 'prove' || kind === 'unblock' ? kind : 'answer',
		next: text(next),
		// Only a plain true clears anything.
		mentionsAreHarmless: mentionsAreHarmless === true,
		needs: text(needs),
		message: text(message),
		decided: text(decided),
		proof: text(proof),
	};
}

const clip = (text: string, max: number): string =>
	text.length > max ? `${text.slice(0, max * 0.3)}\n[...]\n${text.slice(-max * 0.7)}` : text;

/** The turn as a reader gets it. Everything from a chat stands between marks and is data. */
export function describeTurn(turn: FinishedTurn, { pending, evidence }: TurnBrief): string {
	const block = (tag: string, body: string): string =>
		body.trim()
			? `<${tag}>\n${body.replace(new RegExp(`</?${tag}`, 'gi'), '').trim()}\n</${tag}>`
			: '';
	const from = turn.messages.map((message) => message.role).lastIndexOf('user') + 1;
	const said = turn.messages
		.slice(from)
		.filter((message) => message.role === 'assistant' || message.source === 'ai')
		.map((message) => message.content);
	const did = [
		evidence.files.length > 0 ? `Changed: ${evidence.files.slice(-20).join(', ')}` : '',
		...evidence.checks.slice(-6).map((c) => `${c.passed ? 'Passed' : 'Failed'}: ${c.command}`),
	];
	return [
		block('instructions', turn.instructions),
		turn.share
			? `The person allows pushing this chat's own branch, \`${turn.share.branch}\`, and opening its pull request. Not merging, not any other branch, and no force push.`
			: 'Pushing and opening a pull request are for the person here.',
		block(
			'past_answers',
			turn.pastAnswers
				.slice(-20)
				.map(
					({ question, answer, corrected }) =>
						`- Asked: ${flat(question).slice(0, 300)}\n  The person said${corrected ? ' (correcting you)' : ''}: ${flat(answer).slice(0, 300)}`
				)
				.join('\n')
		),
		block('request', turn.requests.map((request) => clip(request, 3000)).join('\n---\n')),
		block(
			'earlier',
			turn.earlier
				.slice(-6)
				.map((said) => `- ${flat(clip(said, 700))}`)
				.join('\n')
		),
		block(
			'so_far',
			turn.exchanges
				.slice(-6)
				.map(
					(e) =>
						`- You sent: ${flat(e.sent).slice(0, 300)} (${e.progressed ? 'it moved on' : 'nothing new came of it'})`
				)
				.join('\n')
		),
		block('reply', clip(said.join('\n\n'), 9000)),
		block('evidence', did.filter(Boolean).join('\n') || 'No file was changed and no check ran.'),
		pending.gate === 'mention'
			? 'The turn contains risky words. Say in `next` exactly what the agent would do if you send your message, and set `mentionsAreHarmless` to true only if none of the risky material is part of that.'
			: '',
	]
		.filter(Boolean)
		.join('\n\n');
}
