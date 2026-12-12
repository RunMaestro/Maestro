/**
 * Tier 0 (data-only) plugin contributions.
 *
 * A plugin declares what it adds to Maestro under `contributes` in its
 * plugin.json. Tier 0 contributions are pure data - no code executes - so they
 * are validated with the same hand-rolled, bundle-safe approach as the manifest
 * itself, then aggregated across all active plugins into typed buckets the host
 * registries can consume.
 *
 * Ids are namespaced by plugin id (`<pluginId>/<localId>`) so two plugins can
 * declare a theme called "midnight" without colliding, and so any contribution
 * can always be traced back to the plugin that supplied it.
 */

import type { PluginManifest } from './plugin-manifest';
import type { PluginCapability } from './permissions';
import { serializedJsonByteLength } from '../jsonUtils';
import { isStrictCssColor } from '../cssColor';

/**
 * Maximum UTF-8 size of one host view's serialized BlockView data. This pure
 * contract is shared by declaration parsing and runtime host-view updates so
 * plugin input cannot bypass the sandbox RPC message limit.
 */
export const MAX_HOST_VIEW_BLOCKS_BYTES = 1_000_000;

/**
 * Maximum UTF-8 size of ONE host-to-panel push (`ui.panelPost`). Panel data is
 * a live update stream, not a bulk transfer, so the per-message cap is small
 * and deliberate: it bounds what a plugin can force through the sandbox RPC,
 * the main-to-renderer IPC, and the webview bridge in a single call.
 */
export const MAX_PANEL_POST_BYTES = 64 * 1024;

/**
 * Part of the plugin contract surface: `packages/plugin-sdk` vendors it, and its
 * drift test compares that copy against this export. It lives in `../jsonUtils`.
 */
export { serializedJsonByteLength };

/** A theme a plugin adds to the theme picker. Every color value passed
 * `isStrictCssColor()` (a value that fails is dropped with an error); keys are
 * not checked here, the renderer maps them onto its ThemeColors shape. */
export interface ThemeContribution {
	/** Namespaced id: `<pluginId>/<localId>`. */
	id: string;
	/** Id as authored in the manifest (before namespacing). */
	localId: string;
	/** Owning plugin id. */
	pluginId: string;
	name: string;
	mode: 'light' | 'dark';
	colors: Record<string, string>;
}

/** A single safe SVG path within an icon pack. The host owns all SVG markup. */
export interface IconPackIconContribution {
	/** Namespaced id: `<pluginId>/<packId>/<localId>`. */
	id: string;
	localId: string;
	label: string;
	/** Validated SVG path `d` data only; never arbitrary SVG markup. */
	path: string;
	/** Optional validated four-number SVG viewBox string. */
	viewBox?: string;
}

/** A label color within an icon pack. */
export interface IconPackColorContribution {
	/** Namespaced id: `<pluginId>/<packId>/<localId>`. */
	id: string;
	localId: string;
	label: string;
	/** Validated `#rrggbb` color value. */
	value: string;
}

/** A tier-0 pack of host-rendered group icons and label colors. */
export interface IconPackContribution {
	/** Namespaced id: `<pluginId>/<localId>`. */
	id: string;
	localId: string;
	pluginId: string;
	label: string;
	icons: IconPackIconContribution[];
	colors: IconPackColorContribution[];
}

/**
 * Reserved built-in Crew persona slugs (all 15 public personas).
 * Floor #8: Community Tier-0 `crewPersonaPacks` may NEVER shadow, overwrite,
 * or overlay any reserved built-in slug.
 */
export const CREW_RESERVED_BUILTIN_PERSONA_SLUGS = [
	'headhoncho',
	'rainmaker',
	'propellerhead',
	'neckbeard',
	'hipster',
	'edgelord',
	'infrasmith',
	'userchamp',
	'redline',
	'storyteller',
	'cloutchaser',
	'measureup',
	'dealmaker',
	'pacemaker',
	'tinfoil',
] as const;

/** Allowed banter buckets for Tier-0 `crewPersonaPacks`. */
export const CREW_PERSONA_PACK_BANTER_KINDS = [
	'poke',
	'roast',
	'hype',
	'pip',
	'watercooler',
] as const;

export type CrewPersonaPackBanterKind = (typeof CREW_PERSONA_PACK_BANTER_KINDS)[number];

/** Strict placeholder allowlist for Tier-0 `crewPersonaPacks` banter templates. */
export const CREW_PERSONA_PACK_ALLOWED_PLACEHOLDERS = ['{persona}', '{count}', '{streak}'] as const;

/** Floor #8 hard ceilings for Tier-0 `crewPersonaPacks`. */
export const CREW_PERSONA_PACK_LIMITS = {
	maxPacksPerPlugin: 4,
	maxManifestBytes: 64 * 1024,
	maxPersonasPerPack: 24,
	maxBanterTemplatesPerPersona: 16,
	maxBanterChars: 280,
	maxSvgPathBytes: 2048,
	maxSvgCommands: 128,
	maxSvgArcs: 8,
	maxViewBoxAbs: 4096,
	maxAlterEgosPerPersona: 4,
	maxLabelChars: 64,
	maxRoleSummaryChars: 240,
} as const;

/** Safe host-owned SVG icon data for a community persona flavor entry. */
export interface CrewPersonaPackIconContribution {
	/** Validated SVG path `d` data only (<= 2048 bytes, <= 128 cmds, <= 8 arcs). */
	path: string;
	/** Validated bounded positive 4-number SVG viewBox (`width > 0 && height > 0 && max(|v|) <= 4096`). */
	viewBox: string;
}

/** Optional alter-ego label for a community persona flavor entry. */
export interface CrewPersonaPackAlterEgoContribution {
	id: string;
	name: string;
}

/** One data-only community persona entry inside a Tier-0 `crewPersonaPacks` contribution. */
export interface CrewPersonaPackPersonaContribution {
	/** Namespaced id: `<pluginId>/<packLocalId>/<personaLocalId>`. */
	id: string;
	/** Local slug (strictly validated and never one of the 15 reserved built-in Crew slugs). */
	localId: string;
	displayName: string;
	handle?: string;
	squad?: string;
	roleSummary?: string;
	/** Validated `#rrggbb` color value. */
	accentColor: string;
	/** Host-owned safe SVG path + bounded positive viewBox. */
	badgeIcon: CrewPersonaPackIconContribution;
	alterEgos: CrewPersonaPackAlterEgoContribution[];
	/** Plain-text banter templates keyed by banter kind (<= 16 total, <= 280 chars each). */
	banter: Partial<Record<CrewPersonaPackBanterKind, string[]>>;
}

/**
 * A Tier-0 data-only community Crew persona flavor pack (`contributes.crewPersonaPacks`).
 * Pure visual + banter flavor: ZERO prompts, skills, commands, VV hooks, or code.
 * Unsigned/untrusted packs require explicit user opt-in before entering Crew Composer or banter.
 */
export interface CrewPersonaPackContribution {
	/** Namespaced id: `<pluginId>/<localId>`. */
	id: string;
	localId: string;
	pluginId: string;
	label: string;
	description?: string;
	personas: CrewPersonaPackPersonaContribution[];
}

/** A reusable prompt a plugin adds to the prompt catalog. */
export interface PromptContribution {
	id: string;
	localId: string;
	pluginId: string;
	title: string;
	content: string;
	description?: string;
}

/** A declarative setting a plugin adds. Default is preserved verbatim. */
export interface SettingContribution {
	id: string;
	localId: string;
	pluginId: string;
	key: string;
	type: 'boolean' | 'string' | 'number';
	default: boolean | string | number;
	description?: string;
}

/** A command macro: a named, templated prompt the command palette can dispatch. */
export interface CommandMacroContribution {
	id: string;
	localId: string;
	pluginId: string;
	title: string;
	prompt: string;
	description?: string;
}

/**
 * A scheduled trigger a plugin declares (Cue-style, but plugin-scoped and run by
 * the supervised plugin scheduler rather than the per-project Cue engine).
 *
 * Tier 0 supports only the safe `notify` action (raise a toast). The `dispatch`
 * action (send a prompt to an agent) is part of the shape but requires the
 * agents:dispatch capability and is not executed until that capability is wired.
 */
export interface CueTriggerContribution {
	id: string;
	localId: string;
	pluginId: string;
	title: string;
	/** Recurring every N minutes, or at fixed local clock times (HH:MM). */
	schedule: { kind: 'interval'; everyMinutes: number } | { kind: 'dailyTimes'; times: string[] };
	action: 'notify' | 'dispatch';
	/** notify: the toast message. dispatch: the prompt (requires capability). */
	payload: string;
	/** dispatch only: the target agent id. */
	agentId?: string;
}

/**
 * A command a (tier-1) plugin exposes to the command palette. Invoking it sends
 * an `invokeCommand` RPC to the plugin's sandbox, where the plugin registered a
 * handler via `maestro.commands.register(localId, fn)`. Distinct from a
 * commandMacro (tier-0, just dispatches a prompt - no code).
 */
export interface CommandContribution {
	id: string;
	localId: string;
	pluginId: string;
	title: string;
	description?: string;
}

/** Where a contributed panel renders. `settings` uses an independent
 * host Settings card; `left`/`right`/`main` use shared docks. */
export type PanelPlacement = 'modal' | 'left' | 'right' | 'main' | 'settings';

/**
 * How much room a `modal`-placement panel takes. `default` is the historic fixed
 * dialog chrome; `full` renders edge-to-edge (a summonable full-window overlay).
 * Presentation only - it never changes WHERE a panel routes, which is why it is
 * a separate optional field rather than a sixth `PanelPlacement` value that every
 * routing switch would have to grow a case for. Ignored by docked placements.
 */
export type PanelSize = 'default' | 'full';

/**
 * A UI panel a (tier-1) plugin contributes. Rendered in a locked-down sandboxed
 * iframe (no same-origin, no top navigation) in the reserved plugin modal band,
 * or docked into a UI slot when `placement` is set.
 * `entry` is a plugin-relative HTML file (traversal-checked like manifest entry).
 */
export interface PanelContribution {
	id: string;
	localId: string;
	pluginId: string;
	title: string;
	/** Plugin-relative path to the panel's HTML entry. */
	entry: string;
	/** Where the panel docks. Defaults to `modal`. */
	placement: PanelPlacement;
	/** Chrome size for `modal` panels. Defaults to `default`. */
	size: PanelSize;
	/** Host-owned destinations only; never grants settings read/write access. */
	hostSettings?: 'media'[];
}

/**
 * A runtime agent a (tier-1) plugin registers - a new entry in the Left Bar
 * backed by a plugin-declared CLI. This is the additive runtime counterpart to
 * the compile-time AGENT_IDS tuple: built-in agents keep their static union (and
 * exhaustiveness), runtime agents are looked up by id at runtime.
 *
 * `binaryName` + `baseArgs` describe how to launch the CLI. `capabilities` is a
 * boolean feature map (unknown keys dropped); the host fills sane defaults for
 * any it does not recognize. NOTE: actually SPAWNING a runtime agent is a
 * separate, security-reviewed wiring step (arbitrary binary execution) and is
 * intentionally not enabled by registration alone.
 */
export interface AgentContribution {
	id: string;
	localId: string;
	pluginId: string;
	displayName: string;
	binaryName: string;
	baseArgs: string[];
	capabilities: Record<string, boolean>;
}

/** A tool a (tier-1) plugin exposes for an agent to call: a named, described,
 * optionally schema-typed operation. The plugin registers a handler (like a
 * command) that the brokered request/response invoke runs, returning a result.
 * Surfacing a tool to a specific agent's model is a separate wiring step. */
export interface AgentToolContribution {
	id: string;
	localId: string;
	pluginId: string;
	name: string;
	description: string;
	/** Optional JSON-schema-ish description of the tool's input (stored loosely). */
	inputSchema?: Record<string, unknown>;
}

/** A keyboard shortcut a (tier-1) plugin binds to one of its commands. Parsed and
 * aggregated here so the host can register it; like agent contributions, the
 * registration is the additive foundation and actually binding the chord is a
 * separate consumption step. */
export interface KeybindingContribution {
	id: string;
	localId: string;
	pluginId: string;
	/** The shortcut chord, e.g. "Ctrl+Shift+P" (validated as a non-empty string). */
	key: string;
	/** The plugin-local command id to invoke when the chord fires. */
	command: string;
	description?: string;
}

/**
 * Host-mediated regions a plugin may target with a declarative `uiItem`.
 * Add a future surface by appending one literal here; the union and all
 * allowlist checks derive from this registry.
 */
export const UI_SURFACES = [
	'status-bar',
	'menu',
	'sidebar',
	'activity-bar',
	'toolbar',
	'tabBar',
	'sessionRowBadge',
	'groupHeaderBadge',
	'settingsSection',
	'rightPanelTab',
	'contextMenuItem',
	'emptyState',
] as const;

/** Public union of the host-owned slots available to `ui:contribute`. */
export type PluginUiSurface = (typeof UI_SURFACES)[number];

/** Compatibility name retained for existing plugin authors. */
export type UiSurface = PluginUiSurface;

/**
 * Host-owned chrome that is permanently unavailable to every plugin render
 * tier. Keep these semantic targets separate from contribution ids: ids are
 * only provenance/uniqueness, never an authority to mount into a region.
 */
export const PROTECTED_UI_SURFACES = [
	'plugin-management',
	'permission-consent',
	'uninstall-grant-revoke',
	'security-indicators',
] as const;

export type ProtectedUiSurface = (typeof PROTECTED_UI_SURFACES)[number];
export type HostUiSurface = PluginUiSurface | ProtectedUiSurface;
export type PluginUiMountTier = 'ui:contribute' | 'ui:render-unsafe';

export interface PluginUiMountAttempt {
	pluginId: string;
	tier: PluginUiMountTier;
	target: unknown;
}

export type PluginUiMountValidation =
	| { allowed: true }
	| {
			allowed: false;
			error: string;
	  };

/** Is `value` a host zone that plugins may never target or nest beneath? */
export function isProtectedUiSurface(value: unknown): value is ProtectedUiSurface {
	return typeof value === 'string' && (PROTECTED_UI_SURFACES as readonly string[]).includes(value);
}

/** Type guard for the positive allowlist of plugin-contributable host slots. */
export function isPluginUiSurface(value: unknown): value is PluginUiSurface {
	return typeof value === 'string' && (UI_SURFACES as readonly string[]).includes(value);
}

/** Host-internal target guard; unknown strings fail closed. */
export function isHostUiSurface(value: unknown): value is HostUiSurface {
	return isPluginUiSurface(value) || isProtectedUiSurface(value);
}

/** Backward-compatible name for the original public surface guard. */
export const isUiSurface = isPluginUiSurface;

/**
 * Shared trusted-chrome admission policy for declarative items and the
 * high-trust `ui:render-unsafe` tier. The latter has no current mount API, but
 * any future unsafe renderer must use this exact registry-level check before it
 * selects a host slot.
 */
export function validatePluginUiMount({
	pluginId,
	tier,
	target,
}: PluginUiMountAttempt): PluginUiMountValidation {
	if (isProtectedUiSurface(target)) {
		return {
			allowed: false,
			error: `[${pluginId}] ${tier} surface "${target}" is protected chrome and was dropped`,
		};
	}
	if (!isPluginUiSurface(target)) {
		return {
			allowed: false,
			error: `[${pluginId}] ${tier} surface "${String(target)}" is invalid or unavailable`,
		};
	}
	return { allowed: true };
}

/**
 * A declarative UI item a (tier-1) plugin renders into a host surface. The item
 * is pure data (label / icon / tooltip / placement) the host renders; activating
 * it invokes one of the plugin's OWN commands through the broker. Gated by the
 * `ui:contribute` capability (see `gateContributions`), so an enabled plugin
 * WITHOUT that grant contributes none.
 */
export interface UiItemContribution {
	id: string;
	localId: string;
	pluginId: string;
	surface: PluginUiSurface;
	label: string;
	/** Plugin-local command id invoked on activation. */
	command: string;
	/** Optional icon keyword the renderer maps to its icon set. */
	icon?: string;
	/** Optional host-rendered tooltip; provenance is always appended by the host. */
	tooltip?: string;
	/** Optional grouping / ordering hints within the surface. */
	group?: string;
	priority?: number;
}

/** The host-owned view surfaces that render only BlockView data. */
export type HostViewSurface = 'movement' | 'cadenza';

export const HOST_VIEW_SURFACES: readonly HostViewSurface[] = ['movement', 'cadenza'];

/** Type guard for the two host-rendered view surfaces. */
export function isHostViewSurface(value: unknown): value is HostViewSurface {
	return typeof value === 'string' && (HOST_VIEW_SURFACES as readonly string[]).includes(value);
}

/** The only data accepted for a host view: the BlockView block array the host
 * renders, never a cadenza command/prompt payload or plugin UI. */
export type HostViewBlocks = unknown[];

/**
 * A host-rendered view declared by a data-only or code plugin. The host owns its
 * renderer; a code plugin may later update/remove that declared view through the
 * brokered `ui:hostView` RPC methods.
 */
export interface HostViewContribution {
	id: string;
	localId: string;
	pluginId: string;
	surface: HostViewSurface;
	title: string;
	description?: string;
	blocks?: HostViewBlocks;
}
/** A metadata-only virtual grouping supplied by a plugin. Rules use a deliberately
 * small `*` wildcard grammar; patterns are never compiled as user RegExp. */
export interface GroupingRule {
	match: { toolType?: string; cwdGlob?: string; namePattern?: string };
	group: string;
	parentGroup?: string;
}

export interface GroupingContribution {
	id: string;
	localId: string;
	pluginId: string;
	pluginName: string;
	label: string;
	description?: string;
	rules?: GroupingRule[];
}

/** Session metadata used to evaluate a declarative virtual grouping. */
export interface GroupingSessionMetadata {
	id: string;
	name?: string;
	toolType?: string;
	cwd?: string;
}

/** Safe, linear wildcard matching: `*` matches any characters, everything else is literal. */
export function matchesGroupingPattern(value: string, pattern: string): boolean {
	const parts = pattern.split('*');
	let offset = 0;
	if (!pattern.startsWith('*')) {
		if (!value.startsWith(parts[0])) return false;
		offset = parts[0].length;
	}
	for (let index = pattern.startsWith('*') ? 0 : 1; index < parts.length; index += 1) {
		const part = parts[index];
		if (!part) continue;
		const found = value.indexOf(part, offset);
		if (found === -1) return false;
		offset = found + part.length;
	}
	return pattern.endsWith('*') || offset === value.length;
}

export function groupingRuleMatches(session: GroupingSessionMetadata, rule: GroupingRule): boolean {
	const { toolType, cwdGlob, namePattern } = rule.match;
	return (
		(toolType === undefined || session.toolType === toolType) &&
		(cwdGlob === undefined || matchesGroupingPattern(session.cwd ?? '', cwdGlob)) &&
		(namePattern === undefined || matchesGroupingPattern(session.name ?? '', namePattern))
	);
}

/** All contributions a single plugin declared, plus any per-item errors. */
export interface PluginContributions {
	themes: ThemeContribution[];
	iconPacks: IconPackContribution[];
	crewPersonaPacks: CrewPersonaPackContribution[];
	prompts: PromptContribution[];
	settings: SettingContribution[];
	commandMacros: CommandMacroContribution[];
	cueTriggers: CueTriggerContribution[];
	commands: CommandContribution[];
	panels: PanelContribution[];
	agents: AgentContribution[];
	tools: AgentToolContribution[];
	keybindings: KeybindingContribution[];
	uiItems: UiItemContribution[];
	hostViews: HostViewContribution[];
	groupings: GroupingContribution[];
	/** Human-readable reasons individual contributions were dropped. */
	errors: string[];
}

/** Contributions aggregated across every active plugin. */
export interface AggregatedContributions {
	themes: ThemeContribution[];
	iconPacks: IconPackContribution[];
	crewPersonaPacks: CrewPersonaPackContribution[];
	prompts: PromptContribution[];
	settings: SettingContribution[];
	commandMacros: CommandMacroContribution[];
	cueTriggers: CueTriggerContribution[];
	commands: CommandContribution[];
	panels: PanelContribution[];
	agents: AgentContribution[];
	tools: AgentToolContribution[];
	keybindings: KeybindingContribution[];
	uiItems: UiItemContribution[];
	hostViews: HostViewContribution[];
	groupings: GroupingContribution[];
	/** Per-plugin errors keyed by plugin id (only plugins with errors appear). */
	errorsByPlugin: Record<string, string[]>;
}

/** Local-id shape for a contribution: kebab/dotted, starts with a letter. */
const LOCAL_ID_PATTERN = /^[a-z][a-z0-9]*([._-][a-z0-9]+)*$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.trim() !== '';
}

function namespaced(pluginId: string, localId: string): string {
	return `${pluginId}/${localId}`;
}

function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

/**
 * Validate and collect one plugin's Tier 0 contributions. Invalid individual
 * items are dropped with an error message rather than failing the whole plugin -
 * a typo in one theme should not hide a plugin's good prompts.
 */
export function collectContributions(manifest: PluginManifest): PluginContributions {
	const out: PluginContributions = {
		themes: [],
		iconPacks: [],
		crewPersonaPacks: [],
		prompts: [],
		settings: [],
		commandMacros: [],
		cueTriggers: [],
		commands: [],
		panels: [],
		agents: [],
		tools: [],
		keybindings: [],
		uiItems: [],
		hostViews: [],
		groupings: [],
		errors: [],
	};
	const contributes = manifest.contributes;
	if (!contributes) return out;
	const pluginId = manifest.id;
	// commands and panels run plugin code; only tier >= 1 may declare them.
	const isCodeTier = manifest.tier >= 1;

	for (const raw of asArray(contributes.themes)) {
		const t = parseTheme(pluginId, raw, out.errors);
		if (t) out.themes.push(t);
	}
	for (const raw of asArray(contributes.iconPacks)) {
		const pack = parseIconPack(pluginId, raw, out.errors);
		if (pack) out.iconPacks.push(pack);
	}
	if (contributes.crewPersonaPacks !== undefined) {
		collectCrewPersonaPacks(
			pluginId,
			contributes.crewPersonaPacks,
			out.crewPersonaPacks,
			out.errors
		);
	}
	for (const raw of asArray(contributes.prompts)) {
		const p = parsePrompt(pluginId, raw, out.errors);
		if (p) out.prompts.push(p);
	}
	for (const raw of asArray(contributes.settings)) {
		const s = parseSetting(pluginId, raw, out.errors);
		if (s) out.settings.push(s);
	}
	for (const raw of asArray(contributes.commandMacros)) {
		const m = parseCommandMacro(pluginId, raw, out.errors);
		if (m) out.commandMacros.push(m);
	}
	for (const raw of asArray(contributes.cueTriggers)) {
		const t = parseCueTrigger(pluginId, raw, out.errors);
		if (t) out.cueTriggers.push(t);
	}
	for (const raw of asArray(contributes.groupings)) {
		const grouping = parseGrouping(pluginId, manifest.name, raw, out.errors);
		if (grouping) out.groupings.push(grouping);
	}
	if (contributes.commands !== undefined) {
		if (!isCodeTier) {
			out.errors.push(`[${pluginId}] commands require tier >= 1 (they run plugin code)`);
		} else {
			for (const raw of asArray(contributes.commands)) {
				const cmd = parseCommand(pluginId, raw, out.errors);
				if (cmd) out.commands.push(cmd);
			}
		}
	}
	if (contributes.panels !== undefined) {
		if (!isCodeTier) {
			out.errors.push(`[${pluginId}] panels require tier >= 1 (they run plugin UI)`);
		} else {
			for (const raw of asArray(contributes.panels)) {
				const panel = parsePanel(pluginId, raw, out.errors);
				if (panel) out.panels.push(panel);
			}
		}
	}
	if (contributes.agents !== undefined) {
		if (!isCodeTier) {
			out.errors.push(`[${pluginId}] agents require tier >= 1 (they launch a CLI)`);
		} else {
			for (const raw of asArray(contributes.agents)) {
				const agent = parseAgent(pluginId, raw, out.errors);
				if (agent) out.agents.push(agent);
			}
		}
	}
	if (contributes.tools !== undefined) {
		if (!isCodeTier) {
			out.errors.push(`[${pluginId}] tools require tier >= 1 (they run plugin code)`);
		} else {
			for (const raw of asArray(contributes.tools)) {
				const tool = parseTool(pluginId, raw, out.errors);
				if (tool) out.tools.push(tool);
			}
		}
	}
	if (contributes.keybindings !== undefined) {
		if (!isCodeTier) {
			out.errors.push(`[${pluginId}] keybindings require tier >= 1 (they invoke plugin commands)`);
		} else {
			for (const raw of asArray(contributes.keybindings)) {
				const kb = parseKeybinding(pluginId, raw, out.errors);
				if (kb) out.keybindings.push(kb);
			}
		}
	}
	if (contributes.uiItems !== undefined) {
		if (!isCodeTier) {
			out.errors.push(`[${pluginId}] uiItems require tier >= 1 (they invoke plugin commands)`);
		} else {
			for (const raw of asArray(contributes.uiItems)) {
				const item = parseUiItem(pluginId, raw, out.errors);
				if (item) out.uiItems.push(item);
			}
		}
	}
	if (contributes.hostViews !== undefined) {
		for (const raw of asArray(contributes.hostViews)) {
			const hostView = parseHostView(pluginId, raw, out.errors);
			if (hostView) out.hostViews.push(hostView);
		}
	}
	return out;
}

/**
 * Aggregate contributions across active plugins. On a namespaced-id collision
 * (should be impossible since ids are plugin-scoped, but defended anyway) the
 * first wins and the duplicate is recorded as an error. Pass `hasCapabilityFor`
 * (the verified per-plugin grants) to gate capability-scoped contributions
 * (`ui:contribute` items, `ui:panel` panels) DURING aggregation - the secure
 * default for the production path, so a render host can't forget to filter.
 */
export function aggregateContributions(
	manifests: PluginManifest[],
	hasCapabilityFor?: (pluginId: string, capability: PluginCapability) => boolean
): AggregatedContributions {
	const agg: AggregatedContributions = {
		themes: [],
		iconPacks: [],
		crewPersonaPacks: [],
		prompts: [],
		settings: [],
		commandMacros: [],
		cueTriggers: [],
		commands: [],
		panels: [],
		agents: [],
		tools: [],
		keybindings: [],
		uiItems: [],
		hostViews: [],
		groupings: [],
		errorsByPlugin: {},
	};
	const seen = new Set<string>();
	const pushUnique = <T extends { id: string; pluginId: string }>(
		bucket: string,
		list: T[],
		item: T
	): void => {
		// Uniqueness is per contribution TYPE: one plugin may legitimately reuse a
		// localId across types (a keybinding bound to its own command, or a tool
		// sharing a command's name), so key the dedup by bucket, not id alone.
		const key = `${bucket}:${item.id}`;
		if (seen.has(key)) {
			(agg.errorsByPlugin[item.pluginId] ??= []).push(
				`duplicate ${bucket} contribution id "${item.id}"`
			);
			return;
		}
		seen.add(key);
		list.push(item);
	};

	for (const manifest of manifests) {
		const collected = collectContributions(manifest);
		const c = hasCapabilityFor
			? gateContributions(collected, (cap) => hasCapabilityFor(manifest.id, cap))
			: collected;
		if (c.errors.length > 0) {
			(agg.errorsByPlugin[manifest.id] ??= []).push(...c.errors);
		}
		c.themes.forEach((t) => pushUnique('themes', agg.themes, t));
		c.iconPacks.forEach((pack) => pushUnique('iconPacks', agg.iconPacks, pack));
		c.crewPersonaPacks.forEach((pack) =>
			pushUnique('crewPersonaPacks', agg.crewPersonaPacks, pack)
		);
		c.prompts.forEach((p) => pushUnique('prompts', agg.prompts, p));
		c.settings.forEach((s) => pushUnique('settings', agg.settings, s));
		c.commandMacros.forEach((m) => pushUnique('commandMacros', agg.commandMacros, m));
		c.cueTriggers.forEach((t) => pushUnique('cueTriggers', agg.cueTriggers, t));
		c.commands.forEach((cmd) => pushUnique('commands', agg.commands, cmd));
		c.panels.forEach((panel) => pushUnique('panels', agg.panels, panel));
		c.agents.forEach((agent) => pushUnique('agents', agg.agents, agent));
		c.tools.forEach((t) => pushUnique('tools', agg.tools, t));
		c.keybindings.forEach((k) => pushUnique('keybindings', agg.keybindings, k));
		c.uiItems.forEach((item) => {
			// Defense in depth: collection already validates the raw surface, but
			// aggregation is the last shared registry boundary before IPC exposes
			// these records to every renderer. Never trust a forged intermediate
			// object or a future collection path to have done that validation.
			const mount = validatePluginUiMount({
				pluginId: item.pluginId,
				tier: 'ui:contribute',
				target: item.surface,
			});
			if (!mount.allowed) {
				(agg.errorsByPlugin[item.pluginId] ??= []).push(mount.error);
				return;
			}
			pushUnique('uiItems', agg.uiItems, item);
		});
		c.hostViews.forEach((view) => pushUnique('hostViews', agg.hostViews, view));
		c.groupings.forEach((grouping) => pushUnique('groupings', agg.groupings, grouping));
	}
	return agg;
}

function parseLocalId(
	pluginId: string,
	raw: Record<string, unknown>,
	errors: string[]
): string | null {
	const localId = raw.id;
	if (!isNonEmptyString(localId)) {
		errors.push(`[${pluginId}] contribution is missing a string id`);
		return null;
	}
	if (!LOCAL_ID_PATTERN.test(localId)) {
		errors.push(`[${pluginId}] contribution id "${localId}" is not a valid id`);
		return null;
	}
	return localId;
}

function parseTheme(pluginId: string, raw: unknown, errors: string[]): ThemeContribution | null {
	if (!isPlainObject(raw)) {
		errors.push(`[${pluginId}] a theme contribution is not an object`);
		return null;
	}
	const localId = parseLocalId(pluginId, raw, errors);
	if (!localId) return null;
	if (!isNonEmptyString(raw.name)) {
		errors.push(`[${pluginId}] theme "${localId}" is missing a name`);
		return null;
	}
	if (raw.mode !== 'light' && raw.mode !== 'dark') {
		errors.push(`[${pluginId}] theme "${localId}" mode must be "light" or "dark"`);
		return null;
	}
	if (!isPlainObject(raw.colors)) {
		errors.push(`[${pluginId}] theme "${localId}" is missing a colors object`);
		return null;
	}
	// Theme colors end up in CSS text (`<style>` blocks), so a value that is not a
	// plain color could close its rule and add rules of its own. One bad value
	// drops only that key (the base palette fills it), never the whole theme.
	const colors: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw.colors)) {
		if (typeof v !== 'string') continue;
		if (isStrictCssColor(v)) {
			colors[k] = v;
		} else {
			errors.push(
				`[${pluginId}] theme "${localId}" color "${k}" must be a hex, rgb(), hsl() or named CSS color; it was dropped`
			);
		}
	}
	if (Object.keys(colors).length === 0) {
		errors.push(`[${pluginId}] theme "${localId}" has no valid colors`);
		return null;
	}
	return {
		id: namespaced(pluginId, localId),
		localId,
		pluginId,
		name: raw.name.trim(),
		mode: raw.mode,
		colors,
	};
}

const MAX_SVG_PATH_LENGTH = 4096;
const SVG_PATH_DATA_PATTERN = /^[MmLlHhVvCcSsQqTtAaZz0-9 ,.+\-eE]+$/;
const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const SVG_NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function parseSvgViewBox(
	pluginId: string,
	packLocalId: string,
	iconLocalId: string,
	value: unknown,
	errors: string[]
): string | undefined | null {
	if (value === undefined) return undefined;
	if (typeof value !== 'string') {
		errors.push(
			`[${pluginId}] icon pack "${packLocalId}" icon "${iconLocalId}" viewBox must be four numbers`
		);
		return null;
	}
	const parts = value.trim().split(/[ ,]+/);
	if (
		parts.length !== 4 ||
		parts.some((part) => !SVG_NUMBER_PATTERN.test(part) || !Number.isFinite(Number(part)))
	) {
		errors.push(
			`[${pluginId}] icon pack "${packLocalId}" icon "${iconLocalId}" viewBox must be four numbers`
		);
		return null;
	}
	return value.trim();
}

function parseIconPackIcon(
	pluginId: string,
	packId: string,
	packLocalId: string,
	raw: unknown,
	errors: string[]
): IconPackIconContribution | null {
	if (!isPlainObject(raw)) {
		errors.push(`[${pluginId}] an icon pack icon is not an object`);
		return null;
	}
	const localId = parseLocalId(pluginId, raw, errors);
	if (!localId) return null;
	if (!isNonEmptyString(raw.label)) {
		errors.push(`[${pluginId}] icon pack "${packLocalId}" icon "${localId}" is missing a label`);
		return null;
	}
	if (
		!isNonEmptyString(raw.path) ||
		raw.path.length > MAX_SVG_PATH_LENGTH ||
		!SVG_PATH_DATA_PATTERN.test(raw.path)
	) {
		errors.push(
			`[${pluginId}] icon pack "${packLocalId}" icon "${localId}" path must be safe SVG path data`
		);
		return null;
	}
	const viewBox = parseSvgViewBox(pluginId, packLocalId, localId, raw.viewBox, errors);
	if (viewBox === null) return null;
	return {
		id: namespaced(packId, localId),
		localId,
		label: raw.label.trim(),
		path: raw.path,
		...(viewBox !== undefined ? { viewBox } : {}),
	};
}

function parseIconPackColor(
	pluginId: string,
	packId: string,
	packLocalId: string,
	raw: unknown,
	errors: string[]
): IconPackColorContribution | null {
	if (!isPlainObject(raw)) {
		errors.push(`[${pluginId}] an icon pack color is not an object`);
		return null;
	}
	const localId = parseLocalId(pluginId, raw, errors);
	if (!localId) return null;
	if (!isNonEmptyString(raw.label)) {
		errors.push(`[${pluginId}] icon pack "${packLocalId}" color "${localId}" is missing a label`);
		return null;
	}
	if (!isNonEmptyString(raw.value) || !HEX_COLOR_PATTERN.test(raw.value)) {
		errors.push(
			`[${pluginId}] icon pack "${packLocalId}" color "${localId}" value must be #rrggbb`
		);
		return null;
	}
	return {
		id: namespaced(packId, localId),
		localId,
		label: raw.label.trim(),
		value: raw.value,
	};
}

function parseIconPack(
	pluginId: string,
	raw: unknown,
	errors: string[]
): IconPackContribution | null {
	if (!isPlainObject(raw)) {
		errors.push(`[${pluginId}] an icon pack contribution is not an object`);
		return null;
	}
	const localId = parseLocalId(pluginId, raw, errors);
	if (!localId) return null;
	if (!isNonEmptyString(raw.label)) {
		errors.push(`[${pluginId}] icon pack "${localId}" is missing a label`);
		return null;
	}
	const id = namespaced(pluginId, localId);
	const icons: IconPackIconContribution[] = [];
	const colors: IconPackColorContribution[] = [];
	const iconIds = new Set<string>();
	const colorIds = new Set<string>();

	if (raw.icons !== undefined && !Array.isArray(raw.icons)) {
		errors.push(`[${pluginId}] icon pack "${localId}" icons must be an array`);
	} else {
		for (const item of asArray(raw.icons)) {
			const icon = parseIconPackIcon(pluginId, id, localId, item, errors);
			if (!icon) continue;
			if (iconIds.has(icon.id)) {
				errors.push(`[${pluginId}] icon pack "${localId}" has duplicate icon id "${icon.localId}"`);
				continue;
			}
			iconIds.add(icon.id);
			icons.push(icon);
		}
	}
	if (raw.colors !== undefined && !Array.isArray(raw.colors)) {
		errors.push(`[${pluginId}] icon pack "${localId}" colors must be an array`);
	} else {
		for (const item of asArray(raw.colors)) {
			const color = parseIconPackColor(pluginId, id, localId, item, errors);
			if (!color) continue;
			if (colorIds.has(color.id)) {
				errors.push(
					`[${pluginId}] icon pack "${localId}" has duplicate color id "${color.localId}"`
				);
				continue;
			}
			colorIds.add(color.id);
			colors.push(color);
		}
	}
	if (icons.length === 0 && colors.length === 0) {
		errors.push(`[${pluginId}] icon pack "${localId}" has no valid icons or colors`);
		return null;
	}
	return { id, localId, pluginId, label: raw.label.trim(), icons, colors };
}

const CREW_RESERVED_SLUG_SET: ReadonlySet<string> = new Set<string>(
	CREW_RESERVED_BUILTIN_PERSONA_SLUGS
);
const CREW_BANTER_KIND_SET: ReadonlySet<string> = new Set<string>(CREW_PERSONA_PACK_BANTER_KINDS);
const CREW_ALLOWED_PLACEHOLDER_SET: ReadonlySet<string> = new Set<string>(
	CREW_PERSONA_PACK_ALLOWED_PLACEHOLDERS
);
const CREW_PROTO_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const CREW_FORBIDDEN_PACK_KEYS: ReadonlySet<string> = new Set([
	'prompt',
	'prompts',
	'systemprompt',
	'system_prompt',
	'skill',
	'skills',
	'command',
	'commands',
	'vv',
	'vvweight',
	'vv_weight',
	'vvmultiplier',
	'vv_multiplier',
	'vvhook',
	'vv_hook',
	'vvhooks',
	'vv_hooks',
	'gate',
	'gates',
	'rigor',
	'autonomy',
	'hook',
	'hooks',
	'script',
	'code',
	'entry',
	'flavortargetpersonaid',
	'flavor_target_persona_id',
	'overlaytarget',
	'overlay_target',
	'overrides',
	'official',
	'isofficial',
	'is_official',
	'verified',
	'isverified',
	'is_verified',
	'builtin',
	'isbuiltin',
	'is_builtin',
	'firstparty',
	'first_party',
	'badge',
	'badges',
	'trust',
	'trustbadge',
	'trust_badge',
	'provenance',
]);

const CREW_BIDI_AND_CONTROL_RE =
	/[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const CREW_MARKDOWN_URL_RE = /!?\[[^\]]*\]\([^)]*\)/;
const CREW_URL_SCHEME_RE = /\b(?:https?|ftp|file|data|javascript|vbscript):/i;
const CREW_PERSONA_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{1,47}$/;
const CREW_SVG_COMMAND_RE = /[MmLlHhVvCcSsQqTtAaZz]/g;
const CREW_SVG_ARC_RE = /[Aa]/g;

function utf8ByteLength(value: string): number {
	let bytes = 0;
	for (let i = 0; i < value.length; i += 1) {
		const cp = value.codePointAt(i);
		if (cp === undefined) continue;
		if (cp <= 0x7f) {
			bytes += 1;
		} else if (cp <= 0x7ff) {
			bytes += 2;
		} else if (cp <= 0xffff) {
			bytes += 3;
		} else {
			bytes += 4;
			i += 1;
		}
	}
	return bytes;
}

function findPrototypePollutionKey(value: unknown, depth = 0): string | null {
	if (depth > 16 || value === null || typeof value !== 'object') return null;
	if (Array.isArray(value)) {
		for (const item of value) {
			const hit = findPrototypePollutionKey(item, depth + 1);
			if (hit) return hit;
		}
		return null;
	}
	for (const key of Object.getOwnPropertyNames(value)) {
		if (CREW_PROTO_KEYS.has(key)) return key;
		const hit = findPrototypePollutionKey((value as Record<string, unknown>)[key], depth + 1);
		if (hit) return hit;
	}
	return null;
}

function findForbiddenCrewPackField(obj: Record<string, unknown>): string | null {
	for (const key of Object.getOwnPropertyNames(obj)) {
		if (CREW_FORBIDDEN_PACK_KEYS.has(key.toLowerCase())) {
			return key;
		}
	}
	return null;
}

function stripBidiAndControl(value: string): string {
	return value.replace(CREW_BIDI_AND_CONTROL_RE, '').trim();
}

function parseCrewPackSvgIcon(
	pluginId: string,
	packLocalId: string,
	personaLocalId: string,
	rawIcon: unknown,
	errors: string[]
): CrewPersonaPackIconContribution | null {
	if (!isPlainObject(rawIcon)) {
		errors.push(
			`[${pluginId}] crew persona pack "${packLocalId}" persona "${personaLocalId}" badgeIcon must be an object`
		);
		return null;
	}
	const forbidden = findForbiddenCrewPackField(rawIcon);
	if (forbidden) {
		errors.push(
			`[${pluginId}] crew persona pack "${packLocalId}" persona "${personaLocalId}" badgeIcon contains forbidden field "${forbidden}"`
		);
		return null;
	}
	const rawPath = rawIcon.path ?? rawIcon.d;
	if (!isNonEmptyString(rawPath)) {
		errors.push(
			`[${pluginId}] crew persona pack "${packLocalId}" persona "${personaLocalId}" badgeIcon path is required`
		);
		return null;
	}
	const pathData = rawPath.trim();
	if (utf8ByteLength(pathData) > CREW_PERSONA_PACK_LIMITS.maxSvgPathBytes) {
		errors.push(
			`[${pluginId}] crew persona pack "${packLocalId}" persona "${personaLocalId}" badgeIcon path exceeds ${CREW_PERSONA_PACK_LIMITS.maxSvgPathBytes} bytes`
		);
		return null;
	}
	if (!SVG_PATH_DATA_PATTERN.test(pathData)) {
		errors.push(
			`[${pluginId}] crew persona pack "${packLocalId}" persona "${personaLocalId}" badgeIcon path must be safe SVG path data`
		);
		return null;
	}
	const commands = pathData.match(CREW_SVG_COMMAND_RE) ?? [];
	if (commands.length === 0 || commands.length > CREW_PERSONA_PACK_LIMITS.maxSvgCommands) {
		errors.push(
			`[${pluginId}] crew persona pack "${packLocalId}" persona "${personaLocalId}" badgeIcon path must contain 1..${CREW_PERSONA_PACK_LIMITS.maxSvgCommands} SVG commands`
		);
		return null;
	}
	const arcs = pathData.match(CREW_SVG_ARC_RE) ?? [];
	if (arcs.length > CREW_PERSONA_PACK_LIMITS.maxSvgArcs) {
		errors.push(
			`[${pluginId}] crew persona pack "${packLocalId}" persona "${personaLocalId}" badgeIcon path exceeds ${CREW_PERSONA_PACK_LIMITS.maxSvgArcs} arc commands`
		);
		return null;
	}

	let viewBox = '0 0 24 24';
	if (rawIcon.viewBox !== undefined) {
		if (typeof rawIcon.viewBox !== 'string') {
			errors.push(
				`[${pluginId}] crew persona pack "${packLocalId}" persona "${personaLocalId}" badgeIcon viewBox must be four bounded numbers`
			);
			return null;
		}
		const trimmed = rawIcon.viewBox.trim();
		const parts = trimmed.split(/[ ,]+/);
		if (parts.length !== 4 || parts.some((part) => !SVG_NUMBER_PATTERN.test(part))) {
			errors.push(
				`[${pluginId}] crew persona pack "${packLocalId}" persona "${personaLocalId}" badgeIcon viewBox must be four bounded numbers`
			);
			return null;
		}
		const nums = parts.map((part) => Number(part));
		const [minX, minY, width, height] = nums;
		if (
			nums.some(
				(n) => !Number.isFinite(n) || Math.abs(n) > CREW_PERSONA_PACK_LIMITS.maxViewBoxAbs
			) ||
			width <= 0 ||
			height <= 0
		) {
			errors.push(
				`[${pluginId}] crew persona pack "${packLocalId}" persona "${personaLocalId}" badgeIcon viewBox must have positive dimensions and max(|v|) <= ${CREW_PERSONA_PACK_LIMITS.maxViewBoxAbs}`
			);
			return null;
		}
		viewBox = `${minX} ${minY} ${width} ${height}`;
	}

	return { path: pathData, viewBox };
}

function validateCrewPackBanterLine(
	pluginId: string,
	packLocalId: string,
	personaLocalId: string,
	rawLine: unknown,
	errors: string[]
): string | null {
	if (typeof rawLine !== 'string') {
		errors.push(
			`[${pluginId}] crew persona pack "${packLocalId}" persona "${personaLocalId}" banter entry must be a string`
		);
		return null;
	}
	const cleaned = stripBidiAndControl(rawLine);
	if (cleaned.length === 0 || cleaned.length > CREW_PERSONA_PACK_LIMITS.maxBanterChars) {
		errors.push(
			`[${pluginId}] crew persona pack "${packLocalId}" persona "${personaLocalId}" banter line must be 1..${CREW_PERSONA_PACK_LIMITS.maxBanterChars} chars`
		);
		return null;
	}
	if (
		cleaned.includes('<') ||
		cleaned.includes('>') ||
		CREW_MARKDOWN_URL_RE.test(cleaned) ||
		CREW_URL_SCHEME_RE.test(cleaned)
	) {
		errors.push(
			`[${pluginId}] crew persona pack "${packLocalId}" persona "${personaLocalId}" banter line must be plain text without HTML or URLs`
		);
		return null;
	}
	// Validate strict placeholder allowlist ({persona}, {count}, {streak} only) and reject stray braces.
	const strippedPlaceholders = cleaned.replace(/\{[^}]*\}/g, (token) => {
		return CREW_ALLOWED_PLACEHOLDER_SET.has(token) ? '' : '__DISALLOWED_PLACEHOLDER__';
	});
	if (
		strippedPlaceholders.includes('__DISALLOWED_PLACEHOLDER__') ||
		strippedPlaceholders.includes('{') ||
		strippedPlaceholders.includes('}')
	) {
		errors.push(
			`[${pluginId}] crew persona pack "${packLocalId}" persona "${personaLocalId}" banter line uses disallowed placeholder (allowed: {persona}, {count}, {streak})`
		);
		return null;
	}
	return cleaned;
}

function parseCrewPackBanter(
	pluginId: string,
	packLocalId: string,
	personaLocalId: string,
	rawBanter: unknown,
	errors: string[]
): Partial<Record<CrewPersonaPackBanterKind, string[]>> | null {
	if (rawBanter === undefined) return {};
	if (!isPlainObject(rawBanter)) {
		errors.push(
			`[${pluginId}] crew persona pack "${packLocalId}" persona "${personaLocalId}" banter must be an object`
		);
		return null;
	}
	const forbidden = findForbiddenCrewPackField(rawBanter);
	if (forbidden) {
		errors.push(
			`[${pluginId}] crew persona pack "${packLocalId}" persona "${personaLocalId}" banter contains forbidden field "${forbidden}"`
		);
		return null;
	}

	const byKind = new Map<CrewPersonaPackBanterKind, string[]>();
	let totalCount = 0;

	for (const key of Object.getOwnPropertyNames(rawBanter)) {
		if (CREW_PROTO_KEYS.has(key)) {
			errors.push(
				`[${pluginId}] crew persona pack "${packLocalId}" persona "${personaLocalId}" banter contains forbidden prototype key "${key}"`
			);
			return null;
		}
		if (!CREW_BANTER_KIND_SET.has(key)) {
			errors.push(
				`[${pluginId}] crew persona pack "${packLocalId}" persona "${personaLocalId}" banter kind "${key}" is invalid`
			);
			continue;
		}
		const rawLines = rawBanter[key];
		if (!Array.isArray(rawLines)) {
			errors.push(
				`[${pluginId}] crew persona pack "${packLocalId}" persona "${personaLocalId}" banter.${key} must be an array`
			);
			continue;
		}
		const validLines: string[] = [];
		for (const item of rawLines) {
			if (totalCount >= CREW_PERSONA_PACK_LIMITS.maxBanterTemplatesPerPersona) {
				errors.push(
					`[${pluginId}] crew persona pack "${packLocalId}" persona "${personaLocalId}" exceeds ${CREW_PERSONA_PACK_LIMITS.maxBanterTemplatesPerPersona} banter templates`
				);
				break;
			}
			const line = validateCrewPackBanterLine(pluginId, packLocalId, personaLocalId, item, errors);
			if (line !== null) {
				validLines.push(line);
				totalCount += 1;
			}
		}
		if (validLines.length > 0) {
			byKind.set(key as CrewPersonaPackBanterKind, validLines);
		}
	}

	const safeRecord = Object.create(null) as Partial<Record<CrewPersonaPackBanterKind, string[]>>;
	for (const [kind, lines] of byKind.entries()) {
		safeRecord[kind] = lines;
	}
	return Object.assign({}, safeRecord);
}

function parseCrewPersonaPackPersona(
	pluginId: string,
	packId: string,
	packLocalId: string,
	raw: unknown,
	errors: string[]
): CrewPersonaPackPersonaContribution | null {
	if (!isPlainObject(raw)) {
		errors.push(`[${pluginId}] crew persona pack "${packLocalId}" persona entry is not an object`);
		return null;
	}
	const protoKey = findPrototypePollutionKey(raw);
	if (protoKey) {
		errors.push(
			`[${pluginId}] crew persona pack "${packLocalId}" persona rejected forbidden prototype key "${protoKey}"`
		);
		return null;
	}
	const forbidden = findForbiddenCrewPackField(raw);
	if (forbidden) {
		errors.push(
			`[${pluginId}] crew persona pack "${packLocalId}" persona rejected forbidden field "${forbidden}"`
		);
		return null;
	}
	if (typeof raw.id !== 'string') {
		errors.push(`[${pluginId}] crew persona pack "${packLocalId}" persona id must be a string`);
		return null;
	}
	const rawId = raw.id.trim().toLowerCase();
	if (!CREW_PERSONA_SLUG_PATTERN.test(rawId)) {
		errors.push(
			`[${pluginId}] crew persona pack "${packLocalId}" persona id "${raw.id}" is invalid`
		);
		return null;
	}
	if (CREW_RESERVED_SLUG_SET.has(rawId)) {
		errors.push(
			`[${pluginId}] crew persona pack "${packLocalId}" persona "${rawId}" collides with a reserved built-in Crew slug and was rejected`
		);
		return null;
	}
	if (!isNonEmptyString(raw.displayName)) {
		errors.push(
			`[${pluginId}] crew persona pack "${packLocalId}" persona "${rawId}" is missing a displayName`
		);
		return null;
	}
	const displayName = stripBidiAndControl(raw.displayName).slice(
		0,
		CREW_PERSONA_PACK_LIMITS.maxLabelChars
	);
	if (!displayName) {
		errors.push(
			`[${pluginId}] crew persona pack "${packLocalId}" persona "${rawId}" displayName is empty after sanitization`
		);
		return null;
	}
	if (!isNonEmptyString(raw.accentColor) || !HEX_COLOR_PATTERN.test(raw.accentColor.trim())) {
		errors.push(
			`[${pluginId}] crew persona pack "${packLocalId}" persona "${rawId}" accentColor must be #rrggbb`
		);
		return null;
	}
	const badgeIcon = parseCrewPackSvgIcon(pluginId, packLocalId, rawId, raw.badgeIcon, errors);
	if (!badgeIcon) return null;

	const banter = parseCrewPackBanter(
		pluginId,
		packLocalId,
		rawId,
		raw.banter ?? raw.banterLines,
		errors
	);
	if (banter === null) return null;

	const alterEgos: CrewPersonaPackAlterEgoContribution[] = [];
	if (raw.alterEgos !== undefined) {
		if (!Array.isArray(raw.alterEgos)) {
			errors.push(
				`[${pluginId}] crew persona pack "${packLocalId}" persona "${rawId}" alterEgos must be an array`
			);
		} else {
			for (const entry of raw.alterEgos.slice(0, CREW_PERSONA_PACK_LIMITS.maxAlterEgosPerPersona)) {
				if (!isPlainObject(entry)) continue;
				const alterForbidden = findForbiddenCrewPackField(entry);
				if (alterForbidden) {
					errors.push(
						`[${pluginId}] crew persona pack "${packLocalId}" persona "${rawId}" alterEgo rejected forbidden field "${alterForbidden}"`
					);
					continue;
				}
				const aId = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : '';
				const aName = typeof entry.name === 'string' ? stripBidiAndControl(entry.name) : '';
				if (LOCAL_ID_PATTERN.test(aId) && aName.length > 0 && aName.length <= 40) {
					alterEgos.push({ id: aId, name: aName });
				}
			}
		}
	}

	const handle = isNonEmptyString(raw.handle)
		? stripBidiAndControl(raw.handle).slice(0, CREW_PERSONA_PACK_LIMITS.maxLabelChars)
		: undefined;
	const squad = isNonEmptyString(raw.squad)
		? stripBidiAndControl(raw.squad).slice(0, 48)
		: undefined;
	const roleSummary = isNonEmptyString(raw.roleSummary)
		? stripBidiAndControl(raw.roleSummary).slice(0, CREW_PERSONA_PACK_LIMITS.maxRoleSummaryChars)
		: undefined;

	return {
		id: namespaced(packId, rawId),
		localId: rawId,
		displayName,
		...(handle ? { handle } : {}),
		...(squad ? { squad } : {}),
		...(roleSummary ? { roleSummary } : {}),
		accentColor: raw.accentColor.trim(),
		badgeIcon,
		alterEgos,
		banter,
	};
}

function parseCrewPersonaPack(
	pluginId: string,
	raw: unknown,
	errors: string[]
): CrewPersonaPackContribution | null {
	if (!isPlainObject(raw)) {
		errors.push(`[${pluginId}] a crewPersonaPacks contribution is not an object`);
		return null;
	}
	const protoKey = findPrototypePollutionKey(raw);
	if (protoKey) {
		errors.push(`[${pluginId}] crewPersonaPacks rejected forbidden prototype key "${protoKey}"`);
		return null;
	}
	const byteLength = serializedJsonByteLength(raw);
	if (byteLength === null || byteLength > CREW_PERSONA_PACK_LIMITS.maxManifestBytes) {
		errors.push(
			`[${pluginId}] crewPersonaPacks entry exceeds ${CREW_PERSONA_PACK_LIMITS.maxManifestBytes} byte cap`
		);
		return null;
	}
	const forbidden = findForbiddenCrewPackField(raw);
	if (forbidden) {
		errors.push(`[${pluginId}] crewPersonaPacks entry rejected forbidden field "${forbidden}"`);
		return null;
	}
	const localId = parseLocalId(pluginId, raw, errors);
	if (!localId) return null;
	if (!isNonEmptyString(raw.label)) {
		errors.push(`[${pluginId}] crew persona pack "${localId}" is missing a label`);
		return null;
	}
	const label = stripBidiAndControl(raw.label).slice(0, CREW_PERSONA_PACK_LIMITS.maxLabelChars);
	if (!label) {
		errors.push(`[${pluginId}] crew persona pack "${localId}" label is empty after sanitization`);
		return null;
	}
	if (!Array.isArray(raw.personas)) {
		errors.push(`[${pluginId}] crew persona pack "${localId}" personas must be an array`);
		return null;
	}
	if (raw.personas.length > CREW_PERSONA_PACK_LIMITS.maxPersonasPerPack) {
		errors.push(
			`[${pluginId}] crew persona pack "${localId}" exceeds ${CREW_PERSONA_PACK_LIMITS.maxPersonasPerPack} personas per pack`
		);
		return null;
	}

	const id = namespaced(pluginId, localId);
	const personasBySlug = new Map<string, CrewPersonaPackPersonaContribution>();
	for (const rawPersona of raw.personas) {
		const parsed = parseCrewPersonaPackPersona(pluginId, id, localId, rawPersona, errors);
		if (!parsed) continue;
		if (personasBySlug.has(parsed.localId)) {
			errors.push(
				`[${pluginId}] crew persona pack "${localId}" has duplicate persona id "${parsed.localId}"`
			);
			continue;
		}
		personasBySlug.set(parsed.localId, parsed);
	}

	if (personasBySlug.size === 0) {
		errors.push(`[${pluginId}] crew persona pack "${localId}" has no valid personas`);
		return null;
	}

	const description = isNonEmptyString(raw.description)
		? stripBidiAndControl(raw.description).slice(0, CREW_PERSONA_PACK_LIMITS.maxRoleSummaryChars)
		: undefined;

	return {
		id,
		localId,
		pluginId,
		label,
		...(description ? { description } : {}),
		personas: [...personasBySlug.values()],
	};
}

function collectCrewPersonaPacks(
	pluginId: string,
	rawPacks: unknown,
	out: CrewPersonaPackContribution[],
	errors: string[]
): void {
	const protoKey = findPrototypePollutionKey(rawPacks);
	if (protoKey) {
		errors.push(`[${pluginId}] crewPersonaPacks rejected forbidden prototype key "${protoKey}"`);
		return;
	}
	if (!Array.isArray(rawPacks)) {
		errors.push(`[${pluginId}] crewPersonaPacks must be an array`);
		return;
	}
	const totalBytes = serializedJsonByteLength(rawPacks);
	if (totalBytes === null || totalBytes > CREW_PERSONA_PACK_LIMITS.maxManifestBytes) {
		errors.push(
			`[${pluginId}] crewPersonaPacks exceeds ${CREW_PERSONA_PACK_LIMITS.maxManifestBytes} byte manifest cap`
		);
		return;
	}
	if (rawPacks.length > CREW_PERSONA_PACK_LIMITS.maxPacksPerPlugin) {
		errors.push(
			`[${pluginId}] crewPersonaPacks exceeds ${CREW_PERSONA_PACK_LIMITS.maxPacksPerPlugin} packs per plugin`
		);
	}
	const seenPackIds = new Set(out.map((pack) => pack.id));
	for (const raw of rawPacks.slice(0, CREW_PERSONA_PACK_LIMITS.maxPacksPerPlugin)) {
		const pack = parseCrewPersonaPack(pluginId, raw, errors);
		if (!pack) continue;
		if (seenPackIds.has(pack.id)) {
			errors.push(`[${pluginId}] duplicate crew persona pack id "${pack.id}" ignored`);
			continue;
		}
		seenPackIds.add(pack.id);
		out.push(pack);
	}
}

function parsePrompt(pluginId: string, raw: unknown, errors: string[]): PromptContribution | null {
	if (!isPlainObject(raw)) {
		errors.push(`[${pluginId}] a prompt contribution is not an object`);
		return null;
	}
	const localId = parseLocalId(pluginId, raw, errors);
	if (!localId) return null;
	if (!isNonEmptyString(raw.title)) {
		errors.push(`[${pluginId}] prompt "${localId}" is missing a title`);
		return null;
	}
	if (!isNonEmptyString(raw.content)) {
		errors.push(`[${pluginId}] prompt "${localId}" is missing content`);
		return null;
	}
	return {
		id: namespaced(pluginId, localId),
		localId,
		pluginId,
		title: raw.title.trim(),
		content: raw.content,
		...(isNonEmptyString(raw.description) ? { description: raw.description.trim() } : {}),
	};
}

function parseSetting(
	pluginId: string,
	raw: unknown,
	errors: string[]
): SettingContribution | null {
	if (!isPlainObject(raw)) {
		errors.push(`[${pluginId}] a setting contribution is not an object`);
		return null;
	}
	const localId = parseLocalId(pluginId, raw, errors);
	if (!localId) return null;
	if (!isNonEmptyString(raw.key)) {
		errors.push(`[${pluginId}] setting "${localId}" is missing a key`);
		return null;
	}
	const settingKey = raw.key.trim();
	// The declarative path must mirror the runtime settings.set guards: a contributed
	// key is namespaced by the consumer, so reject anything that could escape that
	// namespace or hit a sensitive target - prototype-polluting segments, the feature
	// gate, secret-looking names, or path-style separators/traversal.
	if (/(^|\.)(__proto__|prototype|constructor)(\.|$)/.test(settingKey)) {
		errors.push(`[${pluginId}] setting "${localId}" key uses a reserved prototype segment`);
		return null;
	}
	if (/encorefeatures/i.test(settingKey)) {
		errors.push(`[${pluginId}] setting "${localId}" key may not target the feature gate`);
		return null;
	}
	if (
		/key|token|secret|password|credential|apikey|auth|bearer|oauth|jwt|private|cert|signing/i.test(
			settingKey
		)
	) {
		errors.push(`[${pluginId}] setting "${localId}" key looks secret-bearing and is not allowed`);
		return null;
	}
	if (/[\\/]|\.\./.test(settingKey)) {
		errors.push(`[${pluginId}] setting "${localId}" key may not contain path separators`);
		return null;
	}
	if (raw.type !== 'boolean' && raw.type !== 'string' && raw.type !== 'number') {
		errors.push(`[${pluginId}] setting "${localId}" type must be boolean, string, or number`);
		return null;
	}
	const def = raw.default;
	const defOk =
		(raw.type === 'boolean' && typeof def === 'boolean') ||
		(raw.type === 'string' && typeof def === 'string') ||
		(raw.type === 'number' && typeof def === 'number');
	if (!defOk) {
		errors.push(`[${pluginId}] setting "${localId}" default does not match its type`);
		return null;
	}
	return {
		id: namespaced(pluginId, localId),
		localId,
		pluginId,
		key: raw.key.trim(),
		type: raw.type,
		default: def as boolean | string | number,
		...(isNonEmptyString(raw.description) ? { description: raw.description.trim() } : {}),
	};
}

function parseCommandMacro(
	pluginId: string,
	raw: unknown,
	errors: string[]
): CommandMacroContribution | null {
	if (!isPlainObject(raw)) {
		errors.push(`[${pluginId}] a commandMacro contribution is not an object`);
		return null;
	}
	const localId = parseLocalId(pluginId, raw, errors);
	if (!localId) return null;
	if (!isNonEmptyString(raw.title)) {
		errors.push(`[${pluginId}] commandMacro "${localId}" is missing a title`);
		return null;
	}
	if (!isNonEmptyString(raw.prompt)) {
		errors.push(`[${pluginId}] commandMacro "${localId}" is missing a prompt`);
		return null;
	}
	return {
		id: namespaced(pluginId, localId),
		localId,
		pluginId,
		title: raw.title.trim(),
		prompt: raw.prompt,
		...(isNonEmptyString(raw.description) ? { description: raw.description.trim() } : {}),
	};
}

/** HH:MM 24-hour clock time. */
const DAILY_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

function parseCueTrigger(
	pluginId: string,
	raw: unknown,
	errors: string[]
): CueTriggerContribution | null {
	if (!isPlainObject(raw)) {
		errors.push(`[${pluginId}] a cueTrigger contribution is not an object`);
		return null;
	}
	const localId = parseLocalId(pluginId, raw, errors);
	if (!localId) return null;
	if (!isNonEmptyString(raw.title)) {
		errors.push(`[${pluginId}] cueTrigger "${localId}" is missing a title`);
		return null;
	}

	const sched = isPlainObject(raw.schedule) ? raw.schedule : undefined;
	if (!sched) {
		errors.push(`[${pluginId}] cueTrigger "${localId}" is missing a schedule`);
		return null;
	}
	let schedule: CueTriggerContribution['schedule'];
	if (sched.kind === 'interval') {
		const every = sched.everyMinutes;
		if (typeof every !== 'number' || !Number.isFinite(every) || every < 1) {
			errors.push(`[${pluginId}] cueTrigger "${localId}" everyMinutes must be a number >= 1`);
			return null;
		}
		schedule = { kind: 'interval', everyMinutes: Math.floor(every) };
	} else if (sched.kind === 'dailyTimes') {
		const times = Array.isArray(sched.times)
			? sched.times.filter((t): t is string => typeof t === 'string' && DAILY_TIME_PATTERN.test(t))
			: [];
		if (times.length === 0) {
			errors.push(`[${pluginId}] cueTrigger "${localId}" needs at least one HH:MM time`);
			return null;
		}
		schedule = { kind: 'dailyTimes', times };
	} else {
		errors.push(
			`[${pluginId}] cueTrigger "${localId}" schedule.kind must be interval or dailyTimes`
		);
		return null;
	}

	const action = raw.action === 'dispatch' ? 'dispatch' : raw.action === 'notify' ? 'notify' : null;
	if (!action) {
		errors.push(`[${pluginId}] cueTrigger "${localId}" action must be notify or dispatch`);
		return null;
	}
	if (!isNonEmptyString(raw.payload)) {
		errors.push(`[${pluginId}] cueTrigger "${localId}" is missing a payload`);
		return null;
	}
	if (action === 'dispatch' && !isNonEmptyString(raw.agentId)) {
		errors.push(`[${pluginId}] cueTrigger "${localId}" dispatch action requires an agentId`);
		return null;
	}

	return {
		id: namespaced(pluginId, localId),
		localId,
		pluginId,
		title: raw.title.trim(),
		schedule,
		action,
		payload: raw.payload,
		...(action === 'dispatch' && isNonEmptyString(raw.agentId)
			? { agentId: raw.agentId.trim() }
			: {}),
	};
}

function parseCommand(
	pluginId: string,
	raw: unknown,
	errors: string[]
): CommandContribution | null {
	if (!isPlainObject(raw)) {
		errors.push(`[${pluginId}] a command contribution is not an object`);
		return null;
	}
	const localId = parseLocalId(pluginId, raw, errors);
	if (!localId) return null;
	if (!isNonEmptyString(raw.title)) {
		errors.push(`[${pluginId}] command "${localId}" is missing a title`);
		return null;
	}
	return {
		id: namespaced(pluginId, localId),
		localId,
		pluginId,
		title: raw.title.trim(),
		...(isNonEmptyString(raw.description) ? { description: raw.description.trim() } : {}),
	};
}

function parseTool(pluginId: string, raw: unknown, errors: string[]): AgentToolContribution | null {
	if (!isPlainObject(raw)) {
		errors.push(`[${pluginId}] a tool contribution is not an object`);
		return null;
	}
	const localId = parseLocalId(pluginId, raw, errors);
	if (!localId) return null;
	if (!isNonEmptyString(raw.name)) {
		errors.push(`[${pluginId}] tool "${localId}" is missing a name`);
		return null;
	}
	if (!isNonEmptyString(raw.description)) {
		errors.push(`[${pluginId}] tool "${localId}" is missing a description`);
		return null;
	}
	return {
		id: namespaced(pluginId, localId),
		localId,
		pluginId,
		name: raw.name.trim(),
		description: raw.description.trim(),
		...(isPlainObject(raw.inputSchema) ? { inputSchema: raw.inputSchema } : {}),
	};
}

function parseKeybinding(
	pluginId: string,
	raw: unknown,
	errors: string[]
): KeybindingContribution | null {
	if (!isPlainObject(raw)) {
		errors.push(`[${pluginId}] a keybinding contribution is not an object`);
		return null;
	}
	const localId = parseLocalId(pluginId, raw, errors);
	if (!localId) return null;
	if (!isNonEmptyString(raw.key)) {
		errors.push(`[${pluginId}] keybinding "${localId}" is missing a key chord`);
		return null;
	}
	if (!isNonEmptyString(raw.command) || !LOCAL_ID_PATTERN.test(raw.command.trim())) {
		errors.push(`[${pluginId}] keybinding "${localId}" command must be a plugin-local command id`);
		return null;
	}
	return {
		id: namespaced(pluginId, localId),
		localId,
		pluginId,
		key: raw.key.trim(),
		command: raw.command.trim(),
		...(isNonEmptyString(raw.description) ? { description: raw.description.trim() } : {}),
	};
}

function parseUiItem(pluginId: string, raw: unknown, errors: string[]): UiItemContribution | null {
	if (!isPlainObject(raw)) {
		errors.push(`[${pluginId}] a uiItem contribution is not an object`);
		return null;
	}
	const localId = parseLocalId(pluginId, raw, errors);
	if (!localId) return null;
	const mount = validatePluginUiMount({
		pluginId,
		tier: 'ui:contribute',
		target: raw.surface,
	});
	if (!mount.allowed) {
		errors.push(mount.error);
		return null;
	}
	if (!isNonEmptyString(raw.label)) {
		errors.push(`[${pluginId}] uiItem "${localId}" is missing a label`);
		return null;
	}
	if (!isNonEmptyString(raw.command) || !LOCAL_ID_PATTERN.test(raw.command.trim())) {
		errors.push(`[${pluginId}] uiItem "${localId}" command must be a plugin-local command id`);
		return null;
	}
	const priority =
		typeof raw.priority === 'number' && Number.isFinite(raw.priority) ? raw.priority : undefined;
	return {
		id: namespaced(pluginId, localId),
		localId,
		pluginId,
		surface: raw.surface as PluginUiSurface,
		label: raw.label.trim(),
		command: raw.command.trim(),
		...(isNonEmptyString(raw.icon) ? { icon: raw.icon.trim() } : {}),
		...(isNonEmptyString(raw.tooltip) ? { tooltip: raw.tooltip.trim() } : {}),
		...(isNonEmptyString(raw.group) ? { group: raw.group.trim() } : {}),
		...(priority !== undefined ? { priority } : {}),
	};
}

export function isHostViewBlocks(value: unknown): value is HostViewBlocks {
	return Array.isArray(value);
}

function parseHostView(
	pluginId: string,
	raw: unknown,
	errors: string[]
): HostViewContribution | null {
	if (!isPlainObject(raw)) {
		errors.push(`[${pluginId}] a hostView contribution is not an object`);
		return null;
	}
	const localId = parseLocalId(pluginId, raw, errors);
	if (!localId) return null;
	if (!isHostViewSurface(raw.surface)) {
		errors.push(`[${pluginId}] hostView "${localId}" has an invalid or missing surface`);
		return null;
	}
	if (!isNonEmptyString(raw.title)) {
		errors.push(`[${pluginId}] hostView "${localId}" is missing a title`);
		return null;
	}
	if (raw.blocks !== undefined) {
		if (!isHostViewBlocks(raw.blocks)) {
			errors.push(`[${pluginId}] hostView "${localId}" blocks must be BlockView data`);
			return null;
		}
		const blockBytes = serializedJsonByteLength(raw.blocks);
		if (blockBytes === null) {
			errors.push(`[${pluginId}] hostView "${localId}" blocks must be JSON-serializable`);
			return null;
		}
		if (blockBytes > MAX_HOST_VIEW_BLOCKS_BYTES) {
			errors.push(
				`[${pluginId}] hostView "${localId}" blocks exceed the ${MAX_HOST_VIEW_BLOCKS_BYTES}-byte size limit`
			);
			return null;
		}
	}
	return {
		id: namespaced(pluginId, localId),
		localId,
		pluginId,
		surface: raw.surface,
		title: raw.title.trim(),
		...(isNonEmptyString(raw.description) ? { description: raw.description.trim() } : {}),
		...(raw.blocks !== undefined ? { blocks: raw.blocks } : {}),
	};
}

const MAX_GROUPING_PATTERN_LENGTH = 256;
const MAX_GROUPING_LABEL_LENGTH = 120;

function isSafeGroupingPattern(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		value.length > 0 &&
		value.length <= MAX_GROUPING_PATTERN_LENGTH &&
		!/[\0\r\n]/.test(value)
	);
}

function parseGrouping(
	pluginId: string,
	pluginName: string,
	raw: unknown,
	errors: string[]
): GroupingContribution | null {
	if (!isPlainObject(raw)) {
		errors.push(`[${pluginId}] a grouping contribution is not an object`);
		return null;
	}
	const localId = parseLocalId(pluginId, raw, errors);
	if (!localId) return null;
	if (!isNonEmptyString(raw.label) || raw.label.trim().length > MAX_GROUPING_LABEL_LENGTH) {
		errors.push(`[${pluginId}] grouping "${localId}" has an invalid label`);
		return null;
	}
	let rules: GroupingRule[] | undefined;
	if (raw.rules !== undefined) {
		if (!Array.isArray(raw.rules)) {
			errors.push(`[${pluginId}] grouping "${localId}" rules must be an array`);
			return null;
		}
		rules = [];
		for (const rawRule of raw.rules) {
			if (
				!isPlainObject(rawRule) ||
				!isPlainObject(rawRule.match) ||
				!isNonEmptyString(rawRule.group)
			) {
				errors.push(`[${pluginId}] grouping "${localId}" has an invalid rule`);
				return null;
			}
			const { toolType, cwdGlob, namePattern } = rawRule.match;
			if (
				(toolType !== undefined && !isNonEmptyString(toolType)) ||
				(cwdGlob !== undefined && !isSafeGroupingPattern(cwdGlob)) ||
				(namePattern !== undefined && !isSafeGroupingPattern(namePattern)) ||
				(rawRule.parentGroup !== undefined && !isNonEmptyString(rawRule.parentGroup)) ||
				rawRule.group.trim().length > MAX_GROUPING_LABEL_LENGTH
			) {
				errors.push(`[${pluginId}] grouping "${localId}" has an invalid rule pattern or label`);
				return null;
			}
			rules.push({
				match: {
					...(toolType !== undefined ? { toolType: toolType.trim() } : {}),
					...(cwdGlob !== undefined ? { cwdGlob } : {}),
					...(namePattern !== undefined ? { namePattern } : {}),
				},
				group: rawRule.group.trim(),
				...(rawRule.parentGroup !== undefined ? { parentGroup: rawRule.parentGroup.trim() } : {}),
			});
		}
	}
	return {
		id: namespaced(pluginId, localId),
		localId,
		pluginId,
		pluginName,
		label: raw.label.trim(),
		...(isNonEmptyString(raw.description) ? { description: raw.description.trim() } : {}),
		...(rules !== undefined ? { rules } : {}),
	};
}
/**
 * Drop capability-gated contributions a plugin does NOT hold the grant for. The
 * render host calls this with the plugin's VERIFIED grants so customization is
 * gated per-capability, not merely by the plugin being enabled: UI items need
 * `ui:contribute` and panels need `ui:panel`. `hostViews` are data-only
 * contributions, so static views are deliberately available to tier-0 plugins;
 * `ui:hostView` gates only their tier-1 runtime update/remove methods.
 */
export function gateContributions(
	plugin: PluginContributions,
	hasCapability: (capability: PluginCapability) => boolean
): PluginContributions {
	return {
		...plugin,
		uiItems: hasCapability('ui:contribute') ? plugin.uiItems : [],
		panels: hasCapability('ui:panel') ? plugin.panels : [],
	};
}

/** A panel entry must be a relative path inside the plugin (no traversal). */
function isSafeRelativeEntry(entry: string): boolean {
	if (entry.startsWith('~') || entry.startsWith('/') || entry.startsWith('\\')) return false;
	if (/^[a-zA-Z]:[\\/]/.test(entry)) return false;
	return !entry.split(/[\\/]+/).includes('..');
}

const PANEL_PLACEMENTS: readonly PanelPlacement[] = ['modal', 'left', 'right', 'main', 'settings'];

/** Parse an optional panel placement, defaulting to `modal`; an invalid value is
 * an error but never drops the panel (it docks in the safe default slot). */
function parsePanelPlacement(
	pluginId: string,
	localId: string,
	raw: unknown,
	errors: string[]
): PanelPlacement {
	if (raw === undefined) return 'modal';
	if (typeof raw === 'string' && (PANEL_PLACEMENTS as readonly string[]).includes(raw)) {
		return raw as PanelPlacement;
	}
	errors.push(`[${pluginId}] panel "${localId}" has an invalid placement; defaulting to modal`);
	return 'modal';
}

const PANEL_SIZES: readonly PanelSize[] = ['default', 'full'];

/** Parse an optional panel size, defaulting to `default`; an invalid value is an
 * error but never drops the panel (it renders at the safe default size). Absent
 * is NOT an error, so every manifest written before this field behaves exactly
 * as it did - which matters because bundled plugins are signature-pinned. */
function parsePanelSize(
	pluginId: string,
	localId: string,
	raw: unknown,
	errors: string[]
): PanelSize {
	if (raw === undefined) return 'default';
	if (typeof raw === 'string' && (PANEL_SIZES as readonly string[]).includes(raw)) {
		return raw as PanelSize;
	}
	errors.push(`[${pluginId}] panel "${localId}" has an invalid size; defaulting to default`);
	return 'default';
}

function parsePanel(pluginId: string, raw: unknown, errors: string[]): PanelContribution | null {
	if (!isPlainObject(raw)) {
		errors.push(`[${pluginId}] a panel contribution is not an object`);
		return null;
	}
	const localId = parseLocalId(pluginId, raw, errors);
	if (!localId) return null;
	if (!isNonEmptyString(raw.title)) {
		errors.push(`[${pluginId}] panel "${localId}" is missing a title`);
		return null;
	}
	if (!isNonEmptyString(raw.entry) || !isSafeRelativeEntry(raw.entry.trim())) {
		errors.push(`[${pluginId}] panel "${localId}" entry must be a relative path inside the plugin`);
		return null;
	}
	const placement = parsePanelPlacement(pluginId, localId, raw.placement, errors);
	const size = parsePanelSize(pluginId, localId, raw.size, errors);
	if (
		raw.hostSettings !== undefined &&
		(!Array.isArray(raw.hostSettings) ||
			raw.hostSettings.some((v) => v !== 'media') ||
			placement !== 'settings')
	) {
		errors.push(`[${pluginId}] panel "${localId}" has invalid hostSettings`);
		return null;
	}

	return {
		id: namespaced(pluginId, localId),
		localId,
		pluginId,
		title: raw.title.trim(),
		entry: raw.entry.trim(),
		placement,
		size,
		...(raw.hostSettings === undefined
			? {}
			: { hostSettings: [...new Set(raw.hostSettings as 'media'[])] }),
	};
}

/** A binary name must be a bare command - no path separators, no traversal,
 * no shell metacharacters. The host resolves it on PATH; absolute paths and
 * relative climbs are rejected so a plugin cannot point at an arbitrary file. */
function isSafeBinaryName(name: string): boolean {
	if (name.includes('/') || name.includes('\\')) return false;
	if (name.includes('..') || name.startsWith('~')) return false;
	return /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name);
}

function parseAgent(pluginId: string, raw: unknown, errors: string[]): AgentContribution | null {
	if (!isPlainObject(raw)) {
		errors.push(`[${pluginId}] an agent contribution is not an object`);
		return null;
	}
	const localId = parseLocalId(pluginId, raw, errors);
	if (!localId) return null;
	if (!isNonEmptyString(raw.displayName)) {
		errors.push(`[${pluginId}] agent "${localId}" is missing a displayName`);
		return null;
	}
	if (!isNonEmptyString(raw.binaryName) || !isSafeBinaryName(raw.binaryName.trim())) {
		errors.push(`[${pluginId}] agent "${localId}" binaryName must be a bare command name`);
		return null;
	}
	// baseArgs: keep only string entries; a non-array or stray non-strings are dropped silently.
	const baseArgs = Array.isArray(raw.baseArgs)
		? raw.baseArgs.filter((a): a is string => typeof a === 'string')
		: [];
	// capabilities: keep only boolean-valued keys; unknown shapes collapse to {}.
	const capabilities: Record<string, boolean> = {};
	if (isPlainObject(raw.capabilities)) {
		for (const [k, v] of Object.entries(raw.capabilities)) {
			if (typeof v === 'boolean') capabilities[k] = v;
		}
	}
	return {
		id: namespaced(pluginId, localId),
		localId,
		pluginId,
		displayName: raw.displayName.trim(),
		binaryName: raw.binaryName.trim(),
		baseArgs,
		capabilities,
	};
}
