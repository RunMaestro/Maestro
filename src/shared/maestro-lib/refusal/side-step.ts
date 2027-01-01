/**
 * A message the model refused, asked again on a Refusal model: whether this
 * turn's refusal can be side-stepped, what is sent, and what the transcript holds
 * afterwards. The retry engine (`resilience/retry-engine.ts`) runs the steps; the
 * host reads the tab and deletes the exchange from the provider's session.
 *
 * The message is asked again with per-turn settings. Whether the tab then stays on the
 * Refusal model is the host's decision, and the pill says so (`tabStays`). A Refusal
 * model can refuse too: its turn carries the {@link RefusalChain}, and the next model
 * gets it.
 */

import { REFUSAL_LOG_CONTEXT, type ModelRefusal } from '../../modelRefusal';
import type { ModelMapSlot } from '../../local-models/model-map';
import {
	refusalContextMisfit,
	refusalExcerptBudget,
	withModelAsked,
	type RefusalChain,
	type RefusalPlanProblem,
} from '../../refusalSideStep';
import {
	selectRelevantContext,
	type ContextMessage,
	type RelevantContext,
} from '../../relevantContext';
import { isUserTurnStart, runningTurnMessageIndex } from '../agents/rules';
import type { LogEntryRecord } from '../store/transcript';

/** What the transcript pill says. */
export interface RefusalSideStepPill {
	/** The model that refused, when it is known. */
	fromModel?: string;
	/** What the message was asked again on, in words. */
	toModel: string;
	/** The provider's refusal category and explanation, when it sent them. */
	category?: string;
	explanation?: string;
	/**
	 * Set when only part of the conversation went with the message
	 * (`shared/relevantContext.ts`), in a session of its own. Counts of messages.
	 */
	excerpt?: { included: number; omitted: number; redacted: boolean };
	/** The tab stays on `toModel` for the messages after this one. */
	tabStays?: boolean;
}

/** What this module reads of a transcript entry. A host's own entry carries more. */
export interface SideStepEntry {
	id: string;
	source: string;
	text: string;
	steered?: boolean;
	steerState?: LogEntryRecord['steerState'];
	turnEnded?: boolean;
	turnEndedAt?: number;
	queuedItemId?: string;
	sentFrom?: string;
	aiCommand?: { command: string };
	metadata?: { crossAgent?: unknown };
	refusalSideStep?: RefusalSideStepPill;
}

/** What this module reads of a queued message. */
export interface SideStepItem {
	id: string;
	text?: string;
	command?: string;
	refusalReask?: boolean;
	agentContext?: string;
	originHost?: string;
	turnSettings?: unknown;
}

/** One refused message, and how one Refusal model is asked it. */
export interface RefusalSideStep<Settings = unknown> {
	/** The refused message's entry in the tab. */
	messageId: string;
	/** Its id in the provider's session, when the provider named it. */
	providerMessageId?: string;
	/** The Refusal model that is asked. */
	slot: ModelMapSlot;
	/** What the message runs on this time. */
	settings: Settings;
	/** The models asked so far, this one included. */
	chain: RefusalChain;
	/** The refused turn ran in a session of its own, so the tab's session never saw it. */
	detached?: boolean;
	/** The transcript pill's content. */
	pill: RefusalSideStepPill;
	/**
	 * Only the relevant part of the conversation goes, ahead of the message, in a
	 * provider session of its own. Absent when the tab's whole session is resumed.
	 */
	excerpt?: string;
}

/** The Refusal models a message can go to, best first. */
export type RefusalSteps<Settings = unknown> = readonly [
	RefusalSideStep<Settings>,
	...RefusalSideStep<Settings>[],
];

export type RefusalSideStepDecision<Item extends SideStepItem = SideStepItem> =
	/**
	 * Not this feature's turn: it is off, or the turn is not one Maestro can ask
	 * again. `reason` is for the System Log; the user is told nothing.
	 */
	| { kind: 'ignore'; reason: string }
	/** The user turned it on and it cannot work here. `message` says why. */
	| { kind: 'blocked'; message: string }
	/**
	 * `item` is the refused message to send again; `rebuilt` when the transcript supplied
	 * it. `steps` are the models to try, in order: the first that answers takes it.
	 */
	| {
			kind: 'go';
			steps: RefusalSteps<NonNullable<Item['turnSettings']>>;
			item: Item;
			rebuilt: boolean;
	  };

/** One Refusal model, as a tab's next turn would run on it. */
export interface RefusalReaskModel<Settings = unknown> {
	slot: ModelMapSlot;
	settings: Settings;
	/** What the pill and the dialog call it. */
	toModel: string;
	/** Its context window in tokens; zero when unknown. */
	window: number;
}

/** The Refusal models a tab's turn can be asked again on, best first. */
export type RefusalReaskPlan<Settings = unknown> =
	| {
			ok: true;
			models: readonly [RefusalReaskModel<Settings>, ...RefusalReaskModel<Settings>[]];
			/** The models asked before these. */
			chain: RefusalChain;
	  }
	| RefusalPlanProblem;

/** The refused message, taken out of the tab. */
export type RefusedExchangeRemoval<Entry extends SideStepEntry = SideStepEntry> =
	/**
	 * `message` holds what was steered into its turn too. `steeredText` is that part,
	 * for the queue item, which holds only what was sent first.
	 */
	{ ok: true; message: Entry; steeredText?: string } | { ok: false; error: string };

/** The refused turn as its host sees it, with what only the host can work out. */
export interface RefusedTurn<Item extends SideStepItem, Entry extends SideStepEntry> {
	/** For the log. */
	where: Record<string, string>;
	logs: readonly Entry[];
	/** The host's record of the tab's last send. */
	sent: Item | undefined;
	/** The model the turn ran on, when the provider does not name the one that refused. */
	model?: string;
	/** The refused turn already asked a Refusal model: which ones, and for what. */
	chain?: RefusalChain;
	/** The refused turn ran in a provider session of its own. */
	detached?: boolean;
	/** The user chose to send only the relevant part every time. */
	relevantOnly: boolean;
	/** What the turn is asked again on. `reportedModel` is the model that refused. */
	plan(reportedModel: string | undefined): RefusalReaskPlan<NonNullable<Item['turnSettings']>>;
	/** How full the tab's session is. */
	contextUsage(): Parameters<typeof refusalContextMisfit>[0];
	/** A queue item for a message this host has no record of sending. */
	buildItem(message: Entry): Item;
	/** Whether the entry is part of an agent's answer. */
	isAnswer(entry: Entry): boolean;
	/** The model as the user knows it. */
	modelName(model: string): string;
	/** The host's log: a window's own logger is not the library's. */
	log: { info(message: string, context?: string, data?: unknown): void };
}

const ignore = (reason: string): { kind: 'ignore'; reason: string } => ({ kind: 'ignore', reason });

/**
 * The part of a conversation the Refusal model needs for `focus`, without
 * secrets. Messages only: tool output and thinking stay behind.
 */
export function excerptForReask<Entry extends SideStepEntry>(
	logs: readonly Entry[],
	focus: string,
	window: number,
	isAnswer: (entry: Entry) => boolean
): RelevantContext {
	const messages = logs.flatMap((entry): ContextMessage[] => {
		if (entry.source === 'user') return [{ role: 'user', text: entry.text }];
		return isAnswer(entry) ? [{ role: 'agent', text: entry.text }] : [];
	});
	return selectRelevantContext(messages, { focus, budgetTokens: refusalExcerptBudget(window) });
}

/** Whether `entry` is the transcript's record of the dispatched `item`. */
function isEntryOfItem(entry: SideStepEntry, item: SideStepItem): boolean {
	if (entry.queuedItemId) return entry.queuedItemId === item.id;
	// A direct send's entry names no item. A command's entry holds its expanded prompt.
	if (entry.aiCommand && entry.aiCommand.command === item.command) return true;
	return entry.text.trim() === (item.text ?? '').trim();
}

/** Why a refusal stands when its turn holds something the re-ask cannot carry. */
export const REFUSED_TURN_NOT_ALONE =
	'Other messages arrived during the turn, and they would be deleted with it.';

/** `text` with what was steered into its turn after it, as one message. */
export function withSteeredText(text: string | undefined, steeredText: string): string {
	return [text, steeredText].filter(Boolean).join('\n\n');
}

/**
 * The refused message at `index` with the messages steered into its turn folded in, so
 * one message asks for all of it. The whole turn leaves the conversation, so undefined
 * when that would delete something the message cannot hold: a consulted agent's reply,
 * or a steer the agent runs as a turn of its own.
 */
export function foldSteersIntoRefused<Entry extends SideStepEntry>(
	logs: readonly Entry[],
	index: number
): { message: Entry; steeredText?: string } | undefined {
	const message = logs[index];
	const reply = logs.slice(index + 1);
	if (reply.some((entry) => entry.metadata?.crossAgent || isUserTurnStart(entry))) return undefined;
	const steeredText = reply
		.filter((entry) => entry.source === 'user')
		.map((entry) => entry.text)
		.join('\n\n');
	if (!steeredText) return { message };
	return {
		// No longer the command alone, so it is drawn and sent as the text it expanded to.
		message: {
			...message,
			text: withSteeredText(message.text, steeredText),
			aiCommand: undefined,
		},
		steeredText,
	};
}

/**
 * The refused message as a queue item, read from the tab's transcript. The record of
 * a send lives in the window that sent it, and only the window that owns the agent
 * acts on a refusal: a message sent from a browser, or before a reload, has none here.
 *
 * Undefined when the message at `index` may not be the refused one. A message that
 * only consults another agent starts no turn, so one written while an earlier turn
 * still ran is the newest message without being the refused one.
 */
function itemFromTranscript<Item extends SideStepItem, Entry extends SideStepEntry>(
	{ logs, buildItem }: Pick<RefusedTurn<Item, Entry>, 'logs' | 'buildItem'>,
	index: number,
	message: Entry
): Item | undefined {
	if (message.steered) return undefined;
	const earlier = logs.slice(0, index);
	const previous = earlier.map((entry) => isUserTurnStart(entry)).lastIndexOf(true);
	if (previous !== -1 && !earlier.slice(previous).some((entry) => entry.turnEnded)) {
		return undefined;
	}
	const item = buildItem(message);
	const reasked = logs.slice(index + 1).some((entry) => entry.refusalSideStep);
	return {
		...item,
		...(message.queuedItemId ? { id: message.queuedItemId } : {}),
		originHost: message.sentFrom,
		...(reasked ? { refusalReask: true } : {}),
	};
}

/**
 * Whether the turn that was just refused on this tab is asked again. `sent` is this
 * host's record of the tab's last send; without one that matches the tab's newest
 * message, the message is read from the transcript. Only the tab's newest message
 * qualifies. What was steered into its turn is asked again with it; a consulted
 * agent's reply cannot be, and would be deleted with the refusal, so that refusal stands.
 *
 * A re-ask resumes the whole conversation when it fits that Refusal model's window,
 * and carries only the relevant part when it does not, or when the user chose that
 * for every side-step.
 */
export function decideRefusalSideStep<Item extends SideStepItem, Entry extends SideStepEntry>(
	turn: RefusedTurn<Item, Entry>,
	refusal: ModelRefusal
): RefusalSideStepDecision<Item> {
	const { logs, sent } = turn;
	const index = runningTurnMessageIndex(logs);
	const message = index === -1 ? undefined : logs[index];
	const folded = message && foldSteersIntoRefused(logs, index);
	// A command's item has no text to add a steer to; the transcript holds its expanded prompt.
	const sentHolds = !(folded?.steeredText && sent?.command);
	const recorded = message && sent && sentHolds && isEntryOfItem(message, sent) ? sent : undefined;
	const item = recorded ?? (message && itemFromTranscript(turn, index, message));
	if (!message || !item) {
		return {
			kind: 'blocked',
			message: 'Maestro could not tell which message was refused. Send it again to retry.',
		};
	}
	if (item.refusalReask && !turn.chain) return ignore('The Refusal model refused the message too');
	if (!folded) return { kind: 'blocked', message: REFUSED_TURN_NOT_ALONE };

	const plan = turn.plan(refusal.model);
	// Every other Refusal model had its turn, so the last one's refusal stands as written.
	if (!plan.ok && turn.chain) return ignore(plan.message);
	if (!plan.ok) return { kind: 'blocked', message: plan.message };
	const chain: RefusalChain =
		turn.chain || item.agentContext === undefined
			? plan.chain
			: { ...plan.chain, ownContext: item.agentContext };

	const fromModel = refusal.model ?? turn.model;
	const stepOn = (
		model: RefusalReaskModel<NonNullable<Item['turnSettings']>>
	): RefusalSideStep<NonNullable<Item['turnSettings']>> => {
		// A resumed session too large for the window compacts on every request and never answers.
		const misfit = refusalContextMisfit(turn.contextUsage(), model.window);
		const excerpt =
			misfit || turn.relevantOnly || chain.relevantOnly
				? excerptForReask(logs.slice(0, index), folded.message.text, model.window, turn.isAnswer)
				: undefined;
		turn.log.info(
			excerpt ? 'Asking with the relevant part' : 'Asking with the whole conversation',
			REFUSAL_LOG_CONTEXT,
			{
				...turn.where,
				to: model.toModel,
				window: model.window,
				...(excerpt
					? {
							why: misfit ?? 'Chosen in Settings',
							included: excerpt.included,
							omitted: excerpt.omitted,
							redacted: excerpt.redacted,
							tokens: excerpt.tokens,
						}
					: {}),
			}
		);
		return {
			messageId: message.id,
			providerMessageId: refusal.userMessageId,
			slot: model.slot,
			settings: model.settings,
			chain: withModelAsked(chain, model.slot),
			...(turn.detached ? { detached: true } : {}),
			...(excerpt ? { excerpt: excerpt.text } : {}),
			pill: {
				...(fromModel ? { fromModel: turn.modelName(fromModel) } : {}),
				toModel: model.toModel,
				...(refusal.category ? { category: refusal.category } : {}),
				...(refusal.explanation ? { explanation: refusal.explanation } : {}),
				...(excerpt
					? {
							excerpt: {
								included: excerpt.included,
								omitted: excerpt.omitted,
								redacted: excerpt.redacted,
							},
						}
					: {}),
			},
		};
	};

	const [first, ...rest] = plan.models;
	return { kind: 'go', item, rebuilt: !recorded, steps: [stepOn(first), ...rest.map(stepOn)] };
}

/**
 * What the transcript says when a refusal stands. The provider's explanation goes
 * along: for a cyber refusal it names the Cyber Verification Program.
 */
export function refusalStandsText(reason: string, explanation?: string): string {
	return [`Refusal not side-stepped: ${reason}`, explanation].filter(Boolean).join('\n\n');
}

/**
 * The entries that put the person's message back, under a new id: the old one is on
 * the tab's list of deleted entries, which every client of the tab hides.
 *
 * With `reask`, the message is the entry of that queue item and the pill follows
 * it. Both carry the item's id, so a send that never starts takes both back out.
 */
export function restoredMessageEntries<Entry extends SideStepEntry>(
	message: Entry,
	host: { newId(): string; now(): number },
	reask?: { itemId: string; pill: RefusalSideStepPill }
): {
	message: Omit<Entry, 'turnEnded' | 'turnEndedAt' | 'queuedItemId'> & { queuedItemId?: string };
	pill: (SideStepEntry & { source: 'system'; timestamp: number }) | null;
} {
	const { turnEnded: _ended, turnEndedAt: _endedAt, queuedItemId: _item, ...entry } = message;
	return {
		message: {
			...entry,
			id: host.newId(),
			...(reask ? { queuedItemId: reask.itemId } : {}),
		},
		pill: reask
			? {
					id: host.newId(),
					timestamp: host.now(),
					source: 'system',
					// Plain-text fallback, and what cross-tab search matches on.
					text:
						`Refused by ${reask.pill.fromModel ?? 'the model'}. Asked ${reask.pill.toModel} instead.` +
						(reask.pill.tabStays ? ' This tab stays on it.' : ''),
					queuedItemId: reask.itemId,
					refusalSideStep: reask.pill,
				}
			: null,
	};
}
