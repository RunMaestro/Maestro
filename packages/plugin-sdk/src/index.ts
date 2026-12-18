/**
 * @maestro/plugin-sdk
 *
 * Self-contained, dependency-free authoring surface for Maestro plugins. Every
 * contract below is VENDORED verbatim from Maestro's frozen, pure, bundle-safe
 * plugin contracts (src/shared/plugins/*), which are explicitly designed to be
 * copied (renderer/main/cli already duplicate them). So this package ships
 * standalone with ZERO imports and ZERO runtime dependencies: a plain `tsc`
 * build emits a top-level dist/index.js + dist/index.d.ts with no external
 * references. A drift-guard test (src/__tests__/drift.test.ts) asserts parity
 * with the host sources. The package version tracks HOST_API_VERSION.
 */

// --- Shared helpers ---------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.trim() !== '';
}

/**
 * Maximum UTF-8 size of one host view's serialized BlockView data. This pure
 * contract matches the host declaration and runtime update limits.
 */
export const MAX_HOST_VIEW_BLOCKS_BYTES = 1_000_000;

/**
 * Maximum UTF-8 size of ONE host-to-panel push (`ui.panelPost`). Panel data is
 * a live update stream, not a bulk transfer, so the per-message cap is small
 * and deliberate: it bounds what a plugin can force through the sandbox RPC,
 * the main-to-renderer IPC, and the webview bridge in a single call.
 */
export const MAX_PANEL_POST_BYTES = 64 * 1024;

/** Size of JSON data as it crosses a UTF-8 message boundary. */
export function serializedJsonByteLength(value: unknown): number | null {
	let serialized: string | undefined;
	try {
		serialized = JSON.stringify(value);
	} catch {
		return null;
	}
	if (typeof serialized !== 'string') return null;

	let bytes = 0;
	for (let index = 0; index < serialized.length; index += 1) {
		const codePoint = serialized.codePointAt(index);
		if (codePoint === undefined) continue;
		if (codePoint <= 0x7f) {
			bytes += 1;
		} else if (codePoint <= 0x7ff) {
			bytes += 2;
		} else if (codePoint <= 0xffff) {
			bytes += 3;
		} else {
			bytes += 4;
			index += 1;
		}
	}
	return bytes;
}

// --- Permissions / capabilities (from shared/plugins/permissions.ts) --------

/** The fixed vocabulary of things a sandboxed plugin can ask to do. Adding a
 * capability is a host-API change. Each maps to a brokered host call. */
export type PluginCapability =
	| 'invocations:inspect'
	| 'net:tls'
	| 'secrets:use'
	| 'records:read'
	| 'records:confirm'
	| 'events:publish'
	| 'fs:read' // read files under a path scope
	| 'fs:write' // write files under a path scope
	| 'services:call'
	| 'services:provide'
	| 'media:tools' // fixed Discord voice media profiles, opaque jobs only
	| 'net:fetch' // HTTP(S) fetch to a host scope
	| 'net:connect' // hold an outbound persistent websocket to a host scope (Discord/Slack gateway)
	| 'agents:read' // list/read agents and their state
	| 'agents:dispatch' // send a prompt to an agent
	| 'notifications:toast' // raise a toast notification
	| 'settings:read' // read non-secret settings
	| 'settings:write' // write the plugin's OWN namespaced (plugins.<id>.*) non-secret settings
	| 'sessions:read' // list sessions + read their metadata (NEVER raw transcript content)
	| 'sessions:create' // create a new Maestro session/tab shell (no implicit dispatch)
	| 'sessions:write' // update/remove session metadata/state
	| 'sessions:focus' // move Maestro's focus to an existing session (never reads content, never mutates it)
	| 'history:read' // read metadata-only history entries (never raw transcript content)
	| 'transcripts:read' // read PROJECTED session content (consented, audited, egress-locked)
	| 'transcripts:write' // append/update brokered transcript entries for a session
	| 'storage:read' // read the plugin's OWN private key-value store
	| 'storage:write' // write the plugin's OWN private key-value store
	| 'storage:sql' // query the plugin's OWN private SQLite store
	| 'fs:watch' // watch files under a path scope
	| 'ui:command' // invoke a registered Maestro command (a palette action)
	| 'tabs:manage' // create/focus/close Maestro tabs
	| 'events:subscribe' // subscribe to host event topics (metadata-only payloads)
	| 'shell:openExternal' // ask the OS to open a URL with its default handler
	| 'process:spawn' // run a shell command (highest risk)
	| 'decisions:write' // record brokered user/plugin decisions
	| 'power:preventSleep' // request/release host wake locks while work is active
	| 'background:service' // register supervised background service work
	| 'ui:contribute' // add host-rendered items to Maestro's UI (menus, panels, theming, …)
	| 'ui:panel' // show its own sandboxed interactive panels
	| 'ui:hostView' // contribute and update host-rendered BlockView data
	| 'ui:grouping' // publish virtual session grouping snapshots (presentation only)
	| 'ui:render-unsafe'; // high-trust custom UI in host-approved, non-protected regions

export const PLUGIN_CAPABILITIES: readonly PluginCapability[] = [
	'invocations:inspect',
	'net:tls',
	'secrets:use',
	'records:read',
	'records:confirm',
	'events:publish',

	'fs:read',
	'fs:write',
	'services:call',
	'services:provide',
	'media:tools',
	'net:fetch',
	'net:connect',
	'agents:read',
	'agents:dispatch',
	'notifications:toast',
	'settings:read',
	'settings:write',
	'sessions:read',
	'sessions:create',
	'sessions:write',
	'sessions:focus',
	'history:read',
	'transcripts:read',
	'transcripts:write',
	'storage:read',
	'storage:write',
	'storage:sql',
	'fs:watch',
	'ui:command',
	'tabs:manage',
	'events:subscribe',
	'shell:openExternal',
	'process:spawn',
	'decisions:write',
	'power:preventSleep',
	'background:service',
	'ui:contribute',
	'ui:panel',
	'ui:hostView',
	'ui:grouping',
	'ui:render-unsafe',
];

/** Coarse risk tier for sorting/coloring the consent UI. */
export type CapabilityRisk = 'low' | 'medium' | 'high';

const CAPABILITY_RISK: Record<PluginCapability, CapabilityRisk> = {
	'invocations:inspect': 'low',
	'net:tls': 'high',
	'secrets:use': 'high',
	'records:read': 'medium',
	'records:confirm': 'high',
	'events:publish': 'high',

	'notifications:toast': 'low',
	'settings:read': 'low',
	'agents:read': 'low',
	'storage:read': 'low',
	'storage:write': 'low',
	'settings:write': 'low',
	'ui:command': 'low',
	// Navigation only: it moves the user's view to a session that already exists.
	// It cannot read, create, or modify anything, so it is deliberately cheaper
	// than tabs:manage (which also carries tab creation and destruction).
	'sessions:focus': 'low',
	'fs:read': 'medium',
	'fs:watch': 'medium',
	'services:call': 'high',
	'services:provide': 'high',
	'media:tools': 'high',
	'net:fetch': 'medium',
	'net:connect': 'high',
	'sessions:read': 'medium',
	'history:read': 'medium',
	'events:subscribe': 'medium',
	'tabs:manage': 'medium',
	'storage:sql': 'medium',
	'power:preventSleep': 'medium',
	'agents:dispatch': 'high',
	'fs:write': 'high',
	'process:spawn': 'high',
	'shell:openExternal': 'high',
	'sessions:create': 'high',
	'sessions:write': 'high',
	'transcripts:read': 'high',
	'transcripts:write': 'high',
	'decisions:write': 'high',
	'background:service': 'high',
	'ui:contribute': 'medium',
	'ui:panel': 'medium',
	'ui:hostView': 'medium',
	'ui:grouping': 'low',
	'ui:render-unsafe': 'high',
};

/**
 * Whether a capability's scope is a filesystem path, a network host, a closed
 * allowlist of exact names, or none. `allowlist` is the Phase-4 scope kind for
 * the arbitrary-code-execution-grade act verbs: a grant names EXACTLY which
 * agent ids / host-blessed binary names are permitted (set membership, never
 * substring or wildcard), and an unscoped grant is a wildcard and therefore
 * DENIED - the opposite of path/host, where unscoped means broadest.
 */
type ScopeKind = 'path' | 'host' | 'endpoint' | 'allowlist' | 'none';

const CAPABILITY_SCOPE_KIND: Record<PluginCapability, ScopeKind> = {
	'invocations:inspect': 'none',
	'net:tls': 'endpoint',
	'secrets:use': 'endpoint',
	'records:read': 'allowlist',
	'records:confirm': 'allowlist',
	'events:publish': 'allowlist',

	'fs:read': 'path',
	'fs:write': 'path',
	'fs:watch': 'path',
	'services:call': 'allowlist',
	'services:provide': 'allowlist',
	'media:tools': 'allowlist',
	'net:fetch': 'host',
	'net:connect': 'host',
	'agents:read': 'none',
	// Phase-4 promotion (plugin-phase4-high-risk-verbs.md): a dispatch grant
	// names the exact agent ids it may target; a spawn grant names the exact
	// host-blessed binary names. scope:'none' on these verbs would be a
	// wildcard and is forbidden.
	'agents:dispatch': 'allowlist',
	'history:read': 'none',
	'notifications:toast': 'none',
	'settings:read': 'none',
	// New caps are structurally namespaced/confined by their host handler (the
	// plugin's own KV/SQL dir, its own plugins.<id>.* settings keys, the fixed
	// safe event-topic catalog), so they take no user-facing scope.
	'settings:write': 'none',
	'sessions:read': 'none',
	'sessions:create': 'none',
	'sessions:write': 'none',
	'sessions:focus': 'none',
	'storage:read': 'none',
	'storage:write': 'none',
	'storage:sql': 'none',
	'ui:command': 'none',
	'tabs:manage': 'none',
	'events:subscribe': 'none',
	// Phase-4 promotion: see agents:dispatch above.
	'process:spawn': 'allowlist',
	'shell:openExternal': 'host',
	'decisions:write': 'none',
	'power:preventSleep': 'none',
	'background:service': 'none',
	'transcripts:read': 'path', // scope is a project path; the handler enforces the session's projectPath against the grant
	'transcripts:write': 'path', // scope is a project path; the handler enforces the session's projectPath against the grant
	'ui:contribute': 'none',
	'ui:panel': 'none',
	'ui:hostView': 'none',
	'ui:grouping': 'none',
	'ui:render-unsafe': 'none',
};

export function capabilityRisk(capability: PluginCapability): CapabilityRisk {
	return CAPABILITY_RISK[capability];
}

export function isPluginCapability(value: unknown): value is PluginCapability {
	return typeof value === 'string' && (PLUGIN_CAPABILITIES as readonly string[]).includes(value);
}

/** A capability a plugin requests in its manifest. */
export interface PermissionRequest {
	capability: PluginCapability;
	/** Optional narrowing scope (path dir / net host). Absent => broadest form. */
	scope?: string;
	/** Optional human-readable justification shown at the consent prompt. */
	reason?: string;
}

interface PermissionParseResult {
	requests: PermissionRequest[];
	errors: string[];
}

/**
 * Characters that could smuggle pattern semantics or confuse audit logs out of
 * an allowlist member name. Allowlist members are opaque EXACT tokens (agent
 * ids, host-blessed binary names) - never patterns, paths, or shell text.
 */
const ALLOWLIST_MEMBER_FORBIDDEN = /[*?[\]{}()|<>$`"'\\/\s\0]/;

/**
 * Parse an allowlist scope string into its member set: comma-separated EXACT
 * names, trimmed, empties dropped. Returns null when the scope is absent or
 * yields no valid members (which callers must treat as deny - an act-verb
 * grant without named members is a wildcard and is forbidden).
 */
export function parseAllowlistScope(scope: string | undefined): readonly string[] | null {
	if (typeof scope !== 'string') return null;
	const members = scope
		.split(',')
		.map((m) => m.trim())
		.filter((m) => m !== '');
	if (members.length === 0) return null;
	return members;
}

/** Validate an allowlist request scope at parse time: required, non-empty, and
 * every member a plain exact token (no wildcards/paths/whitespace/quotes). */
function validateAllowlistScope(capability: PluginCapability, scope: unknown): string | null {
	if (typeof scope !== 'string' || scope.trim() === '') {
		return `capability "${capability}" requires an allowlist scope naming exact targets (never wildcard)`;
	}
	const members = parseAllowlistScope(scope);
	if (!members) {
		return `capability "${capability}" allowlist scope has no valid members`;
	}
	for (const member of members) {
		const valid =
			capability === 'services:call'
				? isValidServiceCallTarget(member)
				: !ALLOWLIST_MEMBER_FORBIDDEN.test(member);
		if (!valid) {
			return `capability "${capability}" allowlist member "${member}" contains forbidden characters (exact names only)`;
		}
	}
	return null;
}

/** Parse and validate a manifest `permissions` array. Unknown capabilities and
 * malformed entries are rejected (collected as errors), never dropped silently. */
function parsePermissions(input: unknown): PermissionParseResult {
	const out: PermissionParseResult = { requests: [], errors: [] };
	if (input === undefined) return out;
	if (!Array.isArray(input)) {
		out.errors.push('permissions must be an array');
		return out;
	}
	for (const raw of input) {
		if (!isPlainObject(raw)) {
			out.errors.push('a permission entry is not an object');
			continue;
		}
		const { capability, scope, reason } = raw;
		if (!isPluginCapability(capability)) {
			out.errors.push(`unknown capability "${String(capability)}"`);
			continue;
		}
		const scopeKind = CAPABILITY_SCOPE_KIND[capability];
		if (scope !== undefined && typeof scope !== 'string') {
			out.errors.push(`capability "${capability}" scope must be a string`);
			continue;
		}
		if (scopeKind === 'none' && typeof scope === 'string' && scope.trim() !== '') {
			out.errors.push(`capability "${capability}" does not take a scope`);
			continue;
		}
		if (scopeKind === 'endpoint' && parsePluginEndpointScopes(scope) === null) {
			out.errors.push(`capability ${capability} requires an exact DNS-name:port scope`);
			continue;
		}
		if (scopeKind === 'allowlist') {
			const err = validateAllowlistScope(capability, scope);
			if (err) {
				out.errors.push(err);
				continue;
			}
		}
		if (reason !== undefined && typeof reason !== 'string') {
			out.errors.push(`capability "${capability}" reason must be a string`);
			continue;
		}
		out.requests.push({
			capability,
			...(typeof scope === 'string' && scope.trim() !== '' ? { scope: scope.trim() } : {}),
			...(typeof reason === 'string' && reason.trim() !== '' ? { reason: reason.trim() } : {}),
		});
	}
	return out;
}

/** Human-readable, stable description of a capability for the consent UI. */
export function describeCapability(capability: PluginCapability): string {
	switch (capability) {
		case 'invocations:inspect':
			return 'Inspect its own active host-verified invocation';
		case 'net:tls':
			return 'Exchange arbitrary bounded TLS bytes with this exact endpoint; protocol and read-only policy are enforced by the trusted plugin';
		case 'secrets:use':
			return 'Store a secret in the native keyring and consume it as encoded bytes on this exact endpoint; no secret export';
		case 'records:read':
			return 'Read its own integrity-protected records';
		case 'records:confirm':
			return 'Request trusted user confirmation to change its own sealed records';
		case 'events:publish':
			return 'Publish durable events to explicitly enabled Cue consumers owned by the user';

		case 'fs:read':
			return 'Read files';
		case 'fs:write':
			return 'Create and modify files';
		case 'services:call':
			return 'Call an explicitly bound plugin service (exact provider/service; bounded requests and results)';
		case 'services:provide':
			return 'Provide an own declared host-mediated service (exact service ID; no direct plugin IPC)';
		case 'media:tools':
			return 'Download Discord voice attachments and run fixed local media tools (8 MiB, 120 seconds; no general file or process access)';
		case 'net:fetch':
			return 'Make network requests (unscoped includes localhost and your internal network)';
		case 'net:connect':
			return 'Hold an open, two-way network connection to a host (for example a chat gateway). Data can flow in and out continuously while the plugin runs.';
		case 'agents:read':
			return 'See your agents and their status';
		case 'agents:dispatch':
			return 'Make the named agents run on its behalf - agents run with permissions skipped, so this is ARBITRARY CODE EXECUTION on your machine (not just "send a prompt")';
		case 'notifications:toast':
			return 'Show notifications';
		case 'settings:read':
			return 'Read non-secret settings';
		case 'settings:write':
			return "Save the plugin's own settings";
		case 'sessions:read':
			return 'See your sessions and their details (not the message contents)';
		case 'sessions:create':
			return 'Create Maestro sessions';
		case 'sessions:write':
			return 'Modify Maestro sessions';
		case 'sessions:focus':
			return 'Switch Maestro to one of your existing sessions';
		case 'history:read':
			return 'Read metadata-only history entries';
		case 'storage:read':
			return "Read the plugin's own saved data";
		case 'storage:write':
			return "Save the plugin's own data";
		case 'storage:sql':
			return "Query the plugin's own SQL data";
		case 'fs:watch':
			return 'Watch files for changes';
		case 'ui:command':
			return 'Run Maestro commands available in the command palette';
		case 'tabs:manage':
			return 'Create, focus, and close Maestro tabs';
		case 'events:subscribe':
			return 'Be notified when things happen in Maestro (session, history, agent, and cue events)';
		case 'shell:openExternal':
			return 'Open URLs with the operating system';
		case 'process:spawn':
			return 'Run the named host-approved programs on your machine - this is ARBITRARY CODE EXECUTION (not just "run a command")';
		case 'decisions:write':
			return 'Record decisions in Maestro';
		case 'power:preventSleep':
			return 'Keep the computer awake while work is active';
		case 'background:service':
			return 'Run supervised background service work';
		case 'transcripts:read':
			return 'Read the full conversation content of your sessions (messages, prompts, and agent output)';
		case 'transcripts:write':
			return 'Write brokered entries into session transcripts';
		case 'ui:contribute':
			return "Add declarative items to Maestro's approved host surfaces";
		case 'ui:panel':
			return 'Show its own panels inside approved Maestro regions';
		case 'ui:hostView':
			return 'Show and update host-rendered BlockView data in Maestro';
		case 'ui:grouping':
			return 'Organize session metadata into virtual sidebar groups';
		case 'ui:render-unsafe':
			return 'Render high-trust custom UI only in host-approved, non-protected regions (advanced - only enable authors you fully trust)';
	}
}

// --- Host API version (from shared/plugins/host-api.ts) ---------------------

/**
 * The host API version this Maestro build implements. 1.32.0 adds the
 * backward-compatible, data-only Tier-0 `crewPersonaPacks` contribution with
 * strict SVG/banter sanitization, 15 built-in Crew slug reservations, and
 * explicit opt-in gating for unsigned/untrusted community packs. 1.31.0 adds durable Relay
 * conversation/message identity, replay receipts, and explicit task completion.
 * 1.30.0 adds separately consented bounded original-audio staging for supported
 * local agent sends. 1.29.0 adds generic verified invocations, consented TLS, opaque secrets,
 * confirmed records, durable plugin Cue events and parentSessionId metadata.
 * 1.27.0 adds local-only Dictation clip transcription on the authenticated media broker.
 * 1.25.0 added resumable
 * agents.send with public progress, verified plugin-tool caller identity, and
 * isolated agents.generateTitle. 1.24.0 added host-mediated services.
 * 1.23.0 adds independent
 * plugin settings cards and host-owned navigation links. 1.17.0 added the bounded
 * media:tools job API (Discord attachments and fixed local profiles).
 * 1.16.0 added three backward-compatible additions: the metadata-only `session.activated` event
 * topic (`{ sessionId, tabId? }`, opaque ids only, fired when the focused agent
 * changes), the `sessions.focus` method plus its narrow `sessions:focus`
 * capability (navigate to an existing session's AI tab; no tab create/close
 * power), and the summonable-panel trio `ui.openPanel` / `ui.closePanel` /
 * `ui.togglePanel` under the existing `ui:panel` capability alongside the
 * optional panel manifest field `size?: 'default' | 'full'` (absent or invalid
 * => `default`, so older manifests are untouched). 1.15.0 is taken by the Board
 * + Profiles work, so this fork skips it. 1.14.0 added the
 * backward-compatible additive `tool.executed` event topic (metadata-only tool
 * lifecycle: name + timing, never arguments or results) plus the `ui.panelPost`
 * host-to-panel push method (own-panels-only, JSON-only, MAX_PANEL_POST_BYTES
 * cap). 1.13.0 added the additive host-mediated `PluginUiSurface` registry and
 * trusted-chrome guard. 1.12.0 added the backward-compatible additive
 * `net:connect` capability plus its `net.connect` / `net.send` / `net.close`
 * host methods (hold an outbound persistent websocket to a host scope, e.g. a
 * Discord/Slack gateway; egress-classified). 1.11.0 added virtual `groupings`
 * contributions and the presentation-only `ui:grouping` publish/clear methods;
 * 1.10.0 added the backward-compatible, data-only `iconPacks` contribution;
 * 1.9.0 added host-rendered `hostViews`, their `ui:hostView` capability, and the
 * `ui.hostViewUpdate` / `ui.hostViewRemove` RPC methods; 1.8.0 added
 * `background.list`; 1.7.0 added history/session/tab/transcript
 * write/decision/shell/storage SQL/fs watch/power/background capabilities plus
 * `history.entryAdded` and metadata-only `agent.completed` events; 1.6.0 added
 * `cue.runStarted` / `cue.runFinished`; 1.5.0 added `agent.exited` /
 * `agent.error` / `usage.updated` / `run.completed` plus functional
 * `sidebar`/`activity-bar`/`toolbar` uiItem surfaces; 1.4.0 added
 * `ui:contribute` / `ui:panel` / `ui:render-unsafe`; 1.3.0 added `tools` +
 * `keybindings`; 1.2.0 added `transcripts:read`.
 */
export const HOST_API_VERSION = '1.32.0';

/** Result of checking a plugin's declared host-API requirement. */
export interface HostApiCompatibility {
	compatible: boolean;
	reason: string;
}

/** Inline, dependency-free semver parse. The host source uses the `semver`
 * package; this accepts the same normal/prerelease/build shape we rely on here
 * and rejects junk suffixes such as `1.7.0junk`. */
function parseSemver(
	value: string
): { major: number; minor: number; patch: number; prerelease: readonly string[] } | null {
	const identifier = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)';
	const re = new RegExp(
		`^v?(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-(${identifier}(?:\\.${identifier})*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`
	);
	const m = re.exec(value.trim());
	if (!m || [m[1], m[2], m[3]].some((part) => !Number.isSafeInteger(Number(part)))) return null;
	return {
		major: Number(m[1]),
		minor: Number(m[2]),
		patch: Number(m[3]),
		prerelease: m[4] ? m[4].split('.') : [],
	};
}

function comparePrerelease(a: readonly string[], b: readonly string[]): number {
	if (a.length === 0 && b.length === 0) return 0;
	if (a.length === 0) return 1;
	if (b.length === 0) return -1;
	const length = Math.max(a.length, b.length);
	for (let i = 0; i < length; i += 1) {
		const left = a[i];
		const right = b[i];
		if (left === undefined) return -1;
		if (right === undefined) return 1;
		if (left === right) continue;
		const leftNumeric = /^\d+$/.test(left);
		const rightNumeric = /^\d+$/.test(right);
		if (leftNumeric && rightNumeric) return Number(left) > Number(right) ? 1 : -1;
		if (leftNumeric) return -1;
		if (rightNumeric) return 1;
		return left > right ? 1 : -1;
	}
	return 0;
}

function compareSemver(
	a: { major: number; minor: number; patch: number; prerelease: readonly string[] },
	b: { major: number; minor: number; patch: number; prerelease: readonly string[] }
): number {
	if (a.major !== b.major) return a.major > b.major ? 1 : -1;
	if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
	if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
	return comparePrerelease(a.prerelease, b.prerelease);
}

/** Is a plugin requiring `minHostApi` loadable on a host running `hostVersion`?
 * Strict: empty min => compatible; invalid min => incompatible; majors must
 * match exactly; within a major, host must be >= the declared minimum. */
export function isHostApiCompatible(
	minHostApi: string | undefined,
	hostVersion: string = HOST_API_VERSION
): HostApiCompatibility {
	if (!minHostApi || minHostApi.trim() === '') {
		return { compatible: true, reason: '' };
	}
	const min = minHostApi.trim();
	const minParsed = parseSemver(min);
	if (!minParsed) {
		return {
			compatible: false,
			reason: `minHostApi "${minHostApi}" is not a valid semver version`,
		};
	}
	const hostParsed = parseSemver(hostVersion);
	if (!hostParsed) {
		// Defensive: a malformed host version is a build bug, not a plugin bug.
		return { compatible: false, reason: `host API version "${hostVersion}" is not valid semver` };
	}
	if (minParsed.major !== hostParsed.major) {
		return {
			compatible: false,
			reason: `plugin needs host API major ${minParsed.major}, host provides ${hostParsed.major}`,
		};
	}
	const hostGteMin = compareSemver(hostParsed, minParsed) >= 0;
	if (!hostGteMin) {
		return {
			compatible: false,
			reason: `plugin needs host API >= ${min}, host provides ${hostVersion}`,
		};
	}
	return { compatible: true, reason: '' };
}

// --- Manifest (from shared/plugins/plugin-manifest.ts) ----------------------

/** Plugin trust/capability tier: 0 = data-only declarative (no code); 1 =
 * sandboxed compute behind a permission broker; 2 = sandboxed UI contributions. */
export type PluginTier = 0 | 1 | 2;

export const PLUGIN_TIERS: readonly PluginTier[] = [0, 1, 2];

/** Coarse marketplace category used to group/filter extensions. Absent => 'other'. */
export type PluginCategory =
	| 'automation'
	| 'agents'
	| 'insights'
	| 'ui'
	| 'data'
	| 'devtools'
	| 'other';

export const PLUGIN_CATEGORIES: readonly PluginCategory[] = [
	'automation',
	'agents',
	'insights',
	'ui',
	'data',
	'devtools',
	'other',
];

export function isPluginCategory(value: unknown): value is PluginCategory {
	return typeof value === 'string' && (PLUGIN_CATEGORIES as readonly string[]).includes(value);
}

/** The `maestro` compatibility block of a manifest. */
export interface PluginMaestroBlock {
	/** Minimum host API version this plugin requires (semver). */
	minHostApi: string;
}

/** A parsed, validated plugin manifest. Unknown `contributes.*` keys round-trip. */
export interface PluginManifest {
	id: string;
	name: string;
	version: string;
	tier: PluginTier;
	maestro: PluginMaestroBlock;
	description?: string;
	author?: string;
	license?: string;
	homepage?: string;
	/** Coarse marketplace category for grouping/filtering. Defaults to 'other'. */
	category?: PluginCategory;
	/**
	 * Marketplace-presentation flag. When true, the extension's tile and details
	 * pane surface a warning-colored BETA pill. Presentation-only and additive;
	 * requires no minHostApi bump.
	 */
	beta?: boolean;
	/** Optional marketplace publication date, YYYY-MM-DD. */
	releaseDate?: string;
	/** Declarative contributions. Structurally validated; semantics land later. */
	contributes?: Record<string, unknown>;
	/** Relative path to the sandboxed code entrypoint. Required tier >= 1; forbidden tier 0. */
	entry?: string;
	/** Capabilities requested (tier >= 1). Validated against the fixed vocabulary. */
	permissions?: PermissionRequest[];
	provides?: ProvidedService[];
	requires?: RequiredService[];
}

/** Outcome of validating one manifest. */
export interface ManifestValidationResult {
	manifest: PluginManifest | null;
	errors: string[];
}

/** Allowed plugin id shape: reverse-DNS-ish or kebab-case, starting with a
 * letter. Strict so an id is always safe as an object key and a log token. */
export const PLUGIN_ID_PATTERN = /^[a-z][a-z0-9]*([._-][a-z0-9]+)*$/;

const RELEASE_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)*$/;

/** Validate one parsed plugin.json object. Returns the typed manifest plus
 * human-readable errors; `manifest` is null on any fatal error. Never throws.
 * Host-API compatibility is intentionally NOT fatal here; gate separately. */
export function validatePluginManifest(input: unknown): ManifestValidationResult {
	const errors: string[] = [];
	if (!isPlainObject(input)) {
		return { manifest: null, errors: ['manifest is not a JSON object'] };
	}

	const {
		id,
		name,
		version,
		tier,
		maestro,
		description,
		author,
		license,
		homepage,
		category,
		beta,
		releaseDate,
		contributes,
		entry,
		permissions,
	} = input as Record<string, unknown>;

	if (!isNonEmptyString(id)) {
		errors.push('id is required and must be a non-empty string');
	} else if (!PLUGIN_ID_PATTERN.test(id)) {
		errors.push(
			`id "${id}" is invalid: use lowercase letters, digits, and . _ - separators, starting with a letter`
		);
	}

	if (!isNonEmptyString(name)) {
		errors.push('name is required and must be a non-empty string');
	}

	if (!isNonEmptyString(version)) {
		errors.push('version is required and must be a non-empty string');
	} else if (!SEMVER_PATTERN.test(version)) {
		errors.push(`version "${version}" is not a valid semver version`);
	}

	let normalizedTier: PluginTier = 0;
	if (tier === undefined) {
		errors.push('tier is required (0, 1, or 2)');
	} else if (tier !== 0 && tier !== 1 && tier !== 2) {
		errors.push(`tier ${String(tier)} is invalid: must be 0, 1, or 2`);
	} else {
		normalizedTier = tier;
	}

	let normalizedMaestro: PluginMaestroBlock = { minHostApi: '' };
	if (!isPlainObject(maestro)) {
		errors.push('maestro block is required (an object with minHostApi)');
	} else if (!isNonEmptyString(maestro.minHostApi)) {
		errors.push('maestro.minHostApi is required and must be a non-empty string');
	} else if (!SEMVER_PATTERN.test(maestro.minHostApi)) {
		errors.push(`maestro.minHostApi "${maestro.minHostApi}" is not a valid semver version`);
	} else {
		normalizedMaestro = { minHostApi: maestro.minHostApi };
	}

	if (description !== undefined && typeof description !== 'string') {
		errors.push('description, when present, must be a string');
	}
	if (author !== undefined && typeof author !== 'string') {
		errors.push('author, when present, must be a string');
	}
	if (license !== undefined && typeof license !== 'string') {
		errors.push('license, when present, must be a string');
	}
	if (homepage !== undefined && typeof homepage !== 'string') {
		errors.push('homepage, when present, must be a string');
	}
	let normalizedCategory: PluginCategory | undefined;
	if (category !== undefined) {
		if (typeof category !== 'string') {
			errors.push('category, when present, must be a string');
		} else if (!isPluginCategory(category)) {
			errors.push(
				`category "${category}" is invalid: must be one of ${PLUGIN_CATEGORIES.join(', ')}`
			);
		} else {
			normalizedCategory = category;
		}
	}
	if (beta !== undefined && typeof beta !== 'boolean') {
		errors.push('beta, when present, must be a boolean');
	}
	if (releaseDate !== undefined) {
		if (typeof releaseDate !== 'string') {
			errors.push('releaseDate, when present, must be a string');
		} else if (!RELEASE_DATE_PATTERN.test(releaseDate.trim())) {
			errors.push(`releaseDate "${releaseDate}" is invalid: use YYYY-MM-DD`);
		} else if (
			Number.isNaN(Date.parse(`${releaseDate.trim()}T00:00:00Z`)) ||
			new Date(`${releaseDate.trim()}T00:00:00Z`).toISOString().slice(0, 10) !== releaseDate.trim()
		) {
			errors.push(`releaseDate "${releaseDate}" is not a real calendar date`);
		}
	}
	if (contributes !== undefined && !isPlainObject(contributes)) {
		errors.push('contributes, when present, must be an object');
	}

	// Tier-gated code fields. Tier 0 is data-only: no entry, no permissions.
	// Tier >= 1 runs sandboxed code: it must declare an entry, and permissions
	// (if any) must parse against the capability vocabulary.
	const isCodeTier = normalizedTier === 1 || normalizedTier === 2;
	let safeEntry: string | undefined;
	if (entry !== undefined && typeof entry !== 'string') {
		errors.push('entry, when present, must be a string');
	} else if (typeof entry === 'string') {
		const trimmed = entry.trim();
		if (trimmed === '') {
			errors.push('entry, when present, must be a non-empty string');
		} else if (!isSafeRelativeEntry(trimmed)) {
			errors.push(`entry "${entry}" must be a relative path inside the plugin (no .. or absolute)`);
		} else {
			safeEntry = trimmed;
		}
	}
	if (isCodeTier && !safeEntry) {
		errors.push(`tier ${normalizedTier} plugins require an "entry" file`);
	}
	if (!isCodeTier && entry !== undefined) {
		errors.push('tier 0 plugins are data-only and must not declare an entry');
	}

	const parsedPermissions = parsePermissions(permissions);
	for (const e of parsedPermissions.errors) errors.push(`permissions: ${e}`);
	if (!isCodeTier && parsedPermissions.requests.length > 0) {
		errors.push('tier 0 plugins are data-only and must not request permissions');
	}

	const services = parseServiceDeclarations(
		(input as Record<string, unknown>).provides,
		(input as Record<string, unknown>).requires,
		normalizedTier
	);
	errors.push(...services.errors);
	if (errors.length > 0) {
		return { manifest: null, errors };
	}

	const manifest: PluginManifest = {
		id: (id as string).trim(),
		name: (name as string).trim(),
		version: (version as string).trim(),
		tier: normalizedTier,
		maestro: normalizedMaestro,
		...(isNonEmptyString(description) ? { description: (description as string).trim() } : {}),
		...(isNonEmptyString(author) ? { author: (author as string).trim() } : {}),
		...(isNonEmptyString(license) ? { license: (license as string).trim() } : {}),
		...(isNonEmptyString(homepage) ? { homepage: (homepage as string).trim() } : {}),
		...(normalizedCategory ? { category: normalizedCategory } : {}),
		...(beta === true ? { beta: true } : {}),
		...(isNonEmptyString(releaseDate) ? { releaseDate: (releaseDate as string).trim() } : {}),
		...(isPlainObject(contributes) ? { contributes } : {}),
		...(safeEntry ? { entry: safeEntry } : {}),
		...(services.provides.length ? { provides: services.provides } : {}),
		...(services.requires.length ? { requires: services.requires } : {}),
		...(parsedPermissions.requests.length > 0 ? { permissions: parsedPermissions.requests } : {}),
	};
	return { manifest, errors: [] };
}

/** An entry path must be relative and stay inside the plugin directory. Rejects
 * absolute paths, `..` traversal, and a leading `~`. */
function isSafeRelativeEntry(entry: string): boolean {
	if (entry.startsWith('~')) return false;
	if (entry.startsWith('/') || entry.startsWith('\\')) return false;
	if (/^[a-zA-Z]:[\\/]/.test(entry)) return false; // windows drive-absolute
	const parts = entry.split(/[\\/]+/);
	return !parts.includes('..');
}

/** Convenience: is this manifest loadable on the given host API version? */
export function isManifestHostCompatible(manifest: PluginManifest, hostVersion?: string): boolean {
	return isHostApiCompatible(manifest.maestro.minHostApi, hostVersion).compatible;
}

// --- Contributions (types) (from shared/plugins/contributions.ts) -----------
// Ids are namespaced `<pluginId>/<localId>`; localId is the manifest-authored id.

/** A theme a plugin adds to the theme picker. */
export interface ThemeContribution {
	id: string;
	localId: string;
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

/** A scheduled trigger a plugin declares, run by the supervised plugin
 * scheduler. Tier 0 supports only `notify`; `dispatch` needs agents:dispatch. */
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

/** A command a (tier-1) plugin exposes to the command palette; invoking it
 * sends an `invokeCommand` RPC to the plugin's sandbox handler. */
export interface CommandContribution {
	id: string;
	localId: string;
	pluginId: string;
	title: string;
	description?: string;
}

/** Where a panel renders. `settings` uses an independent host Settings card,
 * linked from the owning plugin's management page (Host API 1.23.0+). */
export type PanelPlacement = 'modal' | 'left' | 'right' | 'main' | 'settings';

/** Chrome size for a `modal` panel. `full` renders edge-to-edge (a summonable
 * full-window overlay); absent/invalid parses to `default`. Presentation only -
 * it never changes where a panel routes. Ignored by docked placements. */
export type PanelSize = 'default' | 'full';

/** A UI panel a (tier-1) plugin contributes, rendered in a locked-down sandboxed
 * iframe. `entry` is a plugin-relative HTML file (traversal-checked). */
export interface PanelContribution {
	id: string;
	localId: string;
	pluginId: string;
	title: string;
	entry: string;
	placement: PanelPlacement;
	size: PanelSize;
	hostSettings?: ('media' | 'dictation')[];
}

/** A runtime agent a (tier-1) plugin registers - a Left Bar entry backed by a
 * plugin-declared CLI. NOTE: actually SPAWNING it is a separate, security-
 * reviewed wiring step, not enabled by registration alone. */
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
 * `ui:contribute` capability, so an enabled plugin WITHOUT that grant
 * contributes none.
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

export function isHostViewBlocks(value: unknown): value is HostViewBlocks {
	return Array.isArray(value);
}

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

// --- Events (from shared/plugins/events.ts) ---------------------------------

/** The fixed catalog of topics a plugin may subscribe to. */
export const PLUGIN_EVENT_TOPICS = [
	'session.created',
	'session.updated',
	'session.removed',
	'agent.awaiting', // an agent is blocked waiting on input (no prompt text)
	'agent.statusChanged',
	'cue.fired', // a Maestro Cue trigger fired (type only)
	'agent.exited', // an agent process exited (sessionId + exit code, no output)
	'agent.error', // an agent surfaced an error (type + recoverable, no message body)
	'usage.updated', // token/cost usage update for a session (counts only)
	'run.completed', // a batch query/auto-run completed (timing + source, no output)
	'cue.runStarted', // a Cue automation run started (ids only)
	'cue.runFinished', // a Cue automation run reached a terminal state (status only)
	'history.entryAdded', // a history entry was added (ids/classification only)
	'agent.completed', // an agent reached a terminal state (metadata only, no output)
	'tool.executed', // a tool call started or finished (name + timing only, no arguments or results)
	'session.activated', // the focused agent changed (ids only, no titles or content)
] as const;

export type PluginEventTopic = (typeof PLUGIN_EVENT_TOPICS)[number];

export function isPluginEventTopic(value: unknown): value is PluginEventTopic {
	return typeof value === 'string' && (PLUGIN_EVENT_TOPICS as readonly string[]).includes(value);
}

/** Metadata-only payload per topic. Never message bodies, prompt text, agent
 * output, file contents, or secret-bearing fields. */
export interface PluginEventPayloads {
	'session.created': { sessionId: string; title?: string; agentId?: string; projectPath?: string };
	'session.updated': { sessionId: string; title?: string; status?: string };
	'session.removed': { sessionId: string };
	'agent.awaiting': { agentId: string; tabId?: string; kind?: string; risk?: string };
	'agent.statusChanged': { agentId: string; tabId?: string; status: string };
	'cue.fired': { cueType: string; projectPath?: string };
	'agent.exited': { sessionId: string; exitCode: number };
	'agent.error': { sessionId: string; agentId?: string; errorType: string; recoverable: boolean };
	'usage.updated': {
		sessionId: string;
		inputTokens: number;
		outputTokens: number;
		cacheReadInputTokens: number;
		cacheCreationInputTokens: number;
		totalCostUsd: number;
		contextWindow: number;
		reasoningTokens?: number;
	};
	'run.completed': {
		sessionId: string;
		agentType: string;
		source: 'user' | 'auto';
		durationMs: number;
		projectPath?: string;
		tabId?: string;
	};
	'cue.runStarted': { runId: string; sessionId: string; subscriptionName: string };
	'cue.runFinished': {
		runId: string;
		sessionId: string;
		subscriptionName: string;
		status: string;
		pipelineName?: string;
		durationMs?: number;
	};
	'history.entryAdded': {
		entryId: string;
		sessionId?: string;
		agentId?: string;
		tabId?: string;
		projectPath?: string;
		kind?: string;
		source?: string;
		createdAt?: string | number;
	};
	'agent.completed': {
		sessionId: string;
		agentId?: string;
		tabId?: string;
		status: 'completed' | 'failed' | 'cancelled' | 'interrupted' | string;
		exitCode?: number;
		durationMs?: number;
		projectPath?: string;
		source?: 'user' | 'auto' | 'cue' | 'background' | string;
		startedAt?: string;
		completedAt?: string;
		costUsd?: number;
		runId?: string;
		parentRunId?: string;
		providerSessionId?: string;
		queueDepth?: number;
		inputTokens?: number;
		outputTokens?: number;
		cacheReadInputTokens?: number;
		cacheCreationInputTokens?: number;
		reasoningTokens?: number;
		totalTokens?: number;
		chainRootId?: string;
		parentEventId?: string;
		pipelineId?: string;
		pipelineName?: string;
		lineageDepth?: number;
	};
	/** A tool call transitioned. Name + timing ONLY: the tool's `state` object,
	 * arguments and results are content-bearing and must never appear here. */
	'tool.executed': {
		sessionId: string;
		tabId?: string;
		toolName: string;
		toolCallId?: string;
		/** Best-effort lifecycle string (e.g. running / completed / failed) when
		 * the provider reports one; omitted otherwise. */
		phase?: string;
		timestamp: number;
		durationMs?: number;
	};
	/** The focused agent changed. Opaque ids ONLY - no title, no project path,
	 * nothing derived from the session's content. */
	'session.activated': { sessionId: string; tabId?: string };
}

/** A typed host event. */
export interface PluginEvent<T extends PluginEventTopic = PluginEventTopic> {
	topic: T;
	/** ISO-8601 timestamp. */
	at: string;
	payload: PluginEventPayloads[T];
}

// --- Host RPC (from shared/plugins/rpc-protocol.ts) -------------------------

/** The host API surface as ONE data-driven table: method -> { capability }. The
 * method union, the runtime list, and the method->capability map all DERIVE from
 * this. `satisfies` makes a typo'd capability a compile error. */
export const HOST_API = {
	'net.requestTlsConsent': { capability: 'net:tls' },
	'secrets.remove': { capability: 'secrets:use' },
	'invocations.inspect': { capability: 'invocations:inspect' },
	'net.tlsOpen': { capability: 'net:tls' },
	'net.tlsRead': { capability: 'net:tls' },
	'net.tlsWrite': { capability: 'net:tls' },
	'net.tlsClose': { capability: 'net:tls' },
	'secrets.requestSetup': { capability: 'secrets:use' },
	'records.read': { capability: 'records:read' },
	'records.requestCommit': { capability: 'records:confirm' },
	'events.consumers': { capability: 'events:publish' },
	'events.begin': { capability: 'events:publish' },
	'events.publish': { capability: 'events:publish' },

	'fs.read': { capability: 'fs:read' },
	'fs.write': { capability: 'fs:write' },
	'services.register': { capability: 'services:provide' },
	'services.unregister': { capability: 'services:provide' },
	'services.readiness': { capability: 'services:provide' },
	'services.status': { capability: 'services:call' },
	'services.openSettings': { capability: 'services:call' },
	'services.start': { capability: 'services:call' },
	'services.result': { capability: 'services:call' },
	'services.cancel': { capability: 'services:call' },
	'services.media.probe': { capability: 'media:tools' },
	'services.media.decode': { capability: 'media:tools' },
	'services.media.run': { capability: 'media:tools' },
	'media.status': { capability: 'media:tools' },
	'media.transcriptionStatus': { capability: 'media:tools' },
	'media.transcribe': { capability: 'media:tools' },
	'media.open': { capability: 'media:tools' },
	'media.download': { capability: 'media:tools' },
	'media.probe': { capability: 'media:tools' },
	'media.decode': { capability: 'media:tools' },
	'media.run': { capability: 'media:tools' },
	'media.close': { capability: 'media:tools' },
	'net.fetch': { capability: 'net:fetch' },
	'net.connect': { capability: 'net:connect' },
	'net.send': { capability: 'net:connect' },
	'net.close': { capability: 'net:connect' },
	'agents.list': { capability: 'agents:read' },
	'agents.get': { capability: 'agents:read' },
	'agents.dispatch': { capability: 'agents:dispatch' },
	'agents.send': { capability: 'agents:dispatch' },
	'agents.completeConversation': { capability: 'agents:dispatch' },
	'agents.restoreConversation': { capability: 'agents:dispatch' },
	'agents.generateTitle': { capability: 'agents:dispatch' },
	'notifications.toast': { capability: 'notifications:toast' },
	'settings.get': { capability: 'settings:read' },
	'settings.set': { capability: 'settings:write' },
	'sessions.list': { capability: 'sessions:read' },
	'sessions.get': { capability: 'sessions:read' },
	'sessions.create': { capability: 'sessions:create' },
	'sessions.update': { capability: 'sessions:write' },
	'sessions.delete': { capability: 'sessions:write' },
	'sessions.focus': { capability: 'sessions:focus' },
	'history.list': { capability: 'history:read' },
	'history.get': { capability: 'history:read' },
	'transcripts.read': { capability: 'transcripts:read' },
	'transcripts.append': { capability: 'transcripts:write' },
	'storage.get': { capability: 'storage:read' },
	'storage.keys': { capability: 'storage:read' },
	'storage.set': { capability: 'storage:write' },
	'storage.delete': { capability: 'storage:write' },
	'storage.sql': { capability: 'storage:sql' },
	'fs.watch': { capability: 'fs:watch' },
	'ui.runCommand': { capability: 'ui:command' },
	'ui.hostViewUpdate': { capability: 'ui:hostView' },
	'ui.hostViewRemove': { capability: 'ui:hostView' },
	'ui.panelPost': { capability: 'ui:panel' },
	'ui.openPanel': { capability: 'ui:panel' },
	'ui.closePanel': { capability: 'ui:panel' },
	'ui.togglePanel': { capability: 'ui:panel' },
	'tabs.list': { capability: 'tabs:manage' },
	'tabs.create': { capability: 'tabs:manage' },
	'tabs.focus': { capability: 'tabs:manage' },
	'tabs.close': { capability: 'tabs:manage' },
	'events.subscribe': { capability: 'events:subscribe' },
	'events.unsubscribe': { capability: 'events:subscribe' },
	'shell.openExternal': { capability: 'shell:openExternal' },
	'process.spawn': { capability: 'process:spawn' },
	'decisions.record': { capability: 'decisions:write' },
	'power.preventSleep': { capability: 'power:preventSleep' },
	'power.releaseSleep': { capability: 'power:preventSleep' },
	'background.register': { capability: 'background:service' },
	'background.unregister': { capability: 'background:service' },
	'background.list': { capability: 'background:service' },
	'ui.groupingPublish': { capability: 'ui:grouping' },
	'ui.groupingClear': { capability: 'ui:grouping' },
} as const satisfies Record<string, { capability: PluginCapability }>;

/** The fixed set of host methods a sandbox may call (derived from HOST_API). */
export type HostMethod = keyof typeof HOST_API;

export const HOST_METHODS: readonly HostMethod[] = Object.keys(HOST_API) as HostMethod[];

/** Which capability each host method requires (derived from HOST_API). */
export const HOST_METHOD_CAPABILITY: Record<HostMethod, PluginCapability> = Object.fromEntries(
	(Object.keys(HOST_API) as HostMethod[]).map((m) => [m, HOST_API[m].capability])
) as Record<HostMethod, PluginCapability>;

export function isHostMethod(value: unknown): value is HostMethod {
	return typeof value === 'string' && (HOST_METHODS as readonly string[]).includes(value);
}

// --- Sandbox runtime surface (mirrors main/plugins/plugin-sandbox-entry.ts
//     buildSdk) + identity helpers. Every method is a broker-gated RPC; return
//     shapes the host keeps internal are typed structurally (`unknown`). -----

/** Session metadata visible to plugins. Never includes transcript/message bodies. */
export interface MaestroSessionMetadata {
	id: string;
	title?: string;
	agentId?: string;
	status?: string;
	createdAt?: number;
	updatedAt?: number;
	projectPath?: string;
	tabId?: string;
}

/** Metadata-only history entry visible to plugins. Never includes raw transcript content. */
export interface MaestroHistoryEntry {
	id: string;
	sessionId?: string;
	agentId?: string;
	tabId?: string;
	projectPath?: string;
	kind?: string;
	source?: string;
	createdAt?: string | number;
	metadata?: Record<string, unknown>;
}

export interface MaestroTab {
	id: string;
	title?: string;
	sessionId?: string;
	agentId?: string;
	status?: string;
	projectPath?: string;
}

export interface MaestroSqlResult<Row extends Record<string, unknown> = Record<string, unknown>> {
	rows: Row[];
	rowsAffected?: number;
	lastInsertRowid?: number | string;
}

export interface MaestroSleepHandle {
	id: string;
}

/** Wire shape of a successful `background.register` call. (Fixed alongside
 * 1.8.0: the host has always returned `serviceId`, not `id`.) */
export interface MaestroBackgroundServiceRegistration {
	serviceId: string;
}

/** Supervision state of a plugin's background services. */
export type MaestroBackgroundState = 'running' | 'restarting' | 'failed-permanent' | 'stopped';

/** Health snapshot returned by `background.list` (the calling plugin's own
 * services only). `restarts` counts consecutive crash-restart attempts in the
 * current failure streak; `failed-permanent` means the host gave up restarting
 * until the plugin is re-enabled. */
export interface MaestroBackgroundHealth {
	pluginId: string;
	state: MaestroBackgroundState;
	restarts: number;
	services: Array<{ id: string; name?: string; registeredAt?: number }>;
	lastError?: string;
}

/** Read/write/watch files inside the plugin's granted path scopes. */
export interface MaestroFsApi {
	read(path: string): Promise<string>;
	write(path: string, contents: string): Promise<void>;
	watch(path: string, opts?: unknown): Promise<unknown>;
}

/** HTTP(S) fetch (`net:fetch`) plus persistent outbound websockets
 * (`net:connect`). `connect` opens a host-owned socket to the target and
 * resolves to an opaque `socketId` handle; frames arrive as topic-string events
 * on `net.connect:<socketId>`. `send` writes a frame and `close` tears the
 * socket down. Both `send`/`close` reference the socket by its handle; the host
 * re-authorizes the socket's origin host. */
export interface MaestroNetApi {
	requestTlsConsent(params: PluginEndpoint & { secret: boolean }): Promise<{ granted: true }>;
	tlsOpen(params: PluginEndpoint & { invocationId: string }): Promise<{ streamId: string }>;
	tlsRead(params: {
		streamId: string;
		invocationId: string;
		maxBytes: number;
	}): Promise<{ base64: string; eof: boolean }>;
	tlsWrite(params: {
		streamId: string;
		invocationId: string;
		parts: PluginTlsPart[];
	}): Promise<{ writtenBytes: number }>;
	tlsClose(params: { streamId: string }): Promise<{ closed: true }>;
	fetch(url: string, init?: unknown): Promise<unknown>;
	connect(
		url: string,
		opts?: { protocols?: string | readonly string[]; headers?: Record<string, string> }
	): Promise<unknown>;
	send(socketId: string, data: unknown): Promise<unknown>;
	close(socketId: string, opts?: { code?: number; reason?: string }): Promise<unknown>;
}

/** List/read agents (`agents:read`) and dispatch prompts (`agents:dispatch`). */
export type AgentSendProgressEvent =
	| { type: 'activity'; text: string; at: string }
	| { type: 'commentary'; text: string; at: string }
	| {
			type: 'tool';
			tool: string;
			status: 'started' | 'completed' | 'failed';
			at: string;
			/** English public action, at most 120 chars, from allowlisted tool metadata. */
			summary?: string;
	  };

/** One completed original from the authenticated plugin's own media job. */
export interface OriginalAttachmentRef {
	jobId: string;
	audioId: string;
}
/** Staging evidence only; does not prove provider inspection of audio. */
export interface OriginalAttachmentReceipt {
	filename: string;
	bytes: number;
	sha256: string;
}

export interface MaestroAgentsApi {
	list(): Promise<unknown>;
	get(agentId: string): Promise<unknown>;
	dispatch(agentId: string, prompt: string, opts?: unknown): Promise<unknown>;
	/** Isolated cheap naming turn; never creates or resumes a provider conversation. */
	generateTitle(agentId: string, firstMessage: string): Promise<string | null>;
	/** Fresh provider session unless sessionId is supplied; never a desktop tab id. */
	send(
		agentId: string,
		prompt: string,
		opts?: {
			sessionId?: string;
			conversationId?: string;
			messageId?: string;
			onProgress?: (event: AgentSendProgressEvent) => void;
			originalAttachments?: readonly [OriginalAttachmentRef];
		}
	): Promise<{
		success: boolean;
		response: string | null;
		sessionId: string | null;
		conversationId?: string;
		tabId?: string;
		replayed?: boolean;
		error?: string;
		originalAttachments?: readonly [OriginalAttachmentReceipt];
	}>;
	restoreConversation(
		agentId: string,
		opts: { conversationId: string; sessionId: string }
	): Promise<{
		success: boolean;
		sessionId: string | null;
		tabId?: string;
		conversationId?: string;
	}>;
	completeConversation(
		agentId: string,
		opts: { conversationId: string; messageId: string }
	): Promise<{ success: boolean }>;
}

/** Read metadata-only history entries (`history:read`). */
export interface MaestroHistoryApi {
	list(params?: {
		sessionId?: string;
		projectPath?: string;
		kind?: string;
		limit?: number;
		before?: string | number;
	}): Promise<MaestroHistoryEntry[]>;
	get(entryId: string): Promise<MaestroHistoryEntry | null>;
}

/** Raise a toast notification (`notifications:toast`). */
export interface MaestroNotificationsApi {
	toast(message: string, opts?: unknown): Promise<void>;
}

/** Read non-secret settings (`settings:read`) and write the plugin's OWN
 * namespaced settings (`settings:write`). */
export interface MaestroSettingsApi {
	get(key: string): Promise<unknown>;
	set(key: string, value: unknown): Promise<void>;
}

/** List/read session metadata (`sessions:read`), create sessions
 * (`sessions:create`), and update/remove session metadata (`sessions:write`).
 * NEVER raw transcript content - see MaestroTranscriptsApi for that. */
export interface MaestroSessionsApi {
	list(): Promise<MaestroSessionMetadata[]>;
	get(sessionId: string): Promise<MaestroSessionMetadata | null>;
	create(params?: {
		title?: string;
		agentId?: string;
		projectPath?: string;
		tabId?: string;
		metadata?: Record<string, unknown>;
	}): Promise<MaestroSessionMetadata>;
	update(
		sessionId: string,
		patch: {
			title?: string;
			status?: string;
			projectPath?: string;
			metadata?: Record<string, unknown>;
		}
	): Promise<MaestroSessionMetadata>;
	delete(sessionId: string): Promise<void>;
	/** Move the user's focus to an existing session (`sessions:focus`), landing on
	 * its AI tab. Omit `tabId` to keep whichever AI tab that session already had
	 * active. Navigation only - it neither reads nor modifies the session. */
	focus(sessionId: string, tabId?: string): Promise<void>;
}

/** Read PROJECTED, consented, audited session content (`transcripts:read`) or
 * append brokered transcript entries (`transcripts:write`). Pass `projectPath`
 * (from session metadata) so a project-scoped grant authorizes; omit it only
 * with an unscoped grant. */
export interface MaestroTranscriptsApi {
	read(params: {
		sessionId: string;
		fields: string[];
		projectPath?: string;
		limit?: number;
		since?: number;
	}): Promise<Array<Record<string, unknown>>>;
	append(params: {
		sessionId: string;
		projectPath?: string;
		entries: Array<Record<string, unknown>>;
	}): Promise<unknown>;
}

/** The plugin's OWN private stores (`storage:read` / `storage:write` / `storage:sql`). */
export interface MaestroStorageApi {
	get(key: string): Promise<unknown>;
	set(key: string, value: string): Promise<void>;
	delete(key: string): Promise<unknown>;
	keys(): Promise<unknown>;
	sql<Row extends Record<string, unknown> = Record<string, unknown>>(
		query: string,
		params?: readonly unknown[]
	): Promise<MaestroSqlResult<Row>>;
}

/** Update or remove a previously declared host-rendered BlockView (`ui:hostView`). */
export interface MaestroHostViewApi {
	update(id: string, blocks: HostViewBlocks): Promise<void>;
	remove(id: string): Promise<void>;
}

/** Invoke a registered command-palette command (`ui:command`) or access
 * host-rendered BlockViews. */
export interface MaestroGroupingApi {
	publish(params: {
		id: string;
		groups: readonly { id: string; label: string; parentId?: string }[];
		assignments: Record<string, string>;
	}): Promise<void>;
	clear(id: string): Promise<void>;
}

export interface MaestroUiApi {
	runCommand(commandId: string, args?: unknown): Promise<unknown>;
	readonly hostView: MaestroHostViewApi;
	readonly grouping: MaestroGroupingApi;
	/** Push a live JSON snapshot to one of this plugin's own declared panels
	 * (`ui:panel`). Delivered to the panel page as a `maestro:panelData` window
	 * message; JSON-only, capped at MAX_PANEL_POST_BYTES, no reply channel. */
	panelPost(panelId: string, data: unknown): Promise<void>;
	/** Open this plugin's own modal overlay or settings card (Host API 1.23.0)
	 * (`ui:panel`). Own-panels-only: a foreign or namespaced id never resolves,
	 * and other docked placements are rejected. */
	openPanel(panelId: string): Promise<void>;
	/** Hide one of this plugin's own modal panels, if it is the open one. */
	closePanel(panelId: string): Promise<void>;
	/** Open the panel, or close it if it is already the open one - the
	 * press-again-to-dismiss half of a hotkey-summoned overlay. */
	togglePanel(panelId: string): Promise<void>;
}

/** Manage Maestro tabs (`tabs:manage`). */
export interface MaestroTabsApi {
	list(): Promise<MaestroTab[]>;
	create(params?: {
		title?: string;
		sessionId?: string;
		agentId?: string;
		projectPath?: string;
	}): Promise<MaestroTab>;
	focus(tabId: string): Promise<void>;
	close(tabId: string): Promise<void>;
}

/** A plugin's local handler for a delivered host event (metadata-only payload). */
export type MaestroEventHandler<T extends PluginEventTopic = PluginEventTopic> = (
	payload: PluginEventPayloads[T],
	meta: { topic: T; at: string }
) => void;

/** Subscribe to host event topics (`events:subscribe`). Payloads are
 * metadata-only; topics are the fixed PluginEventTopic catalog. */
export interface MaestroEventsApi {
	consumers(topic: string): Promise<PluginConsumer[]>;
	begin(consumerId: string): Promise<{ invocationId: string; callerAgentId: string }>;
	publish(params: {
		invocationId: string;
		eventId: string;
		metadata: PluginJson;
	}): Promise<PluginReceipt>;
	on<T extends PluginEventTopic>(topic: T, handler: MaestroEventHandler<T>): void;
	subscribe(topics: readonly PluginEventTopic[]): Promise<unknown>;
	unsubscribe(topics?: readonly PluginEventTopic[]): Promise<unknown>;
}

/** Register handlers for commands the host dispatches to this plugin. */
export interface MaestroCommandsApi {
	register(commandId: string, handler: (args: unknown) => unknown): void;
}

/** Register handlers for agent tools the host invokes on this plugin. */
export interface MaestroToolsApi {
	register(
		localId: string,
		handler: (
			args: unknown,
			context: {
				readonly callerAgentId: string | null;
				readonly invocationId?: string;
			}
		) => unknown
	): void;
}

/** Ask the OS to open an external URL (`shell:openExternal`). */
export interface MaestroShellApi {
	openExternal(url: string, opts?: unknown): Promise<void>;
}

/** Run a shell command (`process:spawn`, highest risk). */
export interface MaestroProcessApi {
	spawn(command: string, opts?: unknown): Promise<unknown>;
}

/** Record brokered decisions (`decisions:write`). */
export interface MaestroDecisionsApi {
	record(decision: {
		id?: string;
		kind: string;
		status: string;
		sessionId?: string;
		metadata?: Record<string, unknown>;
	}): Promise<unknown>;
}

/** Request/release a host wake lock (`power:preventSleep`). */
export interface MaestroPowerApi {
	preventSleep(reason: string, opts?: unknown): Promise<MaestroSleepHandle>;
	releaseSleep(handleId: string): Promise<void>;
}

/** Register supervised background work (`background:service`). Registration
 * survives sandbox crashes: the host restarts the plugin with bounded backoff
 * and the plugin's activate path re-registers. */
export interface MaestroBackgroundApi {
	register(service: {
		id: string;
		name?: string;
		description?: string;
		triggers?: readonly string[];
	}): Promise<MaestroBackgroundServiceRegistration>;
	unregister(serviceId: string): Promise<void>;
	/** Supervised health of this plugin's own background services. */
	list(): Promise<MaestroBackgroundHealth>;
}

/** Bounded host media primitives and local-only Dictation clips. */
export const MEDIA_LIMITS = {
	maxDownloadBytes: 8 * 1024 * 1024,
	maxDurationSeconds: 120,
	jobTimeoutMs: 120_000,
	maxProcessOutputBytes: 16 * 1024,
	maxResultBytes: 128 * 1024,
	maxTranscriptChars: 12000,
	maxPcmBytes: 4 * 1024 * 1024,
	maxJobsPerPlugin: 2,
	maxJobs: 4,
} as const;

/** Only multilingual model IDs; never a plugin-selected filesystem path. */
export const MEDIA_MODEL_IDS = [
	'tiny',
	'base',
	'small',
	'medium',
	'large-v1',
	'large-v2',
	'large-v3',
	'large-v3-turbo',
] as const;
export type MediaModelId = (typeof MEDIA_MODEL_IDS)[number];
export const MEDIA_ERROR_CODES = [
	'MediaInvalid',
	'MediaDenied',
	'MediaUnavailable',
	'MediaTooLarge',
	'MediaTooLong',
	'MediaTimeout',
	'MediaCancelled',
	'MediaBusy',
	'MediaProcessFailed',
	'MediaOutputTooLarge',
	'MediaLanguageUnsupported',
] as const;
export type MediaErrorCode = (typeof MEDIA_ERROR_CODES)[number];

/** Stable error.code across the host RPC; diagnostic text contains only this code. */
export interface MediaFailure extends Error {
	code: MediaErrorCode;
}

export interface MediaProbe {
	container: 'ogg' | 'wav';
	durationSeconds: number;
	streams: { type: 'audio'; codec: 'opus' | 'pcm_s16le'; sampleRate: number; channels: number }[];
}
export interface MediaToolStatus {
	profiles: 'whisper-cli'[];
	models: MediaModelId[];
	missing: ('ffprobe' | 'ffmpeg' | 'whisper-cli' | 'model-directory')[];
}
export interface MediaRunOptions {
	profile: 'whisper-cli';
	model: MediaModelId;
	/** Lowercase Whisper language code or auto (default). Translation is always off. */
	language?: string;
}
export interface MediaTranscriptionStatus {
	state: 'ready' | 'unavailable';
	taskId: 'dictation';
	/** Selected host Dictation language; null if no supported local assignment. */
	language: 'de' | 'en' | null;
	modelId: string | null;
	languages: string[];
	reason: string | null;
}
export interface MediaTranscriptionResult {
	text: string;
	language: 'de' | 'en';
	durationSeconds: number;
	modelId: string;
	translated: false;
}

export interface MaestroMediaApi {
	status(): Promise<MediaToolStatus>;
	/** Local Dictation and ffprobe/ffmpeg readiness; never loads a model or probes cloud. */
	transcriptionStatus(): Promise<MediaTranscriptionStatus>;
	/** Decoded own PCM through the core pool. Omit language to use the host setting; an explicit value must match it. No live voice session. */
	transcribe(
		jobId: string,
		audioId: string,
		options: { language?: 'de' | 'en' }
	): Promise<MediaTranscriptionResult>;
	/** Reserves an opaque job without I/O. Fixed deadline starts here. */
	open(): Promise<{ jobId: string }>;
	download(jobId: string, url: string): Promise<{ audioId: string; bytes: number }>;
	probe(jobId: string, audioId: string): Promise<MediaProbe>;
	decode(jobId: string, audioId: string): Promise<{ audioId: string; durationSeconds: number }>;
	run(jobId: string, audioId: string, options: MediaRunOptions): Promise<{ json: string }>;
	/** Cancels pending work, waits for child exit and removes all artifacts. Idempotent. */
	close(jobId: string): Promise<void>;
}

/** The full `maestro` runtime surface handed to `activate(maestro)`. Frozen and
 * namespaced exactly as the host injects it. */
export interface MaestroSdk {
	readonly invocations: {
		inspect(invocationId: string): Promise<{ callerAgentId: string; active: true }>;
	};
	readonly secrets: {
		remove(params: { secretRef: string }): Promise<{ removed: true }>;
		requestSetup(params: {
			key: string;
			label: string;
			endpoint: PluginEndpoint;
		}): Promise<{ secretRef: string }>;
	};
	readonly records: {
		read(key: string): Promise<PluginRecordValue | null>;
		requestCommit(params: {
			key: string;
			expectedRevision: number;
			value: PluginJson;
			summary: string;
		}): Promise<{ revision: number }>;
	};
	readonly services: MaestroServicesApi;
	readonly media: MaestroMediaApi;
	readonly pluginId: string;
	readonly fs: MaestroFsApi;
	readonly net: MaestroNetApi;
	readonly agents: MaestroAgentsApi;
	readonly history: MaestroHistoryApi;
	readonly notifications: MaestroNotificationsApi;
	readonly settings: MaestroSettingsApi;
	readonly sessions: MaestroSessionsApi;
	readonly transcripts: MaestroTranscriptsApi;
	readonly storage: MaestroStorageApi;
	readonly ui: MaestroUiApi;
	readonly tabs: MaestroTabsApi;
	readonly events: MaestroEventsApi;
	readonly commands: MaestroCommandsApi;
	readonly tools: MaestroToolsApi;
	readonly shell: MaestroShellApi;
	readonly process: MaestroProcessApi;
	readonly decisions: MaestroDecisionsApi;
	readonly power: MaestroPowerApi;
	readonly background: MaestroBackgroundApi;
}

/** The default export shape a tier >= 1 plugin's entry module assigns. Both
 * hooks are optional; `activate` receives the brokered SDK. */
export interface PluginModule {
	activate?(maestro: MaestroSdk): void | Promise<void>;
	deactivate?(): void | Promise<void>;
}

/** Identity helper: type-check a plugin.json object against PluginManifest at
 * authoring time. Pair with validatePluginManifest for the runtime check. */
export function defineManifest(m: PluginManifest): PluginManifest {
	return m;
}

/** Identity helper: type-check a plugin module's activate/deactivate hooks. */
export function definePlugin(p: PluginModule): PluginModule {
	return p;
}

// Vendored host-known service contracts; parity is pinned by the SDK drift tests.
export const TRANSCRIPTION_CONTRACT = 'maestro.audio.transcribe';
export const TRANSCRIPTION_VERSION = '1.0.0';
export const TRANSCRIPTION_LANGUAGES = ['de', 'en'] as const;
export const SERVICE_LIMITS = {
	declarations: 16,
	requestBytes: 4096,
	resultBytes: 64 * 1024,
	textCharacters: 12_000,
	calls: 4,
	callsPerPlugin: 2,
	timeoutMs: MEDIA_LIMITS.jobTimeoutMs,
} as const;
export const SERVICE_ERROR_CODES = [
	'ServiceDenied',
	'ServiceUnavailable',
	'ServiceIncompatible',
	'ServiceBusy',
	'ServiceTimeout',
	'ServiceCancelled',
	'ServiceInvalid',
	'ServiceEmpty',
	'ServiceFailed',
] as const;
export type ServiceErrorCode = (typeof SERVICE_ERROR_CODES)[number];
export interface ProvidedService {
	id: string;
	contract: typeof TRANSCRIPTION_CONTRACT;
	version: string;
	settingsPanel?: string;
}
export interface RequiredService {
	id: string;
	provider: string;
	service: string;
	contract: typeof TRANSCRIPTION_CONTRACT;
	version: string;
	optional?: boolean;
}
export interface TranscriptionRequest {
	jobId: string;
	audioId: string;
	model: MediaModelId;
	language: (typeof TRANSCRIPTION_LANGUAGES)[number];
}
export interface TranscriptionResult {
	text: string;
	language: string;
	durationSeconds: number;
	model: MediaModelId;
	multilingual: true;
	translated: false;
}
/** Provider sees minted aliases and the original deadline, never owner handles or URLs. */
export interface TranscriptionInvocation {
	callId: string;
	audioId: string;
	expiresAt: number;
	model: MediaModelId;
	language: (typeof TRANSCRIPTION_LANGUAGES)[number];
}
export interface PluginServiceStatus {
	state: 'ready' | 'unavailable' | 'denied' | 'incompatible' | 'busy';
	provider: string;
	service: string;
	contract: typeof TRANSCRIPTION_CONTRACT;
	version?: string;
	settingsTarget?: { kind: 'plugin-panel'; pluginId: string; panelId: string };
	readiness?: MediaToolStatus & { languages: readonly string[] };
}
export interface ServiceInvocationContext {
	isCancelled(): boolean;
	onCancel(callback: () => void): () => void;
}
export interface MaestroServicesApi {
	register(
		serviceId: string,
		handler: (
			request: TranscriptionInvocation,
			context: ServiceInvocationContext
		) => Promise<TranscriptionResult>
	): Promise<void>;
	unregister(serviceId: string): Promise<void>;
	status(requirementId: string): Promise<PluginServiceStatus>;
	openSettings(requirementId: string): Promise<void>;
	/** Reserves synchronously in the host. Caller must cancel a late successful start after local cancellation. */
	start(requirementId: string, request: TranscriptionRequest): Promise<{ callId: string }>;
	result(callId: string): Promise<TranscriptionResult>;
	cancel(callId: string): Promise<void>;
	/** Provider diagnostics, no paths, only for an own declared service with scoped consent. */
	readiness(serviceId: string): Promise<MediaToolStatus & { languages: readonly string[] }>;
	readonly media: {
		probe(callId: string, audioId: string): Promise<MediaProbe>;
		decode(callId: string, audioId: string): Promise<{ audioId: string; durationSeconds: number }>;
		run(callId: string, audioId: string): Promise<{ json: string }>;
	};
}

const LOCAL_SERVICE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const PROVIDER_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

/** Exact provider/service pair, using the same bounded IDs as service declarations. */
export function isValidServiceCallTarget(target: string): boolean {
	const parts = target.split('/');
	return (
		parts.length === 2 &&
		PROVIDER_ID.exec(parts[0])?.[0] === parts[0] &&
		LOCAL_SERVICE_ID.exec(parts[1])?.[0] === parts[1]
	);
}

/** Admit any non-null object except arrays; callers still enforce closed fields and domain constraints. */
function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/** Closed, bounded declarations; only contracts the host can validate are admitted. */
export function parseServiceDeclarations(
	provides: unknown,
	requires: unknown,
	tier: number
): { provides: ProvidedService[]; requires: RequiredService[]; errors: string[] } {
	const out: { provides: ProvidedService[]; requires: RequiredService[]; errors: string[] } = {
		provides: [],
		requires: [],
		errors: [],
	};
	for (const [kind, raw] of [
		['provides', provides],
		['requires', requires],
	] as const) {
		if (raw === undefined) continue;
		if (tier < 1 || !Array.isArray(raw) || raw.length > SERVICE_LIMITS.declarations) {
			out.errors.push(
				`${kind}: expected at most ${SERVICE_LIMITS.declarations} code-tier service declarations`
			);
			continue;
		}
		const ids = new Set<string>();
		for (const item of raw) {
			const allowed =
				kind === 'provides'
					? ['id', 'contract', 'version', 'settingsPanel']
					: ['id', 'provider', 'service', 'contract', 'version', 'optional'];
			if (
				!object(item) ||
				Object.keys(item).some((key) => !allowed.includes(key)) ||
				typeof item.id !== 'string' ||
				!LOCAL_SERVICE_ID.test(item.id) ||
				ids.has(item.id) ||
				item.contract !== TRANSCRIPTION_CONTRACT ||
				typeof item.version !== 'string' ||
				item.version.length > 128
			) {
				out.errors.push(`${kind}: invalid or duplicate service declaration`);
				continue;
			}
			ids.add(item.id);
			if (kind === 'provides') {
				if (
					!/^1\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(item.version) ||
					!parseSemver(item.version) ||
					parseSemver(item.version)?.major !== 1 ||
					(item.settingsPanel !== undefined &&
						(typeof item.settingsPanel !== 'string' || !LOCAL_SERVICE_ID.test(item.settingsPanel)))
				) {
					out.errors.push('provides: invalid contract version or settingsPanel');
					continue;
				}
				out.provides.push(item as unknown as ProvidedService);
			} else {
				if (
					typeof item.provider !== 'string' ||
					!PROVIDER_ID.test(item.provider) ||
					typeof item.service !== 'string' ||
					!LOCAL_SERVICE_ID.test(item.service) ||
					!/^\^?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(item.version) ||
					!parseSemver(item.version.replace(/^\^/, '')) ||
					(item.optional !== undefined && typeof item.optional !== 'boolean')
				) {
					out.errors.push(
						'requires: invalid pinned provider, service, version range or optional flag'
					);
					continue;
				}
				out.requires.push(item as unknown as RequiredService);
			}
		}
	}
	return out;
}

/** Validate the closed request shape and supported model/language; handle ownership and consent are host checks. */
export function isTranscriptionRequest(value: unknown): value is TranscriptionRequest {
	return (
		object(value) &&
		Object.keys(value).length === 4 &&
		Object.keys(value).every((k) => ['jobId', 'audioId', 'model', 'language'].includes(k)) &&
		typeof value.jobId === 'string' &&
		value.jobId.length > 0 &&
		value.jobId.length <= 64 &&
		typeof value.audioId === 'string' &&
		value.audioId.length > 0 &&
		value.audioId.length <= 64 &&
		(MEDIA_MODEL_IDS as readonly unknown[]).includes(value.model) &&
		(TRANSCRIPTION_LANGUAGES as readonly unknown[]).includes(value.language)
	);
}
/** Require nonempty bounded text, valid duration and the requested model/language without translation. */
export function isTranscriptionResult(
	value: unknown,
	expected: Pick<TranscriptionRequest, 'model' | 'language'>
): value is TranscriptionResult {
	return (
		object(value) &&
		Object.keys(value).length === 6 &&
		Object.keys(value).every((k) =>
			['text', 'language', 'durationSeconds', 'model', 'multilingual', 'translated'].includes(k)
		) &&
		typeof value.text === 'string' &&
		value.text.trim().length > 0 &&
		value.text.length <= SERVICE_LIMITS.textCharacters &&
		value.language === expected.language &&
		value.model === expected.model &&
		value.multilingual === true &&
		value.translated === false &&
		typeof value.durationSeconds === 'number' &&
		Number.isFinite(value.durationSeconds) &&
		value.durationSeconds > 0 &&
		value.durationSeconds <= MEDIA_LIMITS.maxDurationSeconds
	);
}

/** JSON-only plugin primitives. No protocol, account or provider semantics. */
export type PluginJson =
	| null
	| boolean
	| number
	| string
	| PluginJson[]
	| { [key: string]: PluginJson };

export const PLUGIN_PRIMITIVE_ERRORS = {
	PLUGIN_DENIED: 'Plugin access denied.',
	PLUGIN_INVALID: 'Invalid plugin request.',
	PLUGIN_LIMIT: 'Plugin request exceeds a limit.',
	PLUGIN_TIMEOUT: 'Plugin request timed out.',
	PLUGIN_CANCELED: 'Plugin request canceled.',
	PLUGIN_UNAVAILABLE: 'Plugin service unavailable.',
	PLUGIN_CONFLICT: 'Plugin record revision changed.',
	PLUGIN_INTEGRITY: 'Plugin record integrity check failed.',
} as const;
export type PluginPrimitiveErrorCode = keyof typeof PLUGIN_PRIMITIVE_ERRORS;

export interface PluginEndpoint {
	host: string;
	port: number;
}
export type PluginTlsPart = { base64: string } | { secretRef: string; encoding: 'quoted-ascii' };
export interface PluginRecordValue {
	revision: number;
	value: PluginJson;
}
export interface PluginConsumer {
	consumerId: string;
	callerAgentId: string;
	config: PluginJson;
}
export interface PluginReceipt {
	receiptId: string;
	status: 'accepted' | 'duplicate';
}

/** Exact DNS endpoint; no numeric/hex final label, IPs, URLs, wildcards or localhost. */
export function pluginEndpointScope(host: unknown, port: unknown): string | undefined {
	if (
		typeof host !== 'string' ||
		host.length > 253 ||
		!host.includes('.') ||
		!host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
		/^[0-9.]+$/.test(host) ||
		/^(?:[0-9]+|0x[0-9a-f]*)$/.test(host.slice(host.lastIndexOf('.') + 1)) ||
		host.endsWith('.localhost') ||
		!Number.isInteger(port) ||
		(port as number) < 1 ||
		(port as number) > 65535
	)
		return undefined;
	return `${host}:${port}`;
}

export function isPluginEndpointScope(scope: unknown): scope is string {
	if (typeof scope !== 'string') return false;
	const [host, port, extra] = scope.split(':');
	return extra === undefined && pluginEndpointScope(host, Number(port)) === scope;
}

export const PLUGIN_RECORD_KEY_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;
export const PLUGIN_TOPIC_PATTERN = /^[a-z][a-z0-9._-]{0,95}$/;

/** Manifest sentinel grants no endpoint; sets are bounded and canonical. */
export function parsePluginEndpointScopes(scope: unknown): readonly string[] | null {
	if (scope === 'none') return [];
	if (typeof scope !== 'string' || scope.length > 4200) return null;
	const members = scope.split(',');
	if (
		!members.length ||
		members.length > 16 ||
		new Set(members).size !== members.length ||
		!members.every(isPluginEndpointScope)
	)
		return null;
	return members;
}
