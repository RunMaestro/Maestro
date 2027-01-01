/**
 * Provider-normalized model tiers and effort levels.
 *
 * Maestro speaks one vocabulary for "how much horsepower does this turn need":
 * `low | medium | high`, for both the model TIER and the EFFORT level. Every
 * provider spells those differently (or not at all), so this module is the one
 * place that translates. An Auto Run document says `tier="high"`; what actually
 * reaches the command line depends on which agent is running it.
 *
 * Two separate axes, deliberately:
 *
 * - **Tier** picks WHICH model. Only meaningful where we can name a model with
 *   confidence, which is fewer providers than you would hope (see below).
 * - **Effort** picks how hard that model thinks. Orthogonal: a low-tier model
 *   at high effort is a perfectly sensible request.
 *
 * The ladder rule for effort: `low` is the FLOOR of the provider's ladder,
 * `high` is the CEILING, `medium` is the middle rung. That is why the mapping
 * is not the identity even where the provider happens to use the same three
 * words. Claude's ladder runs `low, medium, high, xhigh, max`, so Maestro's
 * `high` means `max` (the actual ceiling) and Maestro's `medium` means `high`
 * (the actual middle). Codex's ceiling is `xhigh`, the top rung every one of
 * its models accepts. The tables below
 * are written out per provider rather than computed from an index so the
 * resolution is auditable by reading it - a surprising row should be obvious
 * here rather than discovered at runtime.
 *
 * Unmapped is a first-class answer. `undefined` means "we have no opinion for
 * this provider, use the agent's own configured default", and callers surface
 * that as a visible warning rather than a silent substitution. Quietly running
 * a deep-planning task on whatever the default model is - when the document
 * asked for the top tier - is the failure this module exists to prevent.
 */

import type { ToolType } from './types';
import { FALLBACK_CONTEXT_WINDOW, getModelContextWindowOverride } from './agentConstants';
import { getEffortRejection, type EffortRejection } from './effortRejection';
import { splitAntigravityModelEffort } from './antigravityModels';

/** The one vocabulary: model tier and effort level both use these three rungs. */
export const TIER_LEVELS = ['low', 'medium', 'high'] as const;

/** Which model to use. Resolved per provider by {@link resolveTierModel}. */
export type ModelTier = (typeof TIER_LEVELS)[number];

/** How hard the model should think. Resolved by {@link resolveEffortLevel}. */
export type EffortLevel = (typeof TIER_LEVELS)[number];

/** Narrow an unknown value to a tier/effort rung, or `undefined` if it isn't one. */
export function asTierLevel(value: unknown): ModelTier | undefined {
	return TIER_LEVELS.includes(value as ModelTier) ? (value as ModelTier) : undefined;
}

/**
 * Effort ladders, per provider, floor to ceiling.
 *
 * Mirrors the `effort` / `reasoningEffort` option in `src/main/agents/definitions.ts`
 * minus the leading empty string (which means "provider default", not a rung).
 * OpenCode is absent on purpose: its levels are the variants of ONE model
 * (`opencodeModelVariant.ts`) and many models have none, so there is no rung an
 * effort hint could name that every model accepts. It resolves to `undefined`.
 *
 * These are static rather than read from runtime discovery because a document
 * must resolve identically on every machine. Discovery can ADD rungs a given
 * install supports; it cannot be allowed to silently change what `high` means
 * for a playbook someone else wrote.
 *
 * A runtime input is a REFUSAL. A static table goes stale the day a
 * provider retires a rung, and the provider then fails the turn outright rather
 * than clamping. A value the provider has refused in this process resolves to
 * `undefined` from then on (see `effortRejection.ts`): never a different value,
 * only "inherit the agent's own", and always reported.
 * Grok additionally requires the selected model's advertised wire values:
 * its vocabulary is not a promise that a model accepts every rung.
 */
const EFFORT_LADDERS: Partial<Record<ToolType, Record<EffortLevel, string>>> = {
	// Ladder: low, medium, high, xhigh, max
	'claude-code': { low: 'low', medium: 'high', high: 'max' },
	// Ladder: low, medium, high, xhigh (then max / ultra on some models).
	// The floor is `low`, NOT `minimal`: no model in Codex's catalogue accepts
	// `minimal` any more, and the API answers it with a 400 rather than
	// clamping, so every cheap turn (tab naming, synopsis) died with no output.
	// `xhigh` stays the ceiling because it is the highest rung EVERY model
	// lists; `max` and `ultra` are per-model.
	codex: { low: 'low', medium: 'medium', high: 'xhigh' },
	// Ladder: low, medium, high - the one provider where the mapping IS the identity.
	'factory-droid': { low: 'low', medium: 'medium', high: 'high' },
	// Ladder: low, medium, high, xhigh. Even-length, so "middle" is a judgment
	// call: medium takes the lower of the two central rungs, matching the name.
	'copilot-cli': { low: 'low', medium: 'medium', high: 'xhigh' },
	// Non-none vocabulary: minimal, low, medium, high, xhigh, max. Keep the
	// lower middle rung, as above. These are candidates, not a universal menu:
	// even minimal is absent from some native menus. Never clamp to a different
	// rung or automatically request none; resolveEffortLevel requires evidence.
	grok: { low: 'minimal', medium: 'medium', high: 'max' },
	// Ladder (`agy --effort`): low, medium, high, xhigh, max, but each model
	// accepts a subset (see antigravityModels.ts). `high` is the top rung every
	// tier model below lists; `xhigh` is Neon and Hydrogen only, and no model
	// takes `max`. A model that refuses a rung is recognized by effortRejection.ts.
	antigravity: { low: 'low', medium: 'medium', high: 'high' },
};

/**
 * Model tiers, per provider.
 *
 * Deliberately sparse. A tier map is only shipped where the identifiers are
 * stable enough that a playbook written today still resolves correctly in six
 * months:
 *
 * - `claude-code` uses the permanent aliases, which always resolve to the
 *   current model in each tier. Safe indefinitely.
 * - `factory-droid` takes one model family so the three tiers are genuinely
 *   comparable. The IDs are versioned and will need revising, but they are
 *   already hard-coded in the agent definition, so this is no new exposure.
 * - `antigravity` maps the Gemini 4 family by the use Google states for each
 *   (blog.google, "Introducing Gemini 4 Neon"): Hydrogen for fast everyday
 *   execution, Neon for the balance of depth and efficiency, Carbon for the
 *   hardest long-horizon work. The ids are base names with no effort suffix,
 *   so the effort hint stays its own axis. Argon (the older model) and the
 *   Orchestrator workflows are not tiers. Carbon needs an AI Ultra plan in
 *   Antigravity; on a plan without it the CLI refuses the model by name.
 *
 * Absent on purpose: `codex` and `copilot-cli` discover their catalogues at
 * runtime (`models_cache.json`, models.dev) and their IDs churn per release;
 * `grok` has no stable three-tier catalog; its configured model stays in charge.
 * `opencode` runs whatever the user configured, which may be a local Ollama
 * model with no knowable tier. Guessing for those would produce a table that
 * silently rots into naming models the user cannot run. They resolve to the
 * agent default, and the caller says so out loud.
 */
const TIER_MODELS: Partial<Record<ToolType, Record<ModelTier, string>>> = {
	'claude-code': { low: 'haiku', medium: 'sonnet', high: 'opus' },
	'factory-droid': {
		low: 'claude-haiku-4-5-20251001',
		medium: 'claude-sonnet-4-5-20250929',
		high: 'claude-opus-4-5-20251101',
	},
	antigravity: { low: 'gemini-4-hydrogen', medium: 'gemini-4-neon', high: 'gemini-4-carbon' },
};

/**
 * The model for a tier on this provider, or `undefined` when Maestro has no
 * opinion. `undefined` means "fall back to the agent's configured model" - the
 * caller is expected to report that it did, so the author learns their hint had
 * no effect rather than silently getting the wrong model.
 */
export function resolveTierModel(
	toolType: ToolType,
	tier: ModelTier,
	offeredModels?: readonly string[]
): string | undefined {
	const model = TIER_MODELS[toolType]?.[tier];
	return model && unofferedTierModel(toolType, tier, offeredModels) ? undefined : model;
}

/**
 * Providers whose model discovery is the account's own catalogue, so a tier
 * model missing from it is a model the CLI will refuse. `agy models` lists only
 * what the signed-in plan offers (verified agy 1.5.16: an account without Neon
 * or Carbon refuses both as "not recognized"). Other providers' discovered
 * lists are not exact (Claude's carries aliases, not the pinned dated ids), so
 * a miss there proves nothing and is not checked.
 */
const CATALOG_CHECKED_TIER_PROVIDERS: ReadonlySet<ToolType> = new Set<ToolType>(['antigravity']);

/** Whether a tier hint on this provider should be checked against the discovered catalogue. */
export function tierNeedsOfferedModels(toolType: ToolType, tier: string | undefined): boolean {
	return !!tier && tier !== 'default' && CATALOG_CHECKED_TIER_PROVIDERS.has(toolType);
}

/**
 * The tier's mapped model when the account's discovered catalogue shows it is
 * not offered, else `undefined`. No catalogue (not discovered, CLI signed out,
 * or a provider whose list is not exact) is no evidence: the mapping stands.
 */
export function unofferedTierModel(
	toolType: ToolType,
	tier: ModelTier,
	offeredModels?: readonly string[]
): string | undefined {
	const model = TIER_MODELS[toolType]?.[tier];
	if (!model || !offeredModels?.length || !CATALOG_CHECKED_TIER_PROVIDERS.has(toolType)) {
		return undefined;
	}
	const base = (id: string) =>
		toolType === 'antigravity' ? splitAntigravityModelEffort(id).base : id;
	return offeredModels.some((offered) => base(offered) === model) ? undefined : model;
}

/**
 * The provider's effort string for a level, or `undefined` when the provider
 * has no fixed ladder (OpenCode) or is not mapped. Same contract as
 * {@link resolveTierModel}: `undefined` is inherit-and-say-so.
 *
 * For Grok, `supportedEfforts` must contain the advertised wire values for the
 * currently selected model/account/host/version, not stale or fallback options
 * or menu aliases. Missing evidence or a missing exact rung means inherit; a
 * larger menu must not change the meaning of an existing playbook hint. The
 * transport must still acknowledge the effective model/effort before dispatch.
 */
export function resolveEffortLevel(
	toolType: ToolType,
	level: EffortLevel,
	supportedEfforts?: readonly string[],
	model?: string
): string | undefined {
	const value = EFFORT_LADDERS[toolType]?.[level];
	if (value === undefined || rejectedEffortForLevel(toolType, level, model)) return undefined;
	if (toolType === 'grok' && !supportedEfforts?.includes(value)) return undefined;
	return value;
}

/**
 * The provider's refusal of the value this level maps to, when it has refused
 * it in this process (see `effortRejection.ts`).
 *
 * The ladders above are a snapshot of each provider's catalogue, and a provider
 * can retire a rung without notice. Once it has said no, the level resolves to
 * `undefined` - inherit the agent's own effort - instead of sending a value
 * that is known to fail the turn. Callers that explain an unmapped level to the
 * user read the refusal from here so they can say what actually happened.
 *
 * `model` is the model the turn will run. Antigravity refusals are per model
 * (each model lists its own efforts), so one model's refusal withdraws the
 * level for that model only; other providers ignore it.
 */
export function rejectedEffortForLevel(
	toolType: ToolType,
	level: EffortLevel,
	model?: string
): EffortRejection | undefined {
	const value = EFFORT_LADDERS[toolType]?.[level];
	if (value === undefined) return undefined;
	const lookupModel =
		toolType === 'antigravity' && model ? splitAntigravityModelEffort(model).base : model;
	return getEffortRejection(toolType, value, lookupModel);
}

/**
 * True when `value` is one a ladder above hands out for this provider.
 *
 * Tells a refusal of something MAESTRO chose (the shipped table has drifted
 * from the provider's catalogue, fixable only in a release) apart from a
 * refusal of something the user picked on a tab, which is theirs to change.
 */
export function isLadderEffortValue(toolType: string, value: string): boolean {
	const ladder = EFFORT_LADDERS[toolType as ToolType];
	return ladder !== undefined && Object.values(ladder).includes(value);
}

/** True when this provider can act on a tier hint at all. */
export function supportsTierSelection(toolType: ToolType): boolean {
	return TIER_MODELS[toolType] !== undefined;
}

/** True when this provider can act on an effort hint at all. */
export function supportsEffortSelection(toolType: ToolType): boolean {
	return EFFORT_LADDERS[toolType] !== undefined;
}

/**
 * Model and effort for a throwaway summarization turn.
 *
 * A synopsis reads a conversation that already happened and writes a few
 * sentences about it. It is the cheapest useful thing an agent does, and
 * running it on the same model that just did the engineering is pure waste -
 * on a long Auto Run that is one premium turn per task, forever, for prose
 * nobody reads twice. So every synopsis is pinned to the bottom of both
 * ladders regardless of what the agent or the task was configured with.
 *
 * Safe because a synopsis is a LEAF: it resumes the finished session, and every
 * caller discards the `agentSessionId` it returns rather than adopting it. The
 * downgrade therefore cannot follow the conversation forward into the next real
 * turn. If a future caller ever DOES adopt that id, this pin has to be revisited
 * first, or the tab silently continues on the cheap model. A RESUMED synopsis is
 * not a leaf on every provider: see {@link cheapResumeTurnSettings}.
 *
 * Grok's floor still requires the selected model's advertised wire values (see
 * resolveEffortLevel). Missing evidence or a missing floor leaves effort unset
 * for the caller to inherit; another advertised rung is never substituted.
 */
export function cheapTurnSettings(
	toolType: ToolType,
	supportedEfforts?: readonly string[]
): {
	model: string | undefined;
	effort: string | undefined;
} {
	return {
		model: resolveTierModel(toolType, 'low'),
		effort: resolveEffortLevel(
			toolType,
			'low',
			supportedEfforts,
			resolveTierModel(toolType, 'low')
		),
	};
}

/**
 * Providers whose resume appends the synopsis turn to the thread the tab goes on
 * using, so a model swap there is not a leaf. `codex exec resume` writes into the
 * same rollout: every model change appends a full `<model_instructions>` block
 * (about 4.5k tokens for the cheap model, 5.5k to switch back) that stays in the
 * thread forever, the next real turn warns that the session was recorded with
 * another model, and the cheap model reads the whole transcript cold (0 of 138k
 * input tokens cached in one measured Codex synopsis). Effort can still drop:
 * it is not part of the prompt, so the thread's cache stays warm.
 *
 * Antigravity resumes with `agy --conversation <id>`, which appends to the same
 * conversation the tab keeps using, so its synopsis keeps the session's model
 * too. Only one-shot cheap turns (tab naming, grooming) run on the low tier.
 */
const RESUME_SHARES_THREAD: ReadonlySet<ToolType> = new Set<ToolType>(['codex', 'antigravity']);

/** True when a resumed synopsis appends to the same thread the tab keeps using. */
export function resumeSharesThread(toolType: ToolType): boolean {
	return RESUME_SHARES_THREAD.has(toolType);
}

/**
 * The ladder effort {@link cheapResumeTurnSettings} would pick for a resumed
 * turn, or `undefined` when Maestro has no unrejected ladder value to send
 * (so the turn inherits `current.effort`). Callers that arm an effort-refusal
 * retry use this both before spawn and after exit so the check targets the
 * same model as the resumed turn.
 */
export function cheapResumeLadderEffort(
	toolType: ToolType,
	current: { model?: string; effort?: string } = {},
	supportedEfforts?: readonly string[]
): string | undefined {
	if (RESUME_SHARES_THREAD.has(toolType)) {
		return resolveEffortLevel(toolType, 'low', supportedEfforts, current.model);
	}
	return cheapTurnSettings(toolType, supportedEfforts).effort;
}

/**
 * `cheapTurnSettings` for a turn that RESUMES the session it summarizes, with
 * the fallbacks already applied. This is what a synopsis spawn should pass.
 *
 * The cheap tier is a MODEL swap, and a model carries a context window with
 * it. Resuming replays the whole transcript, so downgrading a session running
 * Anthropic's 1M beta (`opus[1m]`) onto a 200k model makes the synopsis of a
 * long conversation fail with "Prompt is too long": the transcript fit the
 * session's model and cannot fit the cheap one. So the session's model is kept
 * whenever the downgrade would shrink the window. Effort still drops to the
 * bottom rung, since that costs nothing to read.
 *
 * The session's model is also kept on a provider whose resume writes into the
 * SAME thread the tab keeps using (see `RESUME_SHARES_THREAD`).
 *
 * `current` is what the summarized turn ran at. It is also what the turn
 * inherits on a provider with no tier mapping (codex, opencode), where there
 * is nothing to downgrade TO.
 * Grok keeps that model; any supplied effort evidence must belong to it and
 * its current account/host/version, never another session's menu.
 */
export function cheapResumeTurnSettings(
	toolType: ToolType,
	current: { model?: string; effort?: string } = {},
	supportedEfforts?: readonly string[]
): {
	model: string | undefined;
	effort: string | undefined;
} {
	const cheap = cheapTurnSettings(toolType, supportedEfforts);
	if (RESUME_SHARES_THREAD.has(toolType)) {
		// The turn runs on the session's model, so the low rung is checked against
		// that model's refusals (Antigravity keys them per model), not the cheap tier's.
		const effort = cheapResumeLadderEffort(toolType, current, supportedEfforts);
		return { model: current.model, effort: effort ?? current.effort };
	}
	const shrinksWindow =
		(getModelContextWindowOverride(current.model) ?? FALLBACK_CONTEXT_WINDOW) >
		(getModelContextWindowOverride(cheap.model) ?? FALLBACK_CONTEXT_WINDOW);
	return {
		model: shrinksWindow ? current.model : (cheap.model ?? current.model),
		effort: cheap.effort ?? current.effort,
	};
}

/**
 * The agent's chat model, as a helper turn (a summary, a tab name) may inherit it
 * when the provider has no cheap tier. Without it such a turn falls to the
 * provider's own default (for Codex, the model in config.toml), which the account
 * may refuse. Inherited only when the turn runs on the agent's own provider (a
 * utility agent of another provider would not know the name) and the user chose
 * no utility model for these turns (a chosen one always wins). Callers apply it
 * as `cheap.model ?? helperTurnChatModel(...)`.
 */
export function helperTurnChatModel(options: {
	/** The model the agent's chat turns run on: the tab's, then the agent's. */
	chatModel: string | undefined;
	/** The agent's own provider. */
	agentType: string;
	/** The provider the helper turn runs on (a utility agent's, or the agent's own). */
	effectiveAgentType: string;
	/** The utility model in force for this turn, if any. */
	utilityModelId: string | null | undefined;
}): string | undefined {
	if (options.effectiveAgentType !== options.agentType || options.utilityModelId) return undefined;
	return options.chatModel?.trim() || undefined;
}
