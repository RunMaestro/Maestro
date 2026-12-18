/**
 * The model tier and effort a slash command runs at.
 *
 * A custom AI command (Settings > AI Commands) may say how much model it needs
 * in Maestro's one `low | medium | high` vocabulary: a TIER (which model) and
 * an EFFORT (how hard it thinks). Neither names a model. Each resolves through
 * {@link resolveTurnSettings}, the same join Auto Run markers and Cue
 * subscriptions use, so `/commit` at tier `low` lands on whatever the agent's
 * tier targets, the harness defaults, or the built-in table map `low` to for
 * that provider. A provider with no mapping for a level runs on the agent's own
 * value and says so in `warnings`.
 *
 * On each axis, absent and `default` both mean the agent's own value. They
 * differ only for a built-in command: absent takes Maestro's level for it
 * ({@link builtInCommandLevels}), while `default` is the user's explicit choice
 * of the agent's own value, so the editor writes `default` and never absent.
 *
 * Settings are frozen at send like every other turn setting: a command with a
 * level resolves when it is queued, and the item carries the model and effort
 * it resolved to.
 */

import type { ToolType } from './types';
import { ownModel } from './autoModel';
import type { HintDirective, ModelHint } from './autorunModelHints';
import { resolveTurnSettings, type ResolvedTurnSettings } from './autorunTurnSettings';
import { asTierLevel, type TierRouting } from './modelTiers';

/** What one axis of a command asks for: a rung, or `default` for the agent's own value. */
export type CommandLevel = HintDirective;

/** A command's tier and effort. Absent axes follow the built-in level, then the agent. */
export interface CommandLevels {
	tier?: CommandLevel;
	effort?: CommandLevel;
}

/** One axis as stored, or `undefined` when the value is not a level. Read as data, not trusted. */
export function asCommandLevel(value: unknown): CommandLevel | undefined {
	return value === 'default' ? 'default' : asTierLevel(value);
}

/** The levels a stored command carries, with anything malformed dropped. */
export function commandLevelsOf(value: { tier?: unknown; effort?: unknown }): CommandLevels {
	const tier = asCommandLevel(value.tier);
	const effort = asCommandLevel(value.effort);
	return { ...(tier ? { tier } : {}), ...(effort ? { effort } : {}) };
}

/** Whether a command asks for a level on either axis (`default` asks for nothing). */
export function hasCommandLevels(levels: CommandLevels | undefined): boolean {
	return (
		(!!levels?.tier && levels.tier !== 'default') ||
		(!!levels?.effort && levels.effort !== 'default')
	);
}

// ---------------------------------------------------------------------------
// Built-in levels
// ---------------------------------------------------------------------------

const LIGHT: CommandLevels = Object.freeze({ tier: 'low', effort: 'low' });
const STANDARD: CommandLevels = Object.freeze({ tier: 'medium', effort: 'medium' });
const DEEP: CommandLevels = Object.freeze({ tier: 'high', effort: 'high' });

/**
 * Maestro's level for each built-in command, by command id.
 *
 *   - LIGHT: mechanical work on material already in front of the model (write
 *     a commit message from a diff, print help, file tasks as issues).
 *   - DEEP: open-ended reasoning whose quality decides the work that follows
 *     (write a spec or PRD, design architecture, review code, research).
 *   - STANDARD: everything else in a bundled pack, chiefly implementing a plan
 *     that already exists.
 *
 * The bundled packs (Spec Kit, OpenSpec, BMAD) are listed with their
 * `<pack>-<id>` ids as `toBuiltInCommands` in App.tsx builds them.
 */
const BUILT_IN_COMMAND_LEVELS: Readonly<Record<string, CommandLevels>> = Object.freeze({
	commit: LIGHT,

	'speckit-help': LIGHT,
	'speckit-taskstoissues': LIGHT,
	'speckit-constitution': DEEP,
	'speckit-specify': DEEP,
	'speckit-clarify': DEEP,
	'speckit-plan': DEEP,
	'speckit-analyze': DEEP,
	'speckit-checklist': DEEP,

	'openspec-help': LIGHT,
	'openspec-archive': LIGHT,
	'openspec-proposal': DEEP,

	'bmad-help': LIGHT,
	'bmad-index-docs': LIGHT,
	'bmad-shard-doc': LIGHT,
	'bmad-sprint-status': LIGHT,
	'bmad-brainstorming': DEEP,
	'bmad-check-implementation-readiness': DEEP,
	'bmad-code-review': DEEP,
	'bmad-correct-course': DEEP,
	'bmad-create-architecture': DEEP,
	'bmad-create-prd': DEEP,
	'bmad-create-product-brief': DEEP,
	'bmad-create-ux-design': DEEP,
	'bmad-domain-research': DEEP,
	'bmad-edit-prd': DEEP,
	'bmad-market-research': DEEP,
	'bmad-quick-spec': DEEP,
	'bmad-review-adversarial-general': DEEP,
	'bmad-review-edge-case-hunter': DEEP,
	'bmad-technical-research': DEEP,
	'bmad-validate-prd': DEEP,
});

/** The bundled packs whose unlisted commands run at {@link STANDARD}. */
const BUNDLED_PACK_PREFIXES = ['speckit-', 'openspec-', 'bmad-'] as const;

/**
 * Maestro's level for a built-in command, or empty when it has none (a user's
 * own command, or an id Maestro does not know).
 */
export function builtInCommandLevels(id: string): CommandLevels {
	const listed = BUILT_IN_COMMAND_LEVELS[id];
	if (listed) return { ...listed };
	return BUNDLED_PACK_PREFIXES.some((prefix) => id.startsWith(prefix)) ? { ...STANDARD } : {};
}

/**
 * The levels a stored command runs at: each axis it sets (malformed values
 * dropped) wins, and an axis it leaves absent takes the built-in level for its
 * id, if any. `id` absent reads as a user's own command.
 */
export function effectiveCommandLevels(
	id: string | undefined,
	stored: { tier?: unknown; effort?: unknown }
): CommandLevels {
	return { ...(id ? builtInCommandLevels(id) : {}), ...commandLevelsOf(stored) };
}

/** A command with {@link effectiveCommandLevels} applied to its own fields. */
export function withBuiltInCommandLevels<T extends { id: string } & CommandLevels>(command: T): T {
	return { ...command, ...effectiveCommandLevels(command.id, command) };
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/**
 * Resolve a command's levels against the agent that runs it, or `null` when
 * the command asks for no level (the turn keeps its own settings untouched).
 *
 * `agentModel` / `agentEffort` are what the turn would otherwise run with. A
 * command that asks for a level takes the turn off Auto: the level is an
 * instruction someone wrote for this command, and an axis it leaves alone
 * falls to the agent's own value ({@link ownModel}), as a Cue subscription's
 * does.
 */
export function resolveCommandTurnSettings(
	toolType: ToolType,
	levels: CommandLevels | undefined,
	agentModel?: string,
	agentEffort?: string,
	routing?: TierRouting
): ResolvedTurnSettings | null {
	if (!levels || !hasCommandLevels(levels)) return null;
	const hint: ModelHint = {
		line: 0,
		...(levels.tier ? { tier: levels.tier } : {}),
		...(levels.effort ? { effort: levels.effort } : {}),
		scopes: { tier: 'command', effort: 'command' },
	};
	return resolveTurnSettings(toolType, hint, ownModel(agentModel), agentEffort, routing);
}
