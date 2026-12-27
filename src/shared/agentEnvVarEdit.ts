/**
 * Editing an agent's env vars from a client that may not read their values.
 *
 * The web bridge strips `customEnvVars` from every reply, because any entry can
 * hold a credential whatever its name says. A browser therefore cannot save the
 * record the way the desktop does (send the whole thing back): it would delete
 * every variable it could not see, or lose the three-way merge against a
 * baseline it never had (#2432).
 *
 * So the two sides trade less than the record. The host lists NAMES, plus the
 * value of an account directory variable (`CODEX_HOME`), which is a path and is
 * what the user opens the dialog to check. The client sends back one change per
 * variable it touched, and the host applies those to the record it holds.
 *
 * Pure and dependency-light: the host handler and the renderer both import it.
 */

import { BLANK_ENV_VAR_KEY } from './envVarCatalog';
import { validateEnvVarName } from './dotEnv';
import { isAbsolutePath } from './formatters';
import {
	PROVIDER_OVERRIDE_KEYS,
	providerOverridesFor,
	type ProviderAgentOverrides,
	type ProviderOverridesHolder,
} from './maestro-lib/agents/providerOverrides';
import { PROVIDER_PROFILE_CONFIGS } from './providerProfiles';
import { mergeSessionPersistenceChanges } from './sessionPersistenceMerge';

/** One stored variable as a remote client sees it. No `value` means the host holds it back. */
export interface AgentEnvVarEntry {
	key: string;
	/** False for a variable parked with the eye button. */
	enabled: boolean;
	value?: string;
}

/** One variable to change. A field left out stays as the host has it. */
export interface AgentEnvVarChange {
	key: string;
	value?: string;
	enabled?: boolean;
	remove?: true;
}

/** The two records an agent stores its env vars in. */
export interface AgentEnvVarRecords {
	customEnvVars?: Record<string, string>;
	customEnvVarsDisabled?: Record<string, string>;
}

/** Stands in for a value the host did not send. Never a value to store or spawn with. */
export const HOST_HELD_ENV_VALUE = '•'.repeat(8);

const ACCOUNT_DIR_KEYS = new Set(
	Object.values(PROVIDER_PROFILE_CONFIGS).map((config) => config.envVar)
);

/** An account directory variable that really holds a path, so a misfiled secret stays masked. */
function isShareableValue(key: string, value: unknown): value is string {
	return (
		ACCOUNT_DIR_KEYS.has(key) &&
		typeof value === 'string' &&
		(isAbsolutePath(value) || value.startsWith('~/'))
	);
}

/** What a remote client may know about an agent's env vars. */
export function listAgentEnvVars(records: AgentEnvVarRecords): AgentEnvVarEntry[] {
	const entriesOf = (vars: Record<string, string> | undefined, enabled: boolean) =>
		Object.entries(vars ?? {}).map(([key, value]) => ({
			key,
			enabled,
			...(isShareableValue(key, value) && { value }),
		}));
	return [
		...entriesOf(records.customEnvVars, true),
		...entriesOf(records.customEnvVarsDisabled, false),
	];
}

/** The entries as editor records, with the placeholder where the host held a value back. */
export function agentEnvVarDraft(entries: readonly AgentEnvVarEntry[]): {
	enabled: Record<string, string>;
	disabled: Record<string, string>;
} {
	const pick = (enabled: boolean) =>
		Object.fromEntries(
			entries
				.filter((entry) => entry.enabled === enabled)
				.map((entry) => [entry.key, entry.value ?? HOST_HELD_ENV_VALUE])
		);
	return { enabled: pick(true), disabled: pick(false) };
}

/** `vars` without the entries whose value is only the placeholder. */
export function withoutHeldEnvValues(vars: Record<string, string>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(vars).filter(([, value]) => !value.includes(HOST_HELD_ENV_VALUE))
	);
}

/**
 * A remote client's own copy of a record after its edit was saved on the host.
 *
 * Normally it has none. An agent the client created itself keeps its env vars in
 * memory until a reload, and that copy is sent with every spawn and wins over the
 * host's, so it must follow the edit. It is refreshed rather than cleared because
 * the client's next autosave would report a cleared field as a deletion.
 *
 * A copy with nothing left in it is dropped, as the host drops its record: an
 * empty one sent with a spawn replaces the provider's own variables instead of
 * inheriting them. `keepEmpty` is for Grok, where that replacement is intended.
 */
export function refreshOwnEnvVars(
	own: Record<string, string> | undefined,
	draft: Record<string, string>,
	keepEmpty = false
): Record<string, string> | undefined {
	if (!own) return own;
	// Entries, not `own[key]`: a variable may be named `constructor`.
	const ownValues = new Map(Object.entries(own));
	const refreshed = withoutHeldEnvValues(
		Object.fromEntries(
			Object.entries(draft)
				// An unnamed row is not saved, so it must not keep an empty copy alive.
				.filter(([key]) => key !== BLANK_ENV_VAR_KEY)
				.map(([key, value]) => [
					key,
					value === HOST_HELD_ENV_VALUE ? (ownValues.get(key) ?? value) : value,
				])
		)
	);
	return keepEmpty || Object.keys(refreshed).length > 0 ? refreshed : undefined;
}

/**
 * The changes that turn `entries` into the edited draft. Throws when a value
 * still contains the placeholder without being an untouched one (a renamed
 * variable, or text typed around the dots), because only the host knows it.
 */
export function diffAgentEnvVarDraft(
	entries: readonly AgentEnvVarEntry[],
	enabled: Record<string, string>,
	disabled: Record<string, string>
): AgentEnvVarChange[] {
	const before = new Map(entries.map((entry) => [entry.key, entry]));
	const changes: AgentEnvVarChange[] = [];
	const kept = new Set<string>();
	const visit = (vars: Record<string, string>, isEnabled: boolean) => {
		for (const [key, value] of Object.entries(vars)) {
			if (key === BLANK_ENV_VAR_KEY) continue;
			kept.add(key);
			const entry = before.get(key);
			const held = !!entry && entry.value === undefined && value === HOST_HELD_ENV_VALUE;
			if (!held && value.includes(HOST_HELD_ENV_VALUE)) {
				throw new Error(
					`Enter the full value for ${key}. The saved value stays on the host and cannot be copied or edited in part.`
				);
			}
			const valueChanged = !held && value !== entry?.value;
			const enabledChanged = isEnabled !== (entry?.enabled ?? true);
			if (!valueChanged && !enabledChanged) continue;
			changes.push({
				key,
				...(valueChanged && { value }),
				...(enabledChanged && { enabled: isEnabled }),
			});
		}
	};
	visit(enabled, true);
	visit(disabled, false);
	for (const key of before.keys()) {
		if (!kept.has(key)) changes.push({ key, remove: true });
	}
	return changes;
}

/** Reject anything that is not a list of well-formed changes; it arrives over the bridge. */
export function parseAgentEnvVarChanges(input: unknown): AgentEnvVarChange[] {
	if (!Array.isArray(input)) throw new Error('Environment variable changes must be a list');
	return input.map((raw: unknown) => {
		const change = (raw ?? {}) as Record<string, unknown>;
		const { key, value, enabled } = change;
		if (typeof key !== 'string') throw new Error('Environment variable change has no name');
		// A stored name that breaks the rule can still be removed.
		if (change.remove === true) return { key, remove: true as const };
		const problem = validateEnvVarName(key);
		if (problem) throw new Error(problem);
		if (value !== undefined && typeof value !== 'string')
			throw new Error(`The value of ${key} must be text`);
		if (value?.includes(HOST_HELD_ENV_VALUE)) throw new Error(`Enter the full value for ${key}`);
		if (enabled !== undefined && typeof enabled !== 'boolean')
			throw new Error(`The on/off state of ${key} must be true or false`);
		return {
			key,
			...(value !== undefined && { value }),
			...(enabled !== undefined && { enabled }),
		};
	});
}

/** Apply `changes` to the stored records. Variables no change names are left alone. */
export function applyAgentEnvVarChanges(
	records: AgentEnvVarRecords,
	changes: readonly AgentEnvVarChange[]
): { enabled: Record<string, string>; disabled: Record<string, string> } {
	// No prototype while editing: a variable named `constructor` is not already set.
	const enabled: Record<string, string> = Object.assign(Object.create(null), records.customEnvVars);
	const disabled: Record<string, string> = Object.assign(
		Object.create(null),
		records.customEnvVarsDisabled
	);
	for (const change of changes) {
		const { key } = change;
		const wasDisabled = !(key in enabled) && key in disabled;
		const saved: string | undefined = wasDisabled ? disabled[key] : enabled[key];
		if (change.remove) {
			delete enabled[key];
			delete disabled[key];
			continue;
		}
		const value = change.value ?? saved;
		if (value === undefined)
			throw new Error(`${key} is no longer saved on the host. Enter its value again.`);
		const isEnabled = change.enabled ?? !wasDisabled;
		// Assign in place when the record does not change, so the row keeps its position.
		delete (isEnabled ? disabled : enabled)[key];
		(isEnabled ? enabled : disabled)[key] = value;
	}
	return { enabled: { ...enabled }, disabled: { ...disabled } };
}

/** The provider settings of `agent`, one entry per provider: the live one and every parked one. */
function settingsByProvider(
	agent: ProviderOverridesHolder
): Record<string, ProviderAgentOverrides | undefined> {
	return {
		...agent.providerOverrides,
		[agent.toolType]: providerOverridesFor(agent, agent.toolType),
	};
}

/** Settings as a remote client may report them. Their env vars are the host's alone. */
function withoutEnvVars(settings: ProviderAgentOverrides = {}): ProviderAgentOverrides {
	const { customEnvVars: _on, customEnvVarsDisabled: _off, ...rest } = settings;
	return rest;
}

/**
 * Merge the provider settings of a remote client's save that switches the provider.
 *
 * A switch parks the outgoing provider's settings and restores the incoming
 * provider's, so the same field means another provider before and after it. A
 * merge by field name would mix the two: the old provider's account or model
 * stays live under the new one, or a stale client puts back settings the host
 * has changed since. So the settings are merged per provider. The client's value
 * counts only where the client changed it and the host still has the value the
 * client saw. Env vars always stay the host's, because the client cannot see them.
 *
 * `merged` is the record about to be stored, `stored` the one it replaces, `sent`
 * what the client saved and `seen` the baseline it saved against. Returns `merged`
 * unless the client switched the provider.
 */
export function carryEnvVarsAcrossProviderSwitch<T extends { toolType: string }>(
	merged: T,
	stored: T | undefined,
	sent: object,
	seen: object | undefined
): T {
	const after = sent as Partial<ProviderOverridesHolder>;
	const before = (seen ?? {}) as Partial<ProviderOverridesHolder>;
	if (!stored || !after.toolType || !before.toolType || after.toolType === before.toolType)
		return merged;

	// A sparse save leaves out a field with the same value before and after. The
	// switch parked that value under the outgoing provider, so it is read from there.
	const parkedBySwitch = after.providerOverrides?.[before.toolType];
	const unchanged = Object.fromEntries(
		PROVIDER_OVERRIDE_KEYS.filter((key) => !(key in after) && !(key in before)).map((key) => [
			key,
			parkedBySwitch?.[key],
		])
	);
	const seenSettings = settingsByProvider({ ...unchanged, ...before, toolType: before.toolType });
	const sentSettings = settingsByProvider({ ...unchanged, ...after, toolType: after.toolType });
	// Stored records type the provider as a plain string.
	const settings = settingsByProvider(stored as unknown as ProviderOverridesHolder);
	for (const provider of new Set([...Object.keys(seenSettings), ...Object.keys(sentSettings)])) {
		settings[provider] = mergeSessionPersistenceChanges(
			withoutEnvVars(sentSettings[provider]),
			settings[provider] ?? {},
			withoutEnvVars(seenSettings[provider])
		);
	}

	const { [merged.toolType]: live, ...others } = settings;
	const parked = Object.fromEntries(
		Object.entries(others).filter(([, value]) => value && Object.keys(value).length > 0)
	);
	const next: Record<string, unknown> = { ...merged };
	for (const key of PROVIDER_OVERRIDE_KEYS) {
		if (live?.[key] === undefined) delete next[key];
		else next[key] = live[key];
	}
	if (Object.keys(parked).length > 0) next.providerOverrides = parked;
	else delete next.providerOverrides;
	return next as T;
}
