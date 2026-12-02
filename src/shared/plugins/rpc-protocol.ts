/**
 * Host <-> sandbox RPC protocol (pure, bundle-safe).
 *
 * A tier-1 plugin runs in an isolated Electron utilityProcess and can reach the
 * host ONLY by sending these typed request messages over a MessagePort. Every
 * host method maps to exactly one capability, and the broker checks that
 * capability (with the call's target) before the host executes anything. There
 * is no generic passthrough - the method set IS the attack surface, kept small
 * and explicit on purpose.
 *
 * This module is the single source of truth for the message shapes and the
 * method->capability mapping, shared by the broker, the sandbox host, and the
 * plugin SDK so all three agree byte-for-byte.
 */

import { pluginEndpointScope } from './primitives';
import type { PluginCapability } from './permissions';

/** Maximum length of a public tool action sent to a plugin. */
export const MAX_AGENT_SEND_TOOL_SUMMARY_CHARS = 120;

/** Public, invocation-scoped progress from a headless agents.send turn. */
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

/** Wire options cannot change the host-selected model, environment or permissions. */
export type AgentSendOptions =
	| {
			sessionId?: string;
			conversationId?: string;
			messageId?: string;
			originalAttachments?: readonly [import('./media-tools').OriginalAttachmentRef];
			mode?: never;
			requestId?: never;
	  }
	| {
			mode: 'draft';
			requestId: string;
			sessionId?: never;
			conversationId?: never;
			messageId?: never;
			originalAttachments?: never;
	  };

/**
 * The host API surface as ONE data-driven table: method -> { capability }. The
 * method-name union, the runtime method list, and the method->capability map are
 * all DERIVED from this single source, so adding a verb is one row and the three
 * can never drift. `satisfies` makes a typo'd capability a compile error. There
 * is no generic eval/exec/invoke(channel): a method absent from this table can
 * never be called - the broker denies it and no handler is registered for it.
 */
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
	'agents.cancel': { capability: 'agents:dispatch' },
	'memory.getSelectedSnapshot': { capability: 'memory:selected' },
	'commands.openDraft': { capability: 'commands:preview' },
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

/**
 * Methods that reference an already-open host resource by an opaque id (a
 * socketId), not by a URL/path the broker can inspect. `extractTarget` returns
 * undefined for them, so the broker CANNOT do its usual scope match - a scoped
 * grant would be wrongly denied. For these the broker confirms only that the
 * capability is held at all; the host handler then re-authorizes the resource's
 * REAL origin (the stored socket URL) against the live grant on every call, so
 * the scope is still enforced (and a mid-stream revoke still denies). Keeping
 * this list here, next to the method table, keeps the broker free of per-method
 * special-casing.
 */
export const HANDLER_REAUTHORIZED_METHODS: ReadonlySet<HostMethod> = new Set<HostMethod>([
	'services.status',
	'services.openSettings',
	'services.start',
	'services.result',
	'net.requestTlsConsent',
	'secrets.remove',
	'net.tlsRead',
	'net.tlsWrite',
	'events.begin',
	'events.publish',
	'net.send',
	'net.close',
]);

/** A request from the sandbox to the host. */
export interface HostRequest {
	/** Monotonic per-sandbox correlation id. */
	id: number;
	method: HostMethod;
	params: unknown;
}

/** The host's reply to a HostRequest. */
export interface HostResponse {
	id: number;
	ok: boolean;
	result?: unknown;
	error?: string;
	/** Stable machine-readable failure code when provided by the host. */
	errorCode?: string;
}

/** Control messages the host sends to the sandbox (not request/response). */
export type HostControlMessage =
	| { kind: 'init'; pluginId: string; entryCode?: string }
	| { kind: 'invokeCommand'; commandId: string; args?: unknown }
	| {
			kind: 'invokeTool';
			id: number;
			commandId: string;
			args?: unknown;
			/** Internal host-issued nested handle; never an agent ID or model argument. */
			invocationId?: string | null;
			context: PluginToolCallerContext;
	  }
	| { kind: 'event'; topic: string; at: string; payload: unknown }
	| { kind: 'progress'; id: number; event: AgentSendProgressEvent }
	| { kind: 'shutdown' };

/**
 * The sandbox's reply to an `invokeTool` control message. Unlike `invokeCommand`
 * (fire-and-forget), a tool is a command-with-result: the host correlates this
 * reply to its request by `id` and resolves/rejects the awaiting caller with the
 * plugin handler's return value (`ok:true, result`) or its error (`ok:false`).
 */
export interface ToolResult {
	kind: 'toolResult';
	id: number;
	ok: boolean;
	result?: unknown;
	error?: string;
	/** Only host-known codes survive a service invocation. */
	errorCode?: string;
}

/** Host-verified call metadata. Never read this identity from tool arguments. */
export interface PluginToolCallerContext {
	callerAgentId: string | null;
}

/**
 * Extract the scope-relevant target from a call's params, for the broker's
 * scope check. Returns undefined for capabilities that take no scope. Defensive:
 * never throws on malformed params (returns undefined, which a scoped grant
 * treats as "deny").
 */
export function extractTarget(method: HostMethod, params: unknown): string | undefined {
	const p = (typeof params === 'object' && params !== null ? params : {}) as Record<
		string,
		unknown
	>;
	switch (method) {
		case 'net.tlsOpen':
			return pluginEndpointScope(p.host, p.port);
		case 'secrets.requestSetup': {
			const endpoint = p.endpoint as Record<string, unknown> | undefined;
			return endpoint && pluginEndpointScope(endpoint.host, endpoint.port);
		}
		case 'records.read':
		case 'records.requestCommit':
			return typeof p.key === 'string' ? p.key : undefined;
		case 'events.consumers':
			return typeof p.topic === 'string' ? p.topic : undefined;
		case 'services.register':
		case 'services.unregister':
		case 'services.readiness':
			return typeof p.serviceId === 'string' ? p.serviceId : undefined;
		case 'services.media.probe':
		case 'services.media.decode':
		case 'services.media.run':
			return 'service-transcription';
		case 'fs.read':
		case 'fs.write':
		case 'fs.watch':
			return typeof p.path === 'string' ? p.path : undefined;
		case 'media.status':
		case 'media.open':
		case 'media.download':
		case 'media.probe':
		case 'media.decode':
		case 'media.run':
		case 'media.close':
			return 'discord-voice';
		case 'net.fetch': {
			const url = typeof p.url === 'string' ? p.url : undefined;
			if (!url) return undefined;
			return hostnameOf(url);
		}
		case 'net.connect': {
			// Mirror net.fetch: the scope target is the connect URL's hostname.
			const url = typeof p.url === 'string' ? p.url : undefined;
			if (!url) return undefined;
			return hostnameOf(url);
		}
		case 'net.send':
		case 'net.close':
			// These params carry only a socketId (no URL); the host handler
			// re-authorizes the origin host of the referenced socket itself, so
			// there is no scope target to extract here.
			return undefined;
		case 'shell.openExternal': {
			const url = typeof p.url === 'string' ? p.url : undefined;
			if (!url) return undefined;
			return openExternalTargetOf(url);
		}
		case 'transcripts.read':
		case 'transcripts.append':
			// Scope target is a PROJECT PATH the plugin claims (obtained from
			// sessions.list metadata). This is only the broker's first-pass hint;
			// the host handler re-authorizes against the session's RESOLVED real
			// projectPath before reading or writing any content.
			return typeof p.projectPath === 'string' ? p.projectPath : undefined;
		case 'agents.dispatch':
		case 'agents.send':
		case 'agents.completeConversation':
		case 'agents.restoreConversation':
		case 'agents.cancel':
		case 'agents.generateTitle':
			// Allowlist scope target: the exact agent id the plugin wants to run.
			// A missing/malformed id yields undefined, which an allowlist grant
			// treats as deny (act verbs never match a target-less call).
			return typeof p.agentId === 'string' ? p.agentId : undefined;
		case 'process.spawn':
			// Allowlist scope target: the host-blessed binary NAME the plugin
			// selects (never a path or shell text - the handler's closed schema
			// and the host-owned registry enforce that).
			return typeof p.command === 'string' ? p.command : undefined;
		default:
			return undefined;
	}
}

/** Parse a URL's hostname without throwing; undefined when unparseable. */
function hostnameOf(url: string): string | undefined {
	try {
		return new URL(url).hostname || undefined;
	} catch {
		return undefined;
	}
}

/**
 * Scope target of a URL a plugin asks the OS to open: the hostname, or for a
 * `file:` URL the whole URL in canonical form (`file:///abs/path`). A local
 * file has no hostname, so it used to give no target, and the broad
 * (unscoped) grant then let a plugin open any file on disk, apps and scripts
 * included. Only a grant that names a `file:` scope covers a `file:` target
 * (`isPermitted`).
 */
function openExternalTargetOf(url: string): string | undefined {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}
	if (parsed.protocol === 'file:') return parsed.href;
	return parsed.hostname || undefined;
}
