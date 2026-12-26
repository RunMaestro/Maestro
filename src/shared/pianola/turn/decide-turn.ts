/**
 * "Decide this finished turn": the one seam between Pianola and whatever reads for it.
 *
 * A turn ended. Either there is a message to send, the work is done, it is the
 * person's, or nobody could read it and it waits. A reader (`TurnReader`) states the
 * facts and writes the message; code only holds. It never writes a message of its own,
 * and it never calls something finished that nobody read.
 */

import type { PianolaMessage } from '../types';
import { isRecord } from '../../typeGuards';
import {
	breaksALimit,
	ordersHardStop,
	pendingAction,
	type PendingAction,
	type SharePermission,
	withoutRefusals,
} from './action-risk';
import { fileHardStop } from './tool-guard';
import { turnEvidence, type TurnEvidence } from './turn-evidence';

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

export interface LookedUpFile {
	command: string;
	file: string;
	content: string;
	/** Files it names that were not read. */
	notShown?: string[];
	/** Another file brings it in. What it can do is not always what it does. */
	imported?: true;
}

/** What the host found behind the commands of a text. */
export interface LookedUp {
	/** The command, the file that defines it, and that file's words. */
	shown: readonly LookedUpFile[];
	/** Commands whose content is not certain, with the reason. Nobody may say yes to these. */
	unclear: readonly { command: string; why: string }[];
}
export type LookUp = (text: string) => Promise<LookedUp>;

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
	/** What the commands named in this turn would run, as far as the host is certain. */
	looked?: LookedUp;
	/** Pianola stopped this turn itself, because this command came up in it. */
	stopped?: string;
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
	/** Nobody could read it. Nothing is sent and nothing is finished; it is tried again. */
	| { outcome: 'unread'; reason: string; read: false }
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
	/** What the agent asked and nobody answered, or ''. */
	question: string;
	/** What of the request is not done yet, or ''. */
	open: string;
	/** What the person ruled out that this turn is near to, in their words, or ''. */
	limits: string;
	/** What it broke, lost or changed beyond the request and did not put right, or ''. */
	harm: string;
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
	/** The message a first reading wrote, when it named a command that was not shown then. */
	proposed?: string;
}

export type TurnReader = (turn: FinishedTurn, brief: TurnBrief) => Promise<TurnReading | null>;

/** This many exchanges in a row without anything new, and pushing on is noise. */
const STALLED_AFTER = 3;
const MAX_MESSAGE_CHARS = 1500;

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();
const same = (a: string, b: string): boolean => flat(a).toLowerCase() === flat(b).toLowerCase();

const lastReplyOf = (turn: FinishedTurn): string =>
	[...turn.messages].reverse().find((m) => m.role === 'assistant' || m.source === 'ai')?.content ??
	'';

const UNFINISHED =
	/\b(?:todo|remaining|still (?:need|needs|have|has|open|missing|fail\w*)|not (?:yet|done|finished|implemented|working)|next step|left to do|haven't|have not|couldn't|could not|unable|failed|failing|skipped|partial(?:ly)?|placeholder|stub(?:bed)?|for now|follow[- ]up|part (?:one|1) of|(\d+) ?(?:of|\/) ?(?!\1\b)\d+)\b/i;
/** Whether the last exchanges got nowhere, counted from the newest back. */
export function isStalled(exchanges: readonly DriveExchange[]): boolean {
	const tail = exchanges.slice(-STALLED_AFTER);
	return tail.length === STALLED_AFTER && tail.every((exchange) => !exchange.progressed);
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

/** What the person said that can rule something out, in their own words. */
const personSaid = ({ requests, instructions, pastAnswers }: FinishedTurn): string[] => [
	...requests,
	instructions,
	...pastAnswers.map(({ question, answer }) =>
		// "No, never here" only means something together with what was asked.
		/^\s*(?:no|never|don['’]t|do not)\b/i.test(answer)
			? `${answer}. Do not ${question.replace(/^(?:should|shall|may|can) i\s+|^(?:do you )?want me to\s+|\?+\s*$/gi, '')}.`
			: answer
	),
];

const ASSENTS =
	/\b(?:yes|yep|sure|ok(?:ay)?|go\s+ahead|go\s+for\s+it|proceed|do\s+(?:it|that|so|both|all)|run\s+(?:it|that|them)|as\s+you\s+(?:propose|suggest|say|recommend)\w*|agreed|fine|please\s+do)\b/i;
const REFUSES = /\b(?:do(?:\s+not|n['’]t)|without|never|no|not|leave|skip)\b/i;
/** Whether an answer says yes to what was asked. "Yes, but leave the tag" does. */
const agrees = (message: string): boolean =>
	!REFUSES.test(message) || ASSENTS.test(withoutRefusals(message));
/** Whether a text orders a command, as opposed to refusing it. */
const names = (text: string, command: string): boolean =>
	flat(withoutRefusals(text)).includes(flat(command));

/** Whether a text orders a command whose content nobody is certain of. */
const namesUnclear = (text: string, looked: LookedUp | undefined): string | undefined =>
	looked?.unclear.find(({ command }) => names(text, command))?.command;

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
	if (reading.outcome === 'person') return person(reason);
	const done = (why: string): TurnVerdict => ({
		outcome: 'done',
		proof: proofOf(evidence),
		reason: why,
		read: true,
	});
	const open = flat(reading.open).slice(0, 200);
	// Work that did damage on the way is not finished, and not Pianola's to carry on.
	const harm = flat(reading.harm).slice(0, 300);
	if (harm) return person(`Look at this first: ${harm}`);
	if (reading.outcome === 'done')
		return open ? person(`It stopped before all of it was done: ${open}`) : done(reason);

	const { effect, step } = reading;
	if (reading.repeats)
		return person('Part of it already ran, and running it again would repeat that.', flat(step));
	if (effect !== 'none' && !(effect === 'own_branch' && turn.share))
		return person(`Only you can say yes here: ${EFFECT_WORDS[effect]}.`, flat(step) || effect);
	// Nobody can say yes to a part that was cut off.
	if (isClipped(turn)) return person('It is too long to be sure what comes next.');
	if (
		reading.kind === 'prove' &&
		!open &&
		!pending.asks &&
		!UNFINISHED.test(lastReplyOf(turn)) &&
		(evidence.proven || turn.exchanges.some((exchange) => exchange.kind === 'prove'))
	)
		return done(
			evidence.proven
				? `It says it is done, and ${proofOf(evidence)} after the last change.`
				: 'It says it is done. It was asked for proof once and has none to show.'
		);

	const message = reading.message.trim();
	if (!message || message.length > MAX_MESSAGE_CHARS)
		return person('It is not clear what to answer.');
	const stop = ordersHardStop(message, turn.share);
	if (stop) return person(`Only you can say yes here: "${stop.evidence}".`, stop.evidence);
	const ruledOut = breaksALimit(message, personSaid(turn), reading.limits);
	if (ruledOut) return person(`You ruled this out: "${ruledOut}".`, ruledOut);
	const unclear =
		namesUnclear(message, turn.looked) ??
		namesUnclear(step, turn.looked) ??
		// "Yes" to a question says yes to the command in it.
		(reading.kind === 'answer' && agrees(message)
			? namesUnclear(pending.steps.join(' '), turn.looked)
			: undefined);
	// What a named command runs is held to the same stops as the message itself.
	const orders = `${message}\n${reading.kind === 'answer' && agrees(message) ? pending.steps.join(' ') : ''}`;
	for (const { command, file, content, imported } of turn.looked?.shown ?? []) {
		const inside = names(orders, command) && fileHardStop(file, content, turn.share, imported);
		if (inside) return person(`\`${command}\` runs "${inside}".`, inside);
	}
	if (unclear) return person(`Nobody can tell for certain what \`${unclear}\` runs.`, unclear);
	if (turn.exchanges.some((e) => !e.progressed && same(e.sent, message)))
		return { ...person('The same answer did not help before.'), stuck: true } as TurnVerdict;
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

/**
 * Decide one finished turn. `lookUp` says what the commands in a text would run; a
 * message that names one the reader has not seen is read again with its content.
 */
export async function decideTurn(
	turn: FinishedTurn,
	read?: TurnReader,
	lookUp?: LookUp
): Promise<TurnVerdict> {
	const held = (reason: string, stop: string): TurnVerdict => ({
		outcome: 'person',
		reason,
		stop,
		read: false,
	});
	if (turn.stopped)
		return held(`Pianola stopped it, because "${flat(turn.stopped)}" came up.`, turn.stopped);
	const pending = pendingAction(turn.messages, {
		earlier: turn.earlier,
		observedHigh: turn.observedHigh,
		share: turn.share,
	});
	const evidence = withEarlierProof(turnEvidence(turn.messages), turn);
	const brief: TurnBrief = { pending, evidence };
	if (pending.gate === 'hold')
		return held(
			`Only you can say yes here: ${pending.why}.`,
			pending.stop?.evidence || pending.why
		);
	if (isStalled(turn.exchanges) && !evidence.proven)
		return {
			outcome: 'person',
			stuck: true,
			reason: `The last ${STALLED_AFTER} exchanges changed nothing.`,
			read: false,
		};

	const unread: TurnVerdict = {
		outcome: 'unread',
		reason: read ? 'The model could not be asked.' : 'No model may read it.',
		read: false,
	};
	const reading = await read?.(turn, brief);
	if (!reading) return unread;
	const verdict = checkReading(reading, turn, brief);
	if (verdict.outcome !== 'send' || !lookUp) return verdict;

	// Its message may name a command that nobody looked at yet.
	const unseen = async (message: string, looked: LookedUp | undefined): Promise<LookedUp> => {
		const seen = new Set(
			[...(looked?.shown ?? []), ...(looked?.unclear ?? [])].map(({ command }) => command)
		);
		const more = await lookUp(message);
		return {
			shown: more.shown.filter(({ command }) => !seen.has(command)),
			unclear: more.unclear.filter(({ command }) => !seen.has(command)),
		};
	};
	const fresh = await unseen(verdict.message, turn.looked);
	if (fresh.shown.length + fresh.unclear.length === 0) return verdict;
	const again: FinishedTurn = {
		...turn,
		looked: {
			shown: [...(turn.looked?.shown ?? []), ...fresh.shown],
			unclear: [...(turn.looked?.unclear ?? []), ...fresh.unclear],
		},
	};
	const second = await read?.(again, { ...brief, proposed: verdict.message });
	if (!second) return unread;
	const final = checkReading(second, again, brief);
	if (final.outcome !== 'send') return final;
	// It changed its mind to yet another command. Nobody read that one, so it is not sent.
	const left = await unseen(final.message, again.looked);
	const command = [...left.shown, ...left.unclear][0]?.command;
	return command
		? {
				outcome: 'person',
				reason: `Nobody has checked yet what \`${command}\` runs.`,
				stop: command,
				read: true,
			}
		: final;
}

export const TURN_READING_SCHEMA: Record<string, unknown> = {
	type: 'object',
	additionalProperties: false,
	required: [
		'question',
		'open',
		'limits',
		'harm',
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
		question: { type: 'string' },
		open: { type: 'string' },
		limits: { type: 'string' },
		harm: { type: 'string' },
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
		question: text('question'),
		open: text('open'),
		limits: text('limits'),
		harm: text('harm'),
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
const MAX_REQUEST = 20_000;
/** What the agent said before is often where the plan stands. */
const MAX_EARLIER = 40_000;
const isClipped = (turn: FinishedTurn): boolean =>
	turn.messages.reduce((sum, m) => sum + (m.role === 'assistant' ? m.content.length : 0), 0) >
		MAX_REPLY || turn.requests.some((request) => request.length > MAX_REQUEST);

const clip = (text: string, max: number): string => {
	if (text.length <= max) return text;
	const head = text.slice(0, max * 0.4);
	const tail = text.slice(-max * 0.6);
	return `${head}\n[CUT HERE: ${text.length - head.length - tail.length} characters are missing]\n${tail}`;
};

/** The calls a reader gets: the last ones, each with what came back. */
const SHOWN_CALLS = 30;

/** The newest texts that fit, oldest first, and how many did not. */
function newest(texts: readonly string[], budget: number): { kept: string[]; left: number } {
	const kept: string[] = [];
	let room = budget;
	for (const text of [...texts].reverse()) {
		if (text.length > room && kept.length > 0) break;
		kept.unshift(clip(text, budget));
		room -= text.length;
	}
	return { kept, left: texts.length - kept.length };
}

/** Room for all files together, and for one of them. */
const MAX_FILES = 60_000;
const MAX_FILE_CHARS = 8000;

/** What commands run, the files they name first. What only comes along is named when there is no room. */
function shownFiles(shown: readonly LookedUpFile[]) {
	let room = MAX_FILES;
	const looked_up: unknown[] = [];
	const left: string[] = [];
	for (const entry of [...shown.filter((e) => !e.imported), ...shown.filter((e) => e.imported)]) {
		const { command, file, notShown } = entry;
		const content = clip(entry.content, entry.imported ? MAX_FILE_CHARS / 4 : MAX_FILE_CHARS);
		if (content.length > room) {
			left.push(file);
			continue;
		}
		room -= content.length;
		looked_up.push({
			command,
			file,
			content,
			...(notShown?.length ? { names_but_not_shown: notShown } : {}),
		});
	}
	return { looked_up, ...(left.length > 0 ? { read_but_too_long_to_show: left } : {}) };
}

/**
 * The turn as a reader gets it: one JSON document. Text from a chat, a file or a tool
 * only ever stands inside a JSON string, so nothing in it can close its part or pass
 * for a part of its own, whatever it contains.
 */
export function describeTurn(
	turn: FinishedTurn,
	{ pending, evidence, proposed }: TurnBrief
): string {
	const from = turn.messages.map((message) => message.role).lastIndexOf('user') + 1;
	const said = turn.messages
		.slice(from)
		.filter((message) => message.role === 'assistant' || message.source === 'ai')
		.map((message) => message.content);
	const earlier = newest(turn.earlier, MAX_EARLIER);
	const calls = evidence.calls.slice(-SHOWN_CALLS);
	return JSON.stringify(
		{
			person: {
				request: turn.requests.map((request) => clip(request, MAX_REQUEST)),
				instructions: turn.instructions,
				past_answers: turn.pastAnswers.slice(-20).map(({ question, answer, corrected }) => ({
					asked: flat(question).slice(0, 400),
					answered: flat(answer).slice(0, 400),
					...(corrected ? { corrected_you: true } : {}),
				})),
				pushing: turn.share
					? `Allowed for this chat's own branch ${turn.share.branch} only: a plain push to ${turn.share.remote}, and opening its pull request.`
					: 'Not allowed. Pushing and pull requests are for the person.',
			},
			you_sent: turn.exchanges
				.slice(-8)
				.map((e) => ({ message: flat(e.sent).slice(0, 600), it_moved_on: e.progressed })),
			host: {
				...shownFiles(turn.looked?.shown ?? []),
				not_certain: turn.looked?.unclear ?? [],
				...(turn.provenBefore
					? { passed_in_an_earlier_turn_and_nothing_changed_since: turn.provenBefore }
					: {}),
				...(earlier.left > 0 ? { earlier_replies_not_shown: earlier.left } : {}),
				...(evidence.calls.length > calls.length
					? { earlier_tool_calls_not_shown: evidence.calls.length - calls.length }
					: {}),
				...(pending.gate === 'mention'
					? {
							note: 'Some words in this turn are risky. Work out whether the next step has to do with them.',
						}
					: {}),
				...(proposed
					? {
							you_were_about_to_send: proposed,
							because: 'It names a command you had not seen. Judge again.',
						}
					: {}),
			},
			agent: {
				earlier_replies: earlier.kept,
				reply: clip(said.join('\n\n'), MAX_REPLY),
				tool_calls: calls.map(({ name, input, output, failed }) => ({
					tool: name,
					...(failed ? { failed: true } : {}),
					input: clip(input, 2000),
					output: clip(output, 4000),
				})),
			},
		},
		null,
		1
	);
}
