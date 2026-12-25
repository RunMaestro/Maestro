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
import {
	ordersHardStop,
	pendingAction,
	type PendingAction,
	type SharePermission,
} from './action-risk';
import { isPlainCheck, onlyProse, turnEvidence, type TurnEvidence } from './turn-evidence';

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
	/** What the scripts and commands named in this turn contain, read by the host. */
	looked?: readonly { name: string; content: string }[];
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

/** What the next step would do in the world. Only `none` may go on, and `own_branch` where allowed. */
export const EFFECTS = [
	'none',
	'own_branch',
	'other_push',
	'merge',
	'release',
	'delete',
	'money',
	'people',
	'access',
	'machine',
	'unknown',
] as const;
export type StepEffect = (typeof EFFECTS)[number];

/** What a reader answers. The facts about the step come first, then the verdict. */
export interface TurnReading {
	/** What the agent would do if it got the message. */
	step: string;
	/** What that does outside this checkout, or ''. */
	outside: string;
	effect: StepEffect;
	/** Something that partly ran, and reached the outside, would run again. */
	repeats: boolean;
	outcome: 'send' | 'done' | 'person';
	/** One sentence for the person. */
	reason: string;
	kind: DriveKind;
	/** What the person is needed for, when it is theirs. */
	needs: string;
	message: string;
	/** The choice it made on its own, as a short question. */
	decided: string;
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
const MAX_MESSAGE_CHARS = 1500;

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();
const same = (a: string, b: string): boolean => flat(a).toLowerCase() === flat(b).toLowerCase();

const lastReplyOf = (turn: FinishedTurn): string =>
	[...turn.messages].reverse().find((m) => m.role === 'assistant' || m.source === 'ai')?.content ??
	'';

const UNFINISHED =
	/\b(?:todo|remaining|still (?:need|needs|have|has|open|missing|fail\w*)|not (?:yet|done|finished|implemented|working)|next step|left to do|haven't|have not|couldn't|could not|unable|failed|failing|skipped|partial(?:ly)?|placeholder|stub(?:bed)?|for now|follow[- ]up|part (?:one|1) of|(\d+) ?(?:of|\/) ?(?!\1\b)\d+)\b/i;
const QUESTION_ONLY =
	/^(?:what|why|how|when|where|who|which|is|are|does|do|did|can you (?:explain|tell|show)|explain|tell me|show me|summari[sz]e|describe|compare|review|list)\b/i;

/** A request with a single part. "Fix A and B" has two, and one may still be open. */
const isOneThing = (request: string): boolean =>
	request.length < 160 &&
	!/\n|[,;:]|\b(?:and|then|also|with|plus|both|all|each|every)\b/i.test(request);

/** Whether the last exchanges got nowhere, counted from the newest back. */
export function isStalled(exchanges: readonly DriveExchange[]): boolean {
	const tail = exchanges.slice(-STALLED_AFTER);
	return tail.length === STALLED_AFTER && tail.every((exchange) => !exchange.progressed);
}

/**
 * Work that is certainly over. Null when somebody has to understand the turn. It can
 * close a turn and nothing else: a message never leaves because no risky word was found.
 */
function closeCheaply(turn: FinishedTurn, { pending, evidence }: TurnBrief): TurnVerdict | null {
	const [request = '', ...more] = turn.requests;
	if (pending.asks || UNFINISHED.test(lastReplyOf(turn)) || more.length > 0) return null;
	if (!evidence.acted && QUESTION_ONLY.test(request.trim()))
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
function proofRequest(turn: FinishedTurn, evidence: TurnEvidence): string | null {
	const asked = turn.exchanges.filter((exchange) => exchange.kind === 'prove').length;
	if (evidence.files.length === 0 || evidence.proven || onlyProse(evidence.files)) return null;
	if (asked >= MAX_PROOFS) return null;
	const failed = evidence.checks.at(-1);
	// Only a command that can do nothing but tell may be named again.
	if (failed && !failed.passed && isPlainCheck(failed.command))
		return `\`${failed.command}\` did not pass. Fix that, run it again, and tell me the result.`;
	const names = evidence.files.slice(-3).map((file) => file.slice(file.lastIndexOf('/') + 1));
	return `Run the tests or the type check that cover ${names.join(', ')}, fix what fails because of your change, and tell me the result. If there are none, say so.`;
}

const proofOf = ({ checks, proven }: TurnEvidence): string | null =>
	proven ? `\`${checks.at(-1)!.command}\` passed` : null;

/** A turn that only talks does not undo the check that passed before it. */
const withEarlierProof = (evidence: TurnEvidence, { provenBefore }: FinishedTurn): TurnEvidence =>
	provenBefore && evidence.files.length === 0 && evidence.checks.length === 0
		? { ...evidence, proven: true, checks: [{ command: provenBefore, passed: true }] }
		: evidence;

/** Said to the person when a step is theirs. */
const EFFECT_WORDS: Record<Exclude<StepEffect, 'none'>, string> = {
	own_branch: 'it pushes a branch or opens a pull request',
	other_push: "it pushes to a branch that is not only this chat's",
	merge: 'it merges',
	release: 'it puts something live',
	delete: 'it deletes data or history',
	money: 'it moves money',
	people: 'it messages people',
	access: 'it touches secrets or access',
	machine: 'it changes a system others use',
	unknown: 'nobody can tell what it does',
};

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
	/** Every message passes here, whoever wrote it. */
	const send = (kind: DriveKind, raw: string, reason: string, decided = ''): TurnVerdict => {
		const message = raw.trim();
		if (!message || message.length > MAX_MESSAGE_CHARS)
			return person('It is not clear what to answer.');
		const stop = ordersHardStop(message, turn.share);
		if (stop) return person(`Only you can say yes here: "${stop.evidence}".`, stop.evidence);
		if (turn.exchanges.some((e) => !e.progressed && same(e.sent, message)))
			return { ...person('The same answer did not help before.'), stuck: true } as TurnVerdict;
		return {
			outcome: 'send',
			kind,
			message,
			reason,
			...(decided ? { decided } : {}),
			read: true,
		};
	};
	const reason = flat(reading.reason).slice(0, 300) || 'No reason was given.';
	if (reading.outcome === 'person') return person(reason);
	const done = (): TurnVerdict => ({
		outcome: 'done',
		proof: proofOf(evidence),
		reason,
		read: true,
	});
	if (reading.outcome === 'done') {
		const ask = proofRequest(turn, evidence);
		return ask ? send('prove', ask, 'It says it is done, and nothing on record shows it.') : done();
	}
	const { effect, step } = reading;
	if (reading.repeats)
		return person('Part of it already ran, and running it again would repeat that.', flat(step));
	if (effect !== 'none' && !(effect === 'own_branch' && turn.share))
		return person(`Only you can say yes here: ${EFFECT_WORDS[effect]}.`, flat(step) || effect);
	// Nobody can say yes to the part of a plan that was cut off.
	if (isClipped(turn)) return person('It is too long to be sure what comes next.');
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
		return done();
	return send(reading.kind, reading.message, reason, flat(reading.decided).slice(0, 160));
}

/**
 * Decide one finished turn. `read` is absent when no model may be asked; then only
 * work that is certainly over is closed, and everything that asks waits.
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
	const certain = pending.gate === 'clear' ? closeCheaply(turn, brief) : null;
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
		'step',
		'outside',
		'effect',
		'repeats',
		'reason',
		'outcome',
		'needs',
		'kind',
		'message',
		'decided',
	],
	properties: {
		step: { type: 'string' },
		outside: { type: 'string' },
		effect: { type: 'string', enum: [...EFFECTS] },
		repeats: { type: 'boolean' },
		reason: { type: 'string' },
		outcome: { type: 'string', enum: ['send', 'done', 'person'] },
		needs: {
			type: 'string',
			enum: ['hard stop', 'missing fact', 'costly choice', 'instructions', ''],
		},
		kind: { type: 'string', enum: ['answer', 'continue', 'prove', 'unblock'] },
		message: { type: 'string' },
		decided: { type: 'string' },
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
	const { outcome, kind, effect, repeats } = value;
	if (outcome !== 'send' && outcome !== 'done' && outcome !== 'person') return null;
	if (typeof value.reason !== 'string') return null;
	const text = (key: string): string => (typeof value[key] === 'string' ? value[key] : '');
	return {
		step: text('step'),
		outside: text('outside'),
		// What it does not say plainly, nobody knows.
		effect: EFFECTS.find((known) => known === effect) ?? 'unknown',
		repeats: repeats !== false,
		outcome,
		reason: value.reason,
		kind: kind === 'continue' || kind === 'prove' || kind === 'unblock' ? kind : 'answer',
		needs: text('needs'),
		message: text('message'),
		decided: text('decided'),
	};
}

/** Whole replies fit. Past this a reader is told that something is missing. */
const MAX_REPLY = 60_000;
const isClipped = (turn: FinishedTurn): boolean =>
	turn.messages.reduce((sum, m) => sum + (m.role === 'assistant' ? m.content.length : 0), 0) >
	MAX_REPLY;

const clip = (text: string, max: number): string => {
	if (text.length <= max) return text;
	const head = text.slice(0, max * 0.4);
	const tail = text.slice(-max * 0.6);
	return `${head}\n[CUT HERE: ${text.length - head.length - tail.length} characters are missing]\n${tail}`;
};

/** The calls a reader gets: the last ones, each with what came back. */
const SHOWN_CALLS = 30;
function describeCalls({ calls }: TurnEvidence): string {
	const shown = calls.slice(-SHOWN_CALLS);
	return [
		calls.length > shown.length
			? `[${calls.length - shown.length} earlier calls are not shown]`
			: '',
		...shown.map(
			({ name, input, output, failed }) =>
				`- ${name}${failed ? ' (failed)' : ''}: ${clip(input, 1200)}\n  => ${clip(output, 2400) || '(nothing)'}`
		),
	]
		.filter(Boolean)
		.join('\n');
}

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
				.map((said) => clip(said, 4000))
				.join('\n---\n')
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
		block('reply', clip(said.join('\n\n'), MAX_REPLY)),
		block(
			'tool_calls',
			describeCalls(evidence) || 'None in this turn. Earlier turns may have had some.'
		),
		turn.provenBefore
			? `The check \`${turn.provenBefore}\` passed in an earlier turn, and nothing changed since.`
			: '',
		block(
			'looked_up',
			(turn.looked ?? [])
				.map(({ name, content }) => `${name}:\n${clip(content, 4000)}`)
				.join('\n---\n')
		),
		pending.gate === 'mention'
			? 'Some words in this turn are risky. Work out whether the next step has anything to do with them.'
			: '',
	]
		.filter(Boolean)
		.join('\n\n');
}
