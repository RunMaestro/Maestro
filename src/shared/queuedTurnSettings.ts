/** Pure captured turn configuration shared by host queue admission and the renderer. */
import type { AgentRecord, AITabRecord } from './maestro-lib/store/records';
import type { QueuedTurnSettingsWire, TurnOverrides } from './maestro-lib/client/types';
import { isAutoModel } from './autoModel';
import type { AutoRouteStamp } from './autoTurn';
import type { CodexCyberAccessProgram } from './codexCyberAccess';
import type { RunOnTarget } from './local-models/run-on';
import type { TierRouting } from './modelTiers';

/** The settings a tab overrides and an agent supplies, in that order. */
type TurnSettingFields = Pick<
	AITabRecord & AgentRecord,
	'customModel' | 'customEffort' | 'cyberAccessProgram'
>;

/**
 * The tab fields that codify a turn's configuration at send time.
 *
 * Spread this into the tab patch that marks the tab busy, so every send path
 * freezes the same values: the provider that owns the turn, and the model,
 * effort and Codex Cyber Access Program it runs under. Resolution order matches what the spawn call
 * actually passes to the agent (tab override, then agent override); a value
 * left undefined means the agent's own default applies, and consumers render
 * nothing rather than inventing a label.
 */
export function codifyTurnSettings<T extends string>(
	tab: TurnSettingFields | undefined,
	session: TurnSettingFields & { toolType: T }
) {
	return {
		turnProvider: session.toolType,
		turnModel: tab?.customModel ?? session.customModel,
		turnEffort: tab?.customEffort ?? session.customEffort,
		turnCyberAccessProgram: tab?.cyberAccessProgram ?? session.cyberAccessProgram,
		lastReportedModel: undefined,
	};
}

/**
 * Freeze the model, effort and Cyber Access Program onto a queued message at the moment it is
 * queued. Queuing IS the send from the user's point of view - they picked a
 * model, typed, and hit Enter - so the settings have to be captured here even
 * though the turn will not spawn until the queue drains, possibly several model
 * changes later.
 *
 * Every path that builds a QueuedItem should spread this in.
 */
export function captureQueuedTurnSettings<T extends string>(
	tab: TurnSettingFields | undefined,
	session: TurnSettingFields & { toolType: T }
) {
	const { turnModel, turnEffort, turnCyberAccessProgram } = codifyTurnSettings(tab, session);
	return {
		model: turnModel,
		effort: turnEffort,
		...(session.toolType === 'codex' && { cyberAccessProgram: turnCyberAccessProgram ?? null }),
	};
}

/**
 * The Cyber Access Program a queued message runs under. The field was added after the capture
 * itself, so an item can predate it: absent falls back to `live`, while `null` is a captured
 * "none was set" (Codex follows config.toml).
 */
export function queuedCyberAccessProgram(
	settings: Pick<QueuedTurnSettingsWire, 'cyberAccessProgram'> | undefined,
	live: CodexCyberAccessProgram | undefined
): CodexCyberAccessProgram | undefined {
	return settings?.cyberAccessProgram === undefined
		? live
		: (settings.cyberAccessProgram ?? undefined);
}

/** The part of a queued message's settings that decides where it runs. */
interface QueuedTurnPlace {
	runOn?: RunOnTarget;
	routing?: TierRouting;
	/** The model router's answer. It means nothing once the model is not Auto. */
	route?: AutoRouteStamp;
}

/**
 * A queued message's settings with a new place to run. A named model alone does not move it: the
 * launch replaces the model with the frozen source's, so a provider model picked for a message
 * frozen on a source needs `{ type: 'provider' }` here too. Auto reads its place from `routing`.
 */
export function withQueuedTurnTarget<T extends QueuedTurnPlace>(
	settings: T,
	target: RunOnTarget
): T {
	return {
		...settings,
		runOn: target,
		...(settings.routing ? { routing: { ...settings.routing, runOn: target } } : {}),
	};
}

/**
 * Lay an edit that came over the wire (`maestro-cli queue edit`, a mirror's Edit) onto the settings
 * the message froze. The wire's own fields replace the item's whole, so one left out is the
 * default. What the wire does not carry (provider, routing, the router's answer) stays, and so does
 * the model source unless the edit names a place.
 */
export function withWireTurnSettings<T extends QueuedTurnSettingsWire & QueuedTurnPlace>(
	current: T | undefined,
	edit: QueuedTurnSettingsWire & Pick<QueuedTurnPlace, 'runOn'>
): T {
	const { runOn, ...named } = edit;
	const next = {
		...current,
		model: undefined,
		effort: undefined,
		cyberAccessProgram: undefined,
		...named,
	} as T;
	return runOn ? withQueuedTurnTarget(next, runOn) : next;
}

/**
 * Lay a sender's own model, effort and Cyber Access Program onto the settings a message froze from
 * the host tab. A field the sender left out keeps the host's value (an edit's means the default:
 * {@link withWireTurnSettings}), and so does everything the wire does not carry.
 *
 * A named model takes the message off the host's model source, which would replace it. Two names do
 * not. The one the message already froze: a hosted agent's own model is shared, so its queued
 * messages send it back unpicked, and the wire cannot tell that from a pick. And Auto, which picks
 * its place from the frozen routing. Both stay where the host put them, so a message never moves to
 * a paid provider on a guess.
 */
export function withTurnOverrideSettings<T extends QueuedTurnSettingsWire & QueuedTurnPlace>(
	current: T,
	overrides: Pick<TurnOverrides, 'model' | 'effort' | 'cyberAccessProgram'>
): T {
	const { model, effort, cyberAccessProgram } = overrides;
	const next: T = {
		...current,
		...(model !== undefined ? { model } : {}),
		...(effort !== undefined ? { effort } : {}),
		...(cyberAccessProgram !== undefined ? { cyberAccessProgram } : {}),
	};
	if (model === undefined || model === current.model || isAutoModel(model)) return next;
	delete next.route;
	return withQueuedTurnTarget(next, { type: 'provider' });
}

/** The queued-item fields a sender's own chips (`TurnOverrides`, Federation) set. */
export interface QueuedTurnOverrideFields {
	turnSettings?: QueuedTurnSettingsWire;
	readOnlyMode?: boolean;
	/**
	 * The sender's read-only choice for this one message. Set only from `TurnOverrides`; when set,
	 * it decides read-only in place of the tab's own chip ({@link queuedItemRunsReadOnly}).
	 */
	turnReadOnly?: boolean;
	/**
	 * The sender's save to History choice for this one message. Copied onto the user log entry the
	 * dispatch writes, where the exit synopsis reads it in place of the tab's own chip.
	 */
	turnSaveToHistory?: boolean;
	/** The sender's Auto Drive wrote the message (`TurnOverrides.autoDrive`). */
	autoDrive?: boolean;
}

/**
 * Lay a sender's own tab chips (`TurnInput.overrides`, Federation) onto a queued item built from
 * the host tab, for that one message: the model, effort and Cyber Access Program replace the
 * captured ones ({@link withTurnOverrideSettings}, which also decides where it runs), and the
 * read-only and save to History choices replace the tab's own. The tab itself is never changed,
 * so other conductors and the host keep their chips.
 */
export function withQueuedTurnOverrides<T extends QueuedTurnOverrideFields>(
	item: T,
	overrides: TurnOverrides | undefined
): T {
	if (!overrides) return item;
	const next: T = { ...item };
	if (
		overrides.model !== undefined ||
		overrides.effort !== undefined ||
		overrides.cyberAccessProgram !== undefined
	) {
		next.turnSettings = withTurnOverrideSettings(item.turnSettings ?? {}, overrides);
	}
	if (overrides.readOnly !== undefined) {
		next.turnReadOnly = overrides.readOnly;
		next.readOnlyMode = overrides.readOnly;
	}
	if (overrides.saveToHistory !== undefined) next.turnSaveToHistory = overrides.saveToHistory;
	if (overrides.autoDrive) next.autoDrive = true;
	return next;
}

/**
 * Whether a queued item runs read-only when it is dispatched. A sender's own choice
 * (`turnReadOnly`) decides when present; otherwise the item's flag or the target tab's current
 * read-only setting does. Every dispatch path, and the main process's check of a dispatch, asks
 * this one rule, so they cannot disagree.
 */
export function queuedItemRunsReadOnly(
	item: Pick<QueuedTurnOverrideFields, 'readOnlyMode' | 'turnReadOnly'> | undefined,
	tab: { readOnlyMode?: boolean; permissionMode?: string } | undefined
): boolean {
	if (typeof item?.turnReadOnly === 'boolean') return item.turnReadOnly;
	return (
		item?.readOnlyMode === true || tab?.readOnlyMode === true || tab?.permissionMode === 'readonly'
	);
}

/**
 * The choices a queued item froze when it was queued, as per-turn overrides for a host
 * (`TurnInput.overrides`): its model, effort and Cyber Access Program, its read-only choice (by
 * {@link queuedItemRunsReadOnly}, sent only for a sender's own choice or a read-only freeze), and its save to History
 * choice. The inverse of {@link withQueuedTurnOverrides}. Undefined when it froze none, so the
 * host tab's own chips decide, as a local drain falls back to the tab's.
 */
export function queuedTurnOverrides(
	item: Pick<
		QueuedTurnOverrideFields,
		'turnSettings' | 'readOnlyMode' | 'turnReadOnly' | 'turnSaveToHistory' | 'autoDrive'
	>
): TurnOverrides | undefined {
	// A sender's own choice either way, or read-only frozen at queue time. `readOnlyMode: false` is
	// no choice: the tab's read-only state still decides, as `queuedItemRunsReadOnly()` lets it for
	// a local drain, so it can only lock the turn further (CodeRabbit on #2171).
	const choseReadOnly = typeof item.turnReadOnly === 'boolean' || item.readOnlyMode === true;
	const overrides: TurnOverrides = {
		...(item.turnSettings?.model ? { model: item.turnSettings.model } : {}),
		...(item.turnSettings?.effort ? { effort: item.turnSettings.effort } : {}),
		...(item.turnSettings?.cyberAccessProgram
			? { cyberAccessProgram: item.turnSettings.cyberAccessProgram }
			: {}),
		...(choseReadOnly ? { readOnly: queuedItemRunsReadOnly(item, undefined) } : {}),
		...(typeof item.turnSaveToHistory === 'boolean'
			? { saveToHistory: item.turnSaveToHistory }
			: {}),
		...(item.autoDrive ? { autoDrive: true as const } : {}),
	};
	return Object.keys(overrides).length > 0 ? overrides : undefined;
}
