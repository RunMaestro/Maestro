/**
 * A message waiting on a host with no desktop: its shape in memory and in `waiting-turns-store.ts`.
 *
 * Apart from `turns.ts` so the desktop can read what a headless host left waiting
 * (`waiting-turns-handover.ts`) without loading the turn service.
 */

import { parseRunOnTarget, type RunOnTarget } from '../../local-models/run-on';
import {
	normalizeTurnOverrides,
	parseQueuedTurnSettings,
	type QueuedTurnSettingsWire,
	type TurnOverrides,
} from '../client/types';
import { parseConsultChain, type ConsultChain } from '../../consultBudget';
import { isRecord } from '../../typeGuards';
import type { QueueItem } from '../turns/queue';

/** One queued message, as the runtime holds it. */
export interface TurnItem extends QueueItem {
	text: string;
	/**
	 * The images it carries, in attachment order: refs into the host's image store once admitted
	 * (`admitTurnImages`) and kept (`RuntimeTurnsOptions.images`), never the bytes.
	 */
	images?: string[];
	/** The decoded bytes of `images` together, recorded at admission, for a merge's bounds. */
	imageBytes?: number;
	queuedAt: number;
	/** The settings at the moment it was queued (a model change before it runs must not relabel it). */
	turnSettings: QueuedTurnSettingsWire & { runOn?: RunOnTarget };
	/**
	 * The provider captured when queued. Later agent edits cannot reroute this message.
	 */
	settingsProvider: string;
	/** The machine the person sent it from, for the History entry (`TurnInput.originHost`). */
	originHost?: string;
	/**
	 * The sender's own tab choices for this turn (`TurnInput.overrides`). Model and effort are
	 * already folded into `turnSettings` and read-only into `readOnly`; the item keeps the rest
	 * (the read-only chip that stands in for the tab's, save to History) until it runs. Never
	 * written to the tab record.
	 */
	overrides?: TurnOverrides;
	/** Agent-only text ahead of `text` when it runs (`TurnInput.agentContext`). */
	agentContext?: string;
	/** Agent-only notes behind `text` when it runs (`TurnInput.agentNotes`). */
	agentNotes?: string;
	/**
	 * The id its transcript entry takes (`TurnInput.entryId`). When the tab already holds that entry
	 * (a resend of a message the host wrote down before its turn died), no second one is written.
	 */
	entryId?: string;
	/** Decision id when Pianola sent this turn automatically (`LogEntryRecord.byPianola`). */
	byPianola?: string;
	/** No person typed it (`TurnInput.automated`): it runs without the agent's Nudge Message. */
	automated?: true;
	/** The consult chain it was dispatched in (`TurnInput.consultChain`), for the turn's environment. */
	consultChain?: ConsultChain;
	/** Its turn began and failed on a provider error, and an automatic retry put it back to run again. */
	resend?: true;
}

/** A message read back from `waiting-turns-store.ts`, or undefined when it is not one. */
export function parseSavedItem(raw: Record<string, unknown>): TurnItem | undefined {
	const { id, tabId, text, queuedAt } = raw;
	if (typeof id !== 'string' || !id || typeof tabId !== 'string' || typeof text !== 'string') {
		return undefined;
	}
	const images = Array.isArray(raw.images)
		? raw.images.filter((image): image is string => typeof image === 'string')
		: [];
	const string = (key: 'originHost' | 'agentContext' | 'agentNotes' | 'entryId' | 'byPianola') =>
		typeof raw[key] === 'string' && raw[key] ? { [key]: raw[key] as string } : {};
	const overrides = normalizeTurnOverrides(raw.overrides);
	const consultChain = parseConsultChain(raw.consultChain);
	// Where it was to run is not a wire field, so the wire parser leaves it out. A row that names a
	// place nobody can read is held: running it anywhere else would be a guess, at the user's cost.
	const savedRunOn = isRecord(raw.turnSettings) ? raw.turnSettings.runOn : undefined;
	const runOn = savedRunOn === undefined ? undefined : parseRunOnTarget(savedRunOn);
	return {
		id,
		tabId,
		text,
		queuedAt: typeof queuedAt === 'number' ? queuedAt : 0,
		turnSettings: {
			...parseQueuedTurnSettings(raw.turnSettings),
			...(runOn?.ok ? { runOn: runOn.target } : {}),
		},
		settingsProvider: typeof raw.settingsProvider === 'string' ? raw.settingsProvider : '',
		readOnly: raw.readOnly === true,
		...(raw.paused === true || runOn?.ok === false ? { paused: true } : {}),
		...(raw.forceParallel === true ? { forceParallel: true } : {}),
		...(images.length > 0
			? { images, imageBytes: typeof raw.imageBytes === 'number' ? raw.imageBytes : 0 }
			: {}),
		...(overrides ? { overrides } : {}),
		...string('originHost'),
		...string('agentContext'),
		...string('agentNotes'),
		...string('entryId'),
		...string('byPianola'),
		...(raw.automated === true ? { automated: true } : {}),
		...(consultChain ? { consultChain } : {}),
		...(raw.resend === true ? { resend: true } : {}),
	};
}
