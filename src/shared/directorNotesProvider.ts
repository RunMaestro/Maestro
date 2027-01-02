/**
 * Which provider generates a Director's Notes synopsis.
 *
 * Who writes it comes first (`DirectorNotesSettings.source`): a provider AGENT,
 * which reads the history files with its own tools, or a LOCAL model (any
 * source Local Models offers: a catalog model on this machine, Maestro's model
 * server, Ollama, LM Studio or another OpenAI-compatible server), which is
 * handed the history inline. Which local model that is belongs to Local Models,
 * as the `directors-notes` task assignment, so the Models tab, the CLI and the
 * Director's Notes settings all read and write one choice.
 *
 * For an agent there are two modes, and the wire carries them, and the local
 * writer, in one field:
 *
 * - `'auto'` (the default) means "whichever supported provider is installed",
 *   resolved at generation time against live agent detection. A conductor who
 *   never opens Settings still gets a synopsis, and an account whose OAuth went
 *   stale is not a dead end as long as a second provider is present.
 * - A concrete `ToolType` means the conductor picked that one deliberately, and
 *   it is used even when it is unavailable (so the error names the provider they
 *   chose rather than silently running somewhere else).
 *
 * `DirectorNotesSettings` keeps the two apart: `autoSelectProvider` is the mode
 * and `provider` remembers the manual pick, so toggling auto off restores the
 * provider the user last chose instead of resetting to the first in the list.
 */

import type { LocalModelTaskId } from './local-models/tasks';
import type { ToolType } from './types';

/** Sentinel the renderer, CLI, and web surfaces send for "pick one for me". */
export const AUTO_SYNOPSIS_PROVIDER = 'auto';

/**
 * Sentinel for "the model assigned to the `directors-notes` Local Models task".
 * It names no model: the assignment is read where the synopsis runs, so every
 * surface uses the one choice.
 */
export const LOCAL_SYNOPSIS_PROVIDER = 'local-model';

/** The Local Models task a local synopsis runs as. */
export const DIRECTOR_NOTES_LOCAL_TASK_ID = 'directors-notes' satisfies LocalModelTaskId;

/** What a caller may put in the `provider` field of a synopsis request. */
export type SynopsisProviderChoice =
	| ToolType
	| typeof AUTO_SYNOPSIS_PROVIDER
	| typeof LOCAL_SYNOPSIS_PROVIDER;

/** A choice that runs on a provider agent: one named provider, or auto. */
export type AgentSynopsisProviderChoice = Exclude<
	SynopsisProviderChoice,
	typeof LOCAL_SYNOPSIS_PROVIDER
>;

/** Who writes the synopsis: a provider agent, or a local model. */
export type DirectorNotesSynopsisSource = 'agent' | 'local';

export const DIRECTOR_NOTES_SYNOPSIS_SOURCES: readonly DirectorNotesSynopsisSource[] =
	Object.freeze(['agent', 'local']);

/** What each source is called in front of a person. */
export const DIRECTOR_NOTES_SYNOPSIS_SOURCE_LABELS: Readonly<
	Record<DirectorNotesSynopsisSource, string>
> = Object.freeze({ agent: 'Agent', local: 'Local model' });

/** The stored source, read leniently: anything but `'local'` is the agent (the default). */
export function resolveDirectorNotesSynopsisSource(
	value: string | undefined | null
): DirectorNotesSynopsisSource {
	return value === 'local' ? 'local' : 'agent';
}

/**
 * Preference order for auto-selection, most-preferred first.
 *
 * Mirrors the wizard's `AGENT_TILES` order, which is the order the rest of the
 * app presents providers in. Kept here rather than imported from the wizard
 * because the main process resolves this and cannot import renderer modules.
 * `terminal` and the unsupported agents are deliberately absent: a synopsis is a
 * one-shot batch prompt, and only these providers are wired for it.
 *
 * `grok` is last on purpose: a synopsis runs as a read-only batch turn, and
 * Grok's batch turn and its read-only arguments (`--permission-mode plan`
 * plus a `Bash(*)` deny rule, CLI-enforced) are verified, so it may be picked.
 * Appending it means an install whose auto pick is already one of the other
 * providers keeps that pick; Grok is chosen only when nothing above it is
 * installed. It has no all-tools-off switch, which a synopsis does not need.
 *
 * `antigravity` follows for the same reason: its read-only turn is a
 * session-only `--settings` deny list agy applies in every permission mode
 * (shell, writes and MCP refused, reads allowed; verified agy 1.5.16).
 */
export const SYNOPSIS_PROVIDER_PREFERENCE: readonly ToolType[] = [
	'claude-code',
	'codex',
	'opencode',
	'factory-droid',
	'copilot-cli',
	'grok',
	'antigravity',
];

/** True when a stored or wire value means "auto-select". */
export function isAutoSynopsisProvider(
	value: string | undefined | null
): value is typeof AUTO_SYNOPSIS_PROVIDER {
	return value === AUTO_SYNOPSIS_PROVIDER;
}

/** True when a stored or wire value means "the assigned local model". */
export function isLocalSynopsisProvider(
	value: string | undefined | null
): value is typeof LOCAL_SYNOPSIS_PROVIDER {
	return value === LOCAL_SYNOPSIS_PROVIDER;
}

/** True when the value names one provider agent (neither sentinel). */
export function isExplicitSynopsisProvider(value: SynopsisProviderChoice): value is ToolType {
	return !isAutoSynopsisProvider(value) && !isLocalSynopsisProvider(value);
}

/**
 * First provider from `SYNOPSIS_PROVIDER_PREFERENCE` present in `availableIds`,
 * or null when none of them is installed.
 */
export function pickFirstAvailableProvider(availableIds: Iterable<string>): ToolType | null {
	const available = new Set(availableIds);
	return SYNOPSIS_PROVIDER_PREFERENCE.find((id) => available.has(id)) ?? null;
}

/**
 * The `provider` value to send for a given settings state. A local writer sends
 * its sentinel; for an agent, auto mode sends the auto sentinel and manual mode
 * the remembered pick.
 */
export function synopsisProviderChoice(settings: {
	provider: ToolType;
	autoSelectProvider?: boolean;
	source?: DirectorNotesSynopsisSource;
}): SynopsisProviderChoice {
	if (resolveDirectorNotesSynopsisSource(settings.source) === 'local') {
		return LOCAL_SYNOPSIS_PROVIDER;
	}
	return settings.autoSelectProvider === false ? settings.provider : AUTO_SYNOPSIS_PROVIDER;
}
