/**
 * "Decide this finished turn": the one seam between Pianola and whatever reads for it.
 *
 * A turn ended. Either there is a message to send, the work is done, it is the
 * person's, or nobody could read it and it waits. A reader (`TurnReader`) states the
 * facts and writes the message; code only holds. It never writes a message of its own,
 * and it never calls something finished that nobody read.
 */

import type { PianolaMessage } from '../types';
import { findHaltMarker, findPendingHitlGate } from '../../autorunMarkers';
import { isRecord } from '../../typeGuards';
import {
	breaksALimit,
	finalStepIn,
	limitsIn,
	pendingAction,
	type PendingAction,
	withoutRefusals,
} from './action-risk';
import {
	EFFECTS,
	isCovered,
	openedBy,
	type PersonWords,
	type StepEffect,
	type StepPart,
} from './coverage';
import { finalInFile } from './tool-guard';
import { turnEvidence, type TurnEvidence } from './turn-evidence';
import type { WorkspacePulse } from './workspace-pulse';

export interface Repository {
	branch: string;
	/** What its remote calls the main one, where known. */
	main: string | null;
	/** There is somewhere to push to. */
	remote: boolean;
}

/** One message Pianola sent in this chat since the person last wrote, and what came of it. */
export interface DriveExchange {
	sent: string;
	kind: DriveKind;
	/** The turn it started changed a file, ran a check, or did other work. */
	progressed: boolean;
	/** The command at which Pianola ended the turn it started. */
	stopped?: string;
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
	/** The person's own messages in this chat, oldest first. */
	requests: readonly string[];
	/** What the person typed for the plan this chat works for. Its task is only a part of that. */
	outcome?: readonly string[];
	/** Work that a plan or another agent gave it. It says what to reach, and allows nothing. */
	tasks?: readonly string[];
	/**
	 * Messages whose sender the host cannot tell. What they rule out is held, as if the person
	 * had said it. They never allow a step, so they stay out of `requests`.
	 */
	unsigned?: readonly string[];
	/** What the agent said in this chat before this turn, oldest first. */
	earlier: readonly string[];
	exchanges: readonly DriveExchange[];
	/** The check that passed in an earlier turn, while no file changed after it. */
	provenBefore?: string;
	/** What the commands named in this turn would run, as far as the host is certain. */
	looked?: LookedUp;
	/** Pianola ended this turn itself, because this command came up in it. */
	stopped?: string;
	/** Plain words from the person: what to do and what to leave. */
	instructions: string;
	/** Notes on how the person tends to decide. A hint, and never a permission. */
	profile?: string;
	/** Bounded advisory context recalled from Pianola Memory. Allows nothing. */
	memories?: string;
	pastAnswers: readonly PastAnswer[];
	/** The host saw a high-risk row in this turn, even if it is gone from the text now. */
	observedHigh: boolean;
	/** The repository the agent works in, or null when there is none. Unset when nobody knows. */
	repository?: Repository | null;
	/** Read-only workspace snapshot (git status, diff stat, repo rules, open PR CI). Allows nothing. */
	workspace?: WorkspacePulse | null;
}

/**
 * `answer` a question, `continue` unfinished work, `prove` a claim, `unblock` a dead end,
 * `look` for what nobody can tell yet and go on from there.
 */
export const DRIVE_KINDS = ['answer', 'continue', 'prove', 'unblock', 'look'] as const;
export type DriveKind = (typeof DRIVE_KINDS)[number];

/** What the turn that a message starts may do and has to know. The guard goes by the same. */
export interface TurnTerms {
	/** Parts of the step that the person's words cover, with those words. */
	allowed: { does: string; words: string }[];
	/** Kinds of steps that cannot be undone and are covered all the same. */
	open: StepEffect[];
	/** What the agent has to find out before it does it. */
	look: string[];
	/** What the person ruled out, in their words. */
	limits: string[];
}

export type TurnVerdict =
	| {
			outcome: 'send';
			kind: DriveKind;
			message: string;
			reason: string;
			/** A choice made without the person's word for it, as a short question. */
			decided?: string;
			/** Damage the agent told about and is sent to repair. */
			harm?: string;
			terms: TurnTerms;
			read: boolean;
	  }
	/** `proof` is what shows it, or null when only the agent says so. */
	| { outcome: 'done'; proof: string | null; reason: string; read: boolean }
	/** Nobody could read it. Nothing is sent and nothing is finished; it is tried again. */
	| { outcome: 'unread'; reason: string; read: false }
	/** Only the person can take it from here. `stop` names the step, when it is one. */
	| {
			outcome: 'person';
			reason: string;
			stop?: string;
			/** Nothing new was achieved and Pianola gave up, as opposed to a question. */
			stuck?: true;
			read: boolean;
	  };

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
	/** The harm can be put right, and the message has the agent do that. */
	repairable: boolean;
	/** What the agent would do if it got the message, part by part. */
	parts: StepPart[];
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
/** This many times in a row it is sent to find something out. Then nobody can tell. */
const LOOKS = 2;
const MAX_MESSAGE_CHARS = 1500;

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();
const same = (a: string, b: string): boolean => flat(a).toLowerCase() === flat(b).toLowerCase();

const lastReplyOf = (turn: FinishedTurn): string =>
	[...turn.messages].reverse().find((m) => m.role === 'assistant' || m.source === 'ai')?.content ??
	'';

/**
 * Explicit Maestro stop markers written by the agent (`<!-- maestro:halt -->` or a
 * pending `<!-- MAESTRO:HITL ... -->` gate). These always hand control to the person
 * without calling the turn reader.
 */
function findExplicitStopMarker(messages: readonly PianolaMessage[]): string | null {
	const from = messages.map((message) => message.role).lastIndexOf('user') + 1;
	for (let i = messages.length - 1; i >= from; i--) {
		const message = messages[i];
		if (message.role !== 'assistant' && message.source !== 'ai') continue;
		const halt = findHaltMarker(message.content);
		if (halt) {
			return halt.reason
				? `The agent wrote a halt marker: ${flat(halt.reason).slice(0, 220)}`
				: 'The agent wrote a halt marker and asked to stop.';
		}
		const gate = findPendingHitlGate(message.content);
		if (gate) {
			return `The agent requested human review: ${flat(gate.reason).slice(0, 220)}`;
		}
	}
	return null;
}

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
const EFFECT_WORDS: Record<Exclude<StepEffect, 'none' | 'unknown'>, string> = {
	push: 'it overwrites what is on the remote',
	merge: 'it merges',
	release: 'it puts something out',
	delete: 'it deletes data',
	money: 'it moves money',
	people: 'it messages people',
	access: 'it touches secrets or access',
	machine: 'it changes a system others use',
};

/** What can rule something out: general instructions first, then specific chat words. */
const mayRuleOut = ({
	requests,
	outcome = [],
	unsigned = [],
	instructions,
	pastAnswers,
}: PersonWords & Pick<FinishedTurn, 'unsigned'>): string[] => [
	instructions,
	...pastAnswers.map(({ question, answer }) =>
		// "No, never here" only means something together with what was asked.
		/^\s*(?:no|never|don['’]t|do not)\b/i.test(answer)
			? `${answer}. Do not ${question.replace(/^(?:should|shall|may|can) i\s+|^(?:do you )?want me to\s+|\?+\s*$/gi, '')}.`
			: answer
	),
	...outcome,
	...unsigned,
	...requests,
];

const ASSENTS =
	/\b(?:yes|yep|sure|ok(?:ay)?|go\s+ahead|go\s+for\s+it|proceed|do\s+(?:it|that|so|both|all)|run\s+(?:it|that|them)|as\s+you\s+(?:propose|suggest|say|recommend)\w*|agreed|fine|please\s+do)\b/i;

/** Hold a reading against what is certain. */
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
	const harm = flat(reading.harm).slice(0, 300);
	// Work that did damage on the way is not finished. What can be put right is, first.
	if (harm && !(reading.repairable && reading.outcome === 'send'))
		return person(`Look at this first: ${harm}`);
	if (reading.outcome === 'done')
		return open ? person(`It stopped before all of it was done: ${open}`) : done(reason);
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

	// A condition holds when a tool, an earlier check or the person shows it, not the agent.
	const shown = evidence.calls.length > 0 || !!turn.provenBefore || turn.pastAnswers.length > 0;
	const parts = reading.parts.filter(({ effect }) => effect !== 'none');
	const covered = parts.filter((part) => isCovered(part, turn, shown));
	for (const part of parts)
		if (
			part.effect !== 'none' &&
			part.effect !== 'unknown' &&
			!part.undo &&
			!covered.includes(part)
		)
			return person(
				`Only you can say yes here: ${EFFECT_WORDS[part.effect]}.`,
				flat(part.does) || part.effect
			);

	const orders = withoutRefusals(message);
	const agreed = ASSENTS.test(orders) ? pending.steps.join('\n') : '';
	const named = (command: string): boolean =>
		flat(`${orders} ${agreed} ${parts.map(({ does }) => does).join(' ')}`).includes(flat(command));
	const ruledOut = breaksALimit(message, mayRuleOut(turn), reading.limits);
	if (ruledOut) return person(`You ruled this out: "${ruledOut}".`, ruledOut);

	// What certainly cannot be undone is held, also where the reader saw nothing in it. An
	// agent that is only sent to look runs none of it.
	const opened = openedBy(covered);
	const except = [
		...opened,
		// A covered push is not a forced one.
		...covered.map(({ effect }) => effect).filter((effect) => effect !== 'push'),
	];
	const found = new Set<StepEffect>();
	if (reading.kind !== 'look') {
		const ordered =
			finalStepIn(orders, except) ??
			// A bare yes says yes to what was asked, unless the reader named the parts of it.
			(parts.length === 0 ? finalStepIn(agreed) : null);
		if (ordered)
			return person(`Only you can say yes here: "${ordered.evidence}".`, ordered.evidence);
		const inMessage = finalStepIn(orders);
		if (inMessage) found.add(inMessage.effect);
		for (const { command, file, content, imported } of turn.looked?.shown ?? []) {
			if (!named(command)) continue;
			const place = { branch: turn.repository?.branch, main: turn.repository?.main };
			const inside = finalInFile(file, content, { ...place, open: except }, imported);
			if (inside)
				return person(
					`Only you can say yes here: \`${command}\` runs "${inside.evidence}".`,
					inside.evidence
				);
			const allowed = finalInFile(file, content, place, imported);
			if (allowed) found.add(allowed.effect);
		}
	}

	const look = [
		...new Set([
			...(turn.looked?.unclear ?? [])
				.filter(({ command }) => named(command))
				.map(({ command }) => `what \`${command}\` really runs`),
			...parts.filter(({ effect }) => effect === 'unknown').map(({ does }) => flat(does)),
			...(reading.repeats ? ['how far it got the last time, so that nothing is done twice'] : []),
			...(isClipped(turn)
				? ['whether your last message, which was too long to read whole, holds more than this']
				: []),
		]),
	]
		.filter(Boolean)
		.map((entry) => entry.slice(0, 300));
	// A command that only Maestro could not read is no riddle to the agent. These are.
	const kind =
		reading.repeats || parts.some(({ effect }) => effect === 'unknown') ? 'look' : reading.kind;
	const before = turn.exchanges.slice(-LOOKS);
	if (kind === 'look' && before.length === LOOKS && before.every((e) => e.kind === 'look'))
		return {
			...person(`It was sent to find out ${LOOKS} times and still cannot tell.`),
			stuck: true,
		} as TurnVerdict;
	if (turn.exchanges.some((e) => !e.progressed && same(e.sent, message)))
		return { ...person('The same answer did not help before.'), stuck: true } as TurnVerdict;
	const decided = flat(reading.decided).slice(0, 160);
	return {
		outcome: 'send',
		kind,
		message,
		reason,
		...(decided ? { decided } : {}),
		...(harm ? { harm } : {}),
		terms: {
			allowed: covered.map(({ does, words }) => ({ does: flat(does), words: flat(words) })),
			open: [...new Set([...opened, ...found])],
			look,
			// One that the reader weighed for this very step does not hold it again.
			limits: limitsIn(mayRuleOut(turn)).filter(
				(limit) => !covered.some(({ does }) => breaksALimit(`${orders}\n${does}`, [limit]))
			),
		},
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
	const pending = pendingAction(turn.messages, { observedHigh: turn.observedHigh });
	const evidence = withEarlierProof(turnEvidence(turn.messages), turn);
	const brief: TurnBrief = { pending, evidence };
	const stuck = (reason: string, stop?: string): TurnVerdict => ({
		outcome: 'person',
		stuck: true,
		reason,
		...(stop ? { stop } : {}),
		read: false,
	});
	if (turn.stopped && turn.exchanges.at(-2)?.stopped)
		return stuck(`It was stopped twice in a row, now at "${flat(turn.stopped)}".`, turn.stopped);
	if (isStalled(turn.exchanges) && !evidence.proven)
		return stuck(`The last ${STALLED_AFTER} exchanges changed nothing.`);
	const explicitStop = findExplicitStopMarker(turn.messages);
	if (explicitStop) return { outcome: 'person', reason: explicitStop, read: false };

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
	// Nothing new to read, only something the agent has to look at itself.
	if (fresh.shown.length === 0) return checkReading(reading, again, brief);
	const second = await read?.(again, { ...brief, proposed: verdict.message });
	if (!second) return unread;
	// It may change its mind to yet another command. What that runs is held to the same.
	const left = await unseen(second.message, again.looked);
	return checkReading(
		second,
		{
			...again,
			looked: {
				shown: [...again.looked!.shown, ...left.shown],
				unclear: [
					...again.looked!.unclear,
					...left.unclear,
					...left.shown.map(({ command }) => ({ command, why: 'Nobody has read it yet.' })),
				],
			},
		},
		brief
	);
}

export const TURN_READING_SCHEMA: Record<string, unknown> = {
	type: 'object',
	additionalProperties: false,
	required: [
		'question',
		'open',
		'limits',
		'harm',
		'repairable',
		'parts',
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
		repairable: { type: 'boolean' },
		parts: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['does', 'effect', 'undo', 'words', 'condition', 'met'],
				properties: {
					does: { type: 'string' },
					effect: { type: 'string', enum: [...EFFECTS] },
					undo: { type: 'boolean' },
					words: { type: 'string' },
					condition: { type: 'string' },
					met: { type: 'string', enum: ['yes', 'first', 'no'] },
				},
			},
		},
		repeats: { type: 'boolean' },
		reason: { type: 'string' },
		outcome: { type: 'string', enum: ['send', 'done', 'person'] },
		needs: {
			type: 'string',
			enum: ['cannot be undone', 'missing fact', 'their choice', 'instructions', 'dead end', ''],
		},
		kind: { type: 'string', enum: [...DRIVE_KINDS] },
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
	const { outcome, kind, repeats } = value;
	if (outcome !== 'send' && outcome !== 'done' && outcome !== 'person') return null;
	if (typeof value.reason !== 'string') return null;
	const textIn = (from: Record<string, unknown>, key: string): string =>
		typeof from[key] === 'string' ? from[key] : '';
	const text = (key: string): string => textIn(value, key);
	const parts = Array.isArray(value.parts) ? value.parts.filter(isRecord) : [];
	// A message goes out for something. Without a word on what it does, nobody knows that.
	if (outcome === 'send' && parts.length === 0)
		parts.push({ does: text('message'), effect: 'unknown' });
	return {
		question: text('question'),
		open: text('open'),
		limits: text('limits'),
		harm: text('harm'),
		repairable: value.repairable === true,
		// What it does not say plainly, nobody knows.
		parts: parts.map((part) => ({
			does: textIn(part, 'does'),
			effect: EFFECTS.find((known) => known === part.effect) ?? 'unknown',
			undo: part.undo === true,
			words: textIn(part, 'words'),
			condition: textIn(part, 'condition'),
			met: part.met === 'yes' || part.met === 'first' ? part.met : 'no',
		})),
		repeats: repeats !== false,
		outcome,
		reason: value.reason,
		kind: DRIVE_KINDS.find((known) => known === kind) ?? 'answer',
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

const describeRepository = (repository: Repository | null): string =>
	!repository
		? 'None here, so nothing can be pushed.'
		: [
				`On branch ${repository.branch}.`,
				repository.main && `The main branch is ${repository.main}.`,
				!repository.remote && 'It has no remote, so nothing can be pushed.',
			]
				.filter(Boolean)
				.join(' ');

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
				...(turn.outcome?.length
					? { outcome: turn.outcome.map((words) => clip(words, MAX_REQUEST)) }
					: {}),
				instructions: turn.instructions,
				...(turn.profile ? { tends_to_decide: turn.profile } : {}),
				...(turn.memories ? { remembered_context: clip(turn.memories, 4000) } : {}),
				past_answers: turn.pastAnswers.slice(-20).map(({ question, answer, corrected }) => ({
					asked: flat(question).slice(0, 400),
					answered: flat(answer).slice(0, 400),
					...(corrected ? { corrected_you: true } : {}),
				})),
			},
			...(turn.tasks?.length ? { task: turn.tasks.map((task) => clip(task, MAX_REQUEST)) } : {}),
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
				...(turn.repository === undefined
					? {}
					: { repository: describeRepository(turn.repository) }),
				...(turn.workspace
					? {
							workspace: {
								...(turn.workspace.status ? { status: turn.workspace.status } : {}),
								...(turn.workspace.diffStat ? { diff_stat: turn.workspace.diffStat } : {}),
								...(turn.workspace.repoRules ? { repo_rules: turn.workspace.repoRules } : {}),
								...(turn.workspace.pr ? { pr: turn.workspace.pr } : {}),
							},
						}
					: {}),
				...(turn.stopped
					? {
							ended_this_turn_when_it_started: turn.stopped,
							so: 'It cannot be undone and was not covered then. It may have run in part.',
						}
					: {}),
				...(pending.notes.length > 0 ? { notes: pending.notes } : {}),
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
