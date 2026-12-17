/**
 * The tabs of the agent settings form (New Agent, Edit Agent, Group Settings,
 * and the Group Chat moderator config), as ids and labels.
 *
 * Two readers. The renderer draws the strip from them and adds the icons
 * (`renderer/components/AgentSettings/agentSettingsTabs.ts`). The surface
 * registry (`uiSurfaces.ts`) offers them as the `--tab` values of
 * `maestro-cli open agent-settings`. One list, so a renamed or added tab
 * cannot leave the CLI with a deep link the form does not have.
 */

/** Every tab, in strip order. A surface shows the subset it supports. */
export const AGENT_SETTINGS_TAB_IDS = ['general', 'provider', 'models', 'peers', 'ssh'] as const;

export type AgentSettingsTabId = (typeof AGENT_SETTINGS_TAB_IDS)[number];

/** What each tab is called, on the strip and in a sentence. */
export const AGENT_SETTINGS_TAB_LABELS: Readonly<Record<AgentSettingsTabId, string>> =
	Object.freeze({
		general: 'General',
		// The agent CLI (Claude Code, Codex, OpenCode...). Labeled "Harness" so
		// users do not confuse it with a model source or proxy. The id stays
		// `provider` for deep links and stored state.
		provider: 'Harness',
		models: 'Models',
		peers: 'Peers',
		ssh: 'SSH',
	});

/**
 * Group Settings draws the agent form's tabs plus one of its own, Lifecycle
 * (the group's Onboarding and Offboarding prompts). Same two readers: the
 * modal's strip and the `--tab` values of `maestro-cli open group-settings`.
 */
export const GROUP_LIFECYCLE_TAB_ID = 'lifecycle';

export const GROUP_SETTINGS_TAB_IDS = [...AGENT_SETTINGS_TAB_IDS, GROUP_LIFECYCLE_TAB_ID] as const;

export type GroupSettingsTabId = (typeof GROUP_SETTINGS_TAB_IDS)[number];

export const GROUP_SETTINGS_TAB_LABELS: Readonly<Record<GroupSettingsTabId, string>> =
	Object.freeze({
		...AGENT_SETTINGS_TAB_LABELS,
		lifecycle: 'Lifecycle',
	});
