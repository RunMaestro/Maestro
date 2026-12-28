/**
 * A desktop agent's execution queue as a reader outside the renderer sees it: `maestro-cli queue
 * list`, a Federation client's queue read (`list_queue`), and the `queue_changed` frame the
 * desktop sends a client when the queue changes (`desktopQueueChanges()`). One shape and one
 * mapping, so every reader gets the same fields.
 */

import { canonicalJson } from './canonicalJson';
import type { MentionRouting } from './crossAgentContext';
import type { QueueExit, QueuedTurnSettingsWire } from './maestro-lib/client/types';
import { boundTranslationHoldReason } from './maestro-lib/translation/limitations';

/**
 * A single queued item, mirrored from the renderer's executionQueue. Tracks the renderer
 * QueuedItem shape.
 */
export interface QueuedItemSnapshot {
	id: string;
	timestamp: number;
	tabId: string;
	type: 'message' | 'command';
	text?: string;
	command?: string;
	commandArgs?: string;
	tabName?: string;
	paused?: boolean;
	/**
	 * Held until the tab's context translation to `provider` is reviewed: `reason` is why. Review
	 * it with `maestro-cli tab translate <tab-id>` (or the card's Review Translation button).
	 * `unsupported`: nothing converts it, so `tab translate <tab-id> --continue` picks a fallback.
	 */
	translationHold?: { provider: string; reason: string; unsupported?: true };
	/** Whether the item runs read-only when it is dispatched (`queuedItemRunsReadOnly()`). */
	readOnly?: boolean;
	/** `'sender'`: `readOnly` is the sender's own choice (`turnReadOnly`), not the tab's. */
	readOnlyChoice?: 'sender';
	/** The sender's save to History choice for this one message (`turnSaveToHistory`). */
	saveToHistory?: boolean;
	/** Auto Drive wrote it, not the user (`shared/autoDrive.ts`). */
	autoDrive?: boolean;
	/**
	 * Always false from a desktop: its queue starts a tab's next message in the moment the turn
	 * before ends, so no message waits for its tab alone (`QueuedTurn.handOver`, U6).
	 */
	handOver?: false;
	/** The `@mention` routing picked for this item (strip or `dispatch --routing`). */
	mentionRouting?: MentionRouting;
	/** Model and effort captured when it was queued. */
	turnSettings?: QueuedTurnSettingsWire;
	/**
	 * The images it was queued with: store refs from the renderer; data URLs on the wire when the
	 * client asked for them (`list_queue` `inlineImages`), and left out otherwise.
	 */
	images?: string[];
	/** The computer it was sent from, when a Federation client sent it (`TurnInput.originHost`). */
	originHost?: string;
}

/** The fields of a queued item the snapshot reads (the renderer's `QueuedItem`, or its stored copy). */
export type QueuedItemSource = Pick<QueuedItemSnapshot, 'id' | 'timestamp' | 'tabId' | 'type'> &
	Partial<Omit<QueuedItemSnapshot, 'id' | 'timestamp' | 'tabId' | 'type'>> & {
		/** The sender's own read-only choice (`turnReadOnly`), when it made one. */
		turnReadOnly?: boolean;
	};

/** One queued item as a snapshot: only the fields it has, images as held (store refs). */
export function toQueuedItemSnapshot(item: QueuedItemSource): QueuedItemSnapshot {
	return {
		id: item.id,
		timestamp: item.timestamp,
		tabId: item.tabId,
		type: item.type,
		...(item.text !== undefined ? { text: item.text } : {}),
		...(item.command !== undefined ? { command: item.command } : {}),
		...(item.commandArgs !== undefined ? { commandArgs: item.commandArgs } : {}),
		...(item.tabName !== undefined ? { tabName: item.tabName } : {}),
		...(item.paused !== undefined ? { paused: item.paused } : {}),
		...(item.translationHold
			? {
					translationHold: {
						provider: item.translationHold.provider,
						reason: boundTranslationHoldReason(item.translationHold.reason),
						...(item.translationHold.unsupported ? { unsupported: true as const } : {}),
					},
				}
			: {}),
		// The sender's own choice, either way: it stands over the tab's read-only after a Move Back.
		...(typeof item.turnReadOnly === 'boolean'
			? { readOnly: item.turnReadOnly, readOnlyChoice: 'sender' as const }
			: {}),
		...(item.autoDrive ? { autoDrive: true } : {}),
		handOver: false,
		...(item.mentionRouting ? { mentionRouting: item.mentionRouting } : {}),
		// A client's hosted queued card draws the model and effort it runs with.
		...(item.turnSettings ? { turnSettings: item.turnSettings } : {}),
		// Store refs as held: main inlines them only for a client that asks.
		...(item.images?.length ? { images: item.images } : {}),
		...(item.originHost ? { originHost: item.originHost } : {}),
	};
}

/** The fields of a stored agent `desktopQueueChanges()` reads. */
export interface QueueDiffAgent {
	id: string;
	/** `crossAgentMention`: a Pianola dispatch of a mention runs it with no card (see below). */
	executionQueue?: ReadonlyArray<QueuedItemSource & { crossAgentMention?: unknown }>;
	aiTabs?: ReadonlyArray<{ logs?: ReadonlyArray<{ source?: string; queuedItemId?: string }> }>;
	orphanedThinkingTabs?: ReadonlyArray<{
		logs?: ReadonlyArray<{ source?: string; queuedItemId?: string }>;
	}>;
	/**
	 * Tabs held out of the tab bar by a snooze: an AI tab (`type: 'ai'`), or each AI pane of a
	 * snoozed group. A message that started on a tab snoozed since still has its card there.
	 */
	snoozedTabs?: ReadonlyArray<{
		type?: string;
		tab?: { logs?: ReadonlyArray<{ source?: string; queuedItemId?: string }> };
		members?: ReadonlyArray<{
			type?: string;
			tab?: { logs?: ReadonlyArray<{ source?: string; queuedItemId?: string }> };
		}>;
	}>;
}

/** One agent's queue after a write, and how each item the write took out of it left. */
export interface DesktopQueueChange {
	agentId: string;
	items: QueuedItemSnapshot[];
	exits: QueueExit[];
	/**
	 * An item left with no exit this write can prove (see `desktopQueueChanges()`): the frame must
	 * not claim `namesExits`, so a client counts a gap and judges what waits by the tab instead.
	 */
	unnamedExit: boolean;
}

function wroteCardFor(agent: QueueDiffAgent, itemId: string): boolean {
	const holds = (tab: { logs?: ReadonlyArray<{ source?: string; queuedItemId?: string }> }) =>
		tab.logs?.some((log) => log.source === 'user' && log.queuedItemId === itemId) ?? false;
	// A snoozed AI tab, or an AI pane of a snoozed group, the same tab the drain wrote the card on.
	const snoozed = (agent.snoozedTabs ?? []).flatMap((entry) =>
		entry.type === 'group' ? (entry.members ?? []) : [entry]
	);
	return (
		(agent.aiTabs ?? []).some(holds) ||
		(agent.orphanedThinkingTabs ?? []).some(holds) ||
		snoozed.some((entry) => entry.type === 'ai' && !!entry.tab && holds(entry.tab))
	);
}

/**
 * How the desktop's queues changed between two writes of its agents, so the desktop names how each
 * item leaves its queue as a headless host does (`queue_changed` with `exit` and `namesExits`).
 *
 * A message that left the queue STARTED when the write holds its card, the user entry the desktop
 * writes for it as it runs, stamped with its id (`markTabRunningQueuedItem()`); one that left with
 * no card was REMOVED. A dispatch writes the card in the same update that takes the item out, so
 * both land in one write. An item whose start writes no card has no exit this write can prove: a
 * command, and a message with a mention a Pianola dispatch runs (`applyQueuedItemDispatch(...,
 * false)`; naming its start a removal would drop the consult of a turn that ran). Such a change is
 * `unnamedExit`, and its frame does not claim to name every exit. A message that joined and left
 * between two writes is in neither: a client that never saw it waiting judges it by its own entry
 * (`fireHostStartedMentions()`). An agent that is gone is not listed (its removal says so).
 */
export function desktopQueueChanges(
	previous: readonly QueueDiffAgent[],
	next: readonly QueueDiffAgent[]
): DesktopQueueChange[] {
	const before = new Map(previous.map((agent) => [agent.id, agent]));
	const changes: DesktopQueueChange[] = [];
	for (const agent of next) {
		const items = (agent.executionQueue ?? []).map(toQueuedItemSnapshot);
		const had = before.get(agent.id)?.executionQueue ?? [];
		if (canonicalJson(had.map(toQueuedItemSnapshot)) === canonicalJson(items)) continue;
		const still = new Set(items.map((item) => item.id));
		const exits: QueueExit[] = [];
		let unnamedExit = false;
		for (const item of had) {
			if (still.has(item.id)) continue;
			if (item.type === 'message' && wroteCardFor(agent, item.id)) {
				exits.push({ itemId: item.id, exit: 'started' });
			} else if (item.type === 'message' && !item.crossAgentMention) {
				exits.push({ itemId: item.id, exit: 'removed' });
			} else {
				unnamedExit = true;
			}
		}
		changes.push({ agentId: agent.id, items, exits, unnamedExit });
	}
	return changes;
}

/**
 * The upgrade-URL query parameter (`?queueChanges=1`) a Federation client sends when it reads a
 * desktop host's queue CHANGES (M28): each `queue_changed` frame then carries only the waiting
 * ids in order and the items new or changed since the agent's last frame, with their images
 * (`QueueChangesFrame`). A client that does not send it (an older build) gets every frame whole,
 * images and all, as before M26, so it never meets a field it does not know.
 */
export const QUEUE_CHANGES_QUERY_PARAM = 'queueChanges';

/**
 * The change part of a desktop host's `queue_changed` frame for a client that reads changes. `seq`
 * numbers the agent's frames; `base` is the `seq` of the frame (or the `list_queue` answer, its
 * `queueSeq`) this one changes. A client holding that list applies `order` (every waiting item id,
 * in order) over it with `changed` (the items new or changed since `base`, images inlined); any
 * other client reads the queue whole instead.
 */
export interface QueueChangesFrame {
	seq: number;
	base: number;
	order: string[];
	changed: QueuedItemSnapshot[];
}
