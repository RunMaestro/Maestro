/**
 * Another address takes an agent's traffic, so the Maestro proxy sees none of
 * it (pure).
 *
 * An agent's gateway is given to its process as an environment variable (Claude
 * Code) or a config override (Codex). A provider setting can outrank both, and
 * then the agent works, the proxy stays empty, and nothing says why. What wins
 * was measured on Claude Code 2.1.358 and Codex 0.180.0:
 *
 * - Claude Code: `env.ANTHROPIC_BASE_URL` in the account, project or local
 *   settings file beats the variable Maestro sets. RTK's proxy setup writes it.
 * - Codex: `openai_base_url` in `config.toml` loses to Maestro's override, but a
 *   `model_provider` with its own `base_url` is used instead. Headroom sets one.
 * - Any provider: the agent's own variable wins by rule 1 of `gateway.ts`.
 *
 * This only reports. Which proxy to keep is the user's choice, and Maestro edits
 * no other tool's setting. Reading the files is `findProxyConflicts()` in
 * `src/main/local-models/proxy/conflicts.ts`.
 */

import { formatNameList } from '../formatters';
import { isLoopbackGatewayUrl, type AgentGatewayResolution } from './gateway';
import { gatewayPointsAtTokenProxy } from './token-proxy';

/** One setting that sends traffic somewhere else, as one agent meets it. */
export interface ProxyOverride {
	/** The file that holds the setting, or null for the agent's own environment variables. */
	file: string | null;
	setting: string;
	/** The address without credentials or query. Null when it cannot be shown. */
	url: string | null;
}

/** One override and every agent it affects. */
export interface ProxyConflict extends ProxyOverride {
	agents: Array<{ id: string; name: string }>;
}

export const PROXY_CONFLICT_TITLE = 'Two proxies want this traffic. Pick one.';
export const PROXY_CONFLICT_CHOICE =
	"To keep the other address, turn the Maestro proxy off for these agents. To use Maestro's, remove that setting.";

const CLAUDE_BASE_URL = 'ANTHROPIC_BASE_URL';

/** Agents a sentence names before it counts the rest. */
const AGENTS_NAMED = 3;

function record(value: unknown): Record<string, unknown> | null {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function text(value: unknown): string | null {
	return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** An address safe to show: a key can sit in the user part or the query. */
function displayProxyUrl(raw: string): string | null {
	try {
		const url = new URL(raw);
		return `${url.protocol}//${url.host}${url.pathname === '/' ? '' : url.pathname}`;
	} catch {
		return null;
	}
}

function override(
	file: string | null,
	setting: string,
	raw: string,
	port: number
): ProxyOverride | null {
	return gatewayPointsAtTokenProxy(raw, port) ? null : { file, setting, url: displayProxyUrl(raw) };
}

/**
 * The Claude Code setting that outranks the gateway. `layers` are the parsed
 * settings files from the weakest to the strongest.
 */
export function claudeProxyOverride(
	layers: ReadonlyArray<{ file: string; settings: unknown }>,
	port: number
): ProxyOverride | null {
	let deciding: { file: string; raw: string } | null = null;
	for (const { file, settings } of layers) {
		const raw = text(record(record(settings)?.env)?.[CLAUDE_BASE_URL]);
		if (raw !== null) deciding = { file, raw };
	}
	return deciding && override(deciding.file, `env.${CLAUDE_BASE_URL}`, deciding.raw, port);
}

/** The Codex provider that outranks the gateway, from a parsed `config.toml`. */
export function codexProxyOverride(
	file: string,
	config: unknown,
	port: number
): ProxyOverride | null {
	const provider = text(record(config)?.model_provider);
	if (provider === null) return null;
	const raw = text(record(record(record(config)?.model_providers)?.[provider])?.base_url);
	return raw === null ? null : override(file, `model_provider = "${provider}"`, raw, port);
}

/** The agent's own variable, which rule 1 of `gateway.ts` leaves in place. */
export function envProxyOverride(
	gateway: AgentGatewayResolution,
	port: number
): ProxyOverride | null {
	if (gateway.kind !== 'user-override') return null;
	// A config document is not an address, and it may hold a key.
	return gateway.inDocument
		? { file: null, setting: gateway.envVar, url: null }
		: override(null, gateway.envVar, gateway.userValue, port);
}

/** Join the agents that meet the same override, in the order they were found. */
export function groupProxyConflicts(
	found: ReadonlyArray<{ agent: { id: string; name: string }; override: ProxyOverride }>
): ProxyConflict[] {
	const groups = new Map<string, ProxyConflict>();
	for (const { agent, override: entry } of found) {
		const key = JSON.stringify([entry.file, entry.setting, entry.url]);
		const group = groups.get(key);
		if (group) group.agents.push(agent);
		else groups.set(key, { ...entry, agents: [agent] });
	}
	return [...groups.values()];
}

/**
 * A tool this address belongs to by default. A clue and never a claim: any
 * program can listen on the port.
 */
function defaultAddressOwner(url: string | null): string | null {
	if (url === null || !isLoopbackGatewayUrl(url)) return null;
	const port = new URL(url).port;
	return port === '8080' ? 'RTK' : port === '8787' ? 'Headroom' : null;
}

/** One conflict as a sentence: who, which setting, and where the traffic goes. */
export function describeProxyConflict(conflict: ProxyConflict): string {
	const names = conflict.agents.slice(0, AGENTS_NAMED).map((agent) => agent.name);
	const more = conflict.agents.length - names.length;
	const who = formatNameList(more > 0 ? [...names, `${more} more`] : names);
	const where = conflict.file ?? "the agent's own environment variables";
	const owner = defaultAddressOwner(conflict.url);
	const target = conflict.url ?? 'another address';
	const clue = owner ? ` That is the default address of ${owner}'s proxy.` : '';
	return `${who}: ${conflict.setting} in ${where} sends the requests to ${target}, so the Maestro proxy sees none of them.${clue}`;
}
