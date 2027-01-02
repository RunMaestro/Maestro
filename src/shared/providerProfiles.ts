/**
 * Provider profiles.
 *
 * A "provider profile" is the account an agent actually runs as: the provider
 * binary plus, for providers whose credentials live in a config directory, the
 * directory that was selected for it (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`).
 *
 * The distinction matters because `toolType` alone is not the identity anyone
 * cares about once more than one account is in play. Three Claude agents can be
 * three different plans with three different quota buckets, and the only thing
 * that separates them is the config dir. This module is the single answer to
 * "which account is this agent on?", so the Usage Dashboard's provider filter,
 * the per-account agent-count badges on the quota panels, and anything added
 * later cannot disagree about the attribution.
 *
 * Grok profiles group selected state roots only; its model, auth-file and
 * managed credentials need a host-owned observation before billing identity
 * can be attributed. Known independent credential overrides are left unattributed.
 *
 * Pure and dependency-light on purpose: it is imported from the renderer today
 * and is safe to import from main.
 */

import { isBlankEnvValue, isEnvVarSet } from './agentEnvironment';
import { getAgentDisplayName } from './agentMetadata';
import { classifyCredentialKind, type CredentialKind } from './providerAuthIdentity';

/** How a provider names the config directory that selects its account. */
export interface ProviderProfileConfig {
	/** Env var that selects the account home. */
	envVar: string;
	/** Directory under $HOME used when the env var is unset (`.claude`). */
	defaultSubdir: string;
	/**
	 * Subdirectory of the account home holding that account's transcripts.
	 *
	 * Two account homes that resolve to the same real transcript tree are one
	 * account for attribution purposes, so this is what callers dedupe on. See
	 * `getProviderAccountDirs()` in `src/main/agents/provider-account-dirs.ts`.
	 */
	sessionsSubdir: string;
}

/**
 * Providers whose agents can be split across accounts.
 *
 * A provider absent from this map has exactly one profile - itself. That is a
 * statement about what Maestro can currently attribute, not about what the CLI
 * supports: adding an entry here immediately splits that provider's agents in
 * every surface built on this module.
 *
 * Absent on purpose, verified 2026-09-14 against each vendor's shipped binary
 * and current docs:
 *   - `opencode` has no provider-scoped data-dir var. Its credentials and
 *     transcripts follow `XDG_DATA_HOME`, which is an OS-wide setting rather
 *     than an OpenCode account selector, and `OPENCODE_CONFIG*` selects config
 *     (agents, commands, plugins), not the data store.
 *   - `factory-droid` ships no config-dir override at all: its whole env
 *     surface is `FACTORY_API_KEY`, `FACTORY_API_KEY_HELPER_TTL_MS`,
 *     `FACTORY_DISABLE_KEYRING`, `FACTORY_DROID_AUTO_UPDATE_ENABLED`,
 *     `FACTORY_LOG_FILE`, and `FACTORY_PROJECT_DIR`.
 *   - `antigravity` (agy 1.5.16, 2026-11-24) keeps its state in a fixed
 *     `~/.gemini/antigravity-cli` and its credentials in the OS keyring; no
 *     documented var relocates either, so two agents cannot hold two accounts.
 * If any of them ships one, the single-line entry here is the whole change.
 */
export const PROVIDER_PROFILE_CONFIGS: Readonly<Record<string, ProviderProfileConfig>> = {
	'claude-code': {
		envVar: 'CLAUDE_CONFIG_DIR',
		defaultSubdir: '.claude',
		sessionsSubdir: 'projects',
	},
	codex: { envVar: 'CODEX_HOME', defaultSubdir: '.codex', sessionsSubdir: 'sessions' },
	'copilot-cli': {
		envVar: 'COPILOT_HOME',
		defaultSubdir: '.copilot',
		sessionsSubdir: 'session-state',
	},
	// Grok's state/transcript root. GROK_AUTH_PATH and GROK_AUTH can select
	// credentials independently; this directory alone is not a billing identity.
	grok: { envVar: 'GROK_HOME', defaultSubdir: '.grok', sessionsSubdir: 'sessions' },
};

/**
 * Directory names that read as a copy of an account rather than an account.
 *
 * A `~/.claude-backup` left over from a migration holds a full transcript tree,
 * so nothing about its contents distinguishes it - only its name does.
 */
export const ACCOUNT_DIR_EXCLUDE_RE =
	/(^|[-_.])(backup|bak|old|archive|archived|stage|local|server)([-_.]|$)/i;

/**
 * Whether a `$HOME` entry name looks like an account dir for a provider whose
 * default subdir is `prefix` (`.claude` matches `.claude` and `.claude-work`).
 */
export function isAccountDirName(name: string, prefix: string): boolean {
	if (ACCOUNT_DIR_EXCLUDE_RE.test(name)) return false;
	return name === prefix || name.startsWith(`${prefix}-`);
}

export function getProviderProfileConfig(toolType: string): ProviderProfileConfig | undefined {
	return PROVIDER_PROFILE_CONFIGS[toolType];
}

export interface QuotaAccountKeyHelpers {
	/** Short slug used by badges, tabs, and `data-testid`s (`gmail`, `default`). */
	deriveShortName: (key: string | undefined) => string;
	/** Humanized variant of the short name (`default` -> `Default account`). */
	deriveDisplayName: (key: string | undefined) => string;
	/** Strip trailing slashes so two spellings of one path collapse to one key. */
	normalizeKey: (value: string) => string;
}

/**
 * Build the account-key string helpers for a provider whose accounts live in
 * `~/<prefix>` / `~/<prefix>-<name>` directories (`.claude`, `.codex`).
 *
 * Full `path.resolve()` semantics live on the main side; user-configured
 * account dirs are clean absolute paths in practice, so a string-level
 * normalize is enough here. If a renderer-derived key ever drifts from a
 * main-side snapshot key the quota panel simply shows the "Refresh to sample"
 * CTA instead of bars - graceful degradation rather than a crash.
 */
export function makeAccountKeyHelpers(prefix: string): QuotaAccountKeyHelpers {
	const dashPrefix = `${prefix}-`;

	function deriveShortName(key: string | undefined): string {
		if (!key) return 'default';
		const trimmed = key.replace(/\/+$/, '');
		const basename = trimmed.slice(trimmed.lastIndexOf('/') + 1);
		if (!basename || basename === prefix) return 'default';
		if (basename.startsWith(dashPrefix)) return basename.slice(dashPrefix.length);
		if (basename.startsWith(prefix)) return basename.slice(prefix.length) || 'default';
		return basename;
	}

	function deriveDisplayName(key: string | undefined): string {
		const shortName = deriveShortName(key);
		return shortName === 'default' ? 'Default account' : shortName;
	}

	function normalizeKey(value: string): string {
		return value.replace(/\/+$/, '');
	}

	return { deriveShortName, deriveDisplayName, normalizeKey };
}

/** Cached helpers per provider so callers don't rebuild the closures per row. */
const helpersByToolType = new Map<string, QuotaAccountKeyHelpers>();

/** Account-key helpers for a provider, or undefined when it has no accounts. */
export function getAccountKeyHelpers(toolType: string): QuotaAccountKeyHelpers | undefined {
	const config = getProviderProfileConfig(toolType);
	if (!config) return undefined;
	let helpers = helpersByToolType.get(toolType);
	if (!helpers) {
		helpers = makeAccountKeyHelpers(config.defaultSubdir);
		helpersByToolType.set(toolType, helpers);
	}
	return helpers;
}

/**
 * Resolve which account directory an agent runs against. For Grok this is the
 * selected state/transcript root, independent of where credentials come from.
 *
 * `env` must already be the effective environment for the agent, matching the
 * spawner: the session's own vars replace the provider set, with global/host
 * layers underneath. A blank value cancels the lower layers, as at spawn.
 *
 * Returns `null` when the provider has no account concept, or when the env var
 * is unset and `homeDir` has not resolved yet - in that second case there is no
 * key to attribute the agent to, and guessing one would file it under an
 * account that may not be the default.
 */
export function resolveAgentAccountKey(
	toolType: string,
	env: Record<string, string> | undefined,
	homeDir: string | undefined
): string | null {
	const config = getProviderProfileConfig(toolType);
	if (!config) return null;
	const helpers = getAccountKeyHelpers(toolType)!;
	const configured = env?.[config.envVar];
	if (typeof configured === 'string' && !isBlankEnvValue(configured)) {
		return helpers.normalizeKey(configured);
	}
	return homeDir ? helpers.normalizeKey(`${homeDir}/${config.defaultSubdir}`) : null;
}

/**
 * Providers with a plan quota and exactly one login per computer: where the CLI
 * keeps that login's state, under $HOME. Not in `PROVIDER_PROFILE_CONFIGS`,
 * because there is no variable that selects another account.
 */
const SOLE_ACCOUNT_SUBDIRS: Readonly<Record<string, string>> = {
	antigravity: '.gemini/antigravity-cli',
};

/**
 * The account key of a provider that keeps one login per computer, or null for
 * any other provider. Main and renderer both build it here, so the sampled row
 * and the row the agents resolve to are the same string on every platform.
 */
export function soleAccountKey(toolType: string, homeDir: string | undefined): string | null {
	const subdir = SOLE_ACCOUNT_SUBDIRS[toolType];
	return subdir && homeDir ? `${homeDir}/${subdir}` : null;
}

/**
 * The account whose plan quota a local agent draws on, or null when it draws on
 * none: it bills an API key, a gateway, or a cloud provider, or $HOME has not
 * resolved yet. `env` is the agent's effective environment.
 */
export function resolveQuotaAccountKey(
	toolType: string,
	env: Record<string, string>,
	homeDir: string | undefined
): string | null {
	if (SOLE_ACCOUNT_SUBDIRS[toolType]) {
		const credential = classifyCredentialKind(toolType, env);
		// A fallback credential is one the CLI may never use, so it proves nothing.
		const billsElsewhere = credential.kind !== 'oauth' && !credential.fallback;
		return billsElsewhere ? null : soleAccountKey(toolType, homeDir);
	}
	if (resolveAgentBillingCredential(toolType, env)) return null;
	return resolveAgentAccountKey(toolType, env, homeDir);
}

/**
 * The home directory an account key is resolved against for an agent whose
 * turns run on an SSH remote. This machine does not know the remote's real
 * `$HOME`, so both the main-process probe that records a remote account's data
 * and the renderer that looks it up name the default account `~/<subdir>`.
 */
export const REMOTE_ACCOUNT_HOME_DIR = '~';

/** Dropdown value meaning "do not narrow by provider profile". */
export const ALL_PROFILES_VALUE = '__all_profiles__';

/** Separator between the provider id and the account key inside a profile key. */
const PROFILE_KEY_SEPARATOR = '::';

/**
 * Stable identity for a provider profile, safe to use as a dropdown value.
 *
 * Split on the FIRST separator only: provider ids never contain `::`, while an
 * account key is a filesystem path that is not ours to make promises about.
 */
export function providerProfileKey(toolType: string, accountKey: string | null): string {
	return accountKey ? `${toolType}${PROFILE_KEY_SEPARATOR}${accountKey}` : toolType;
}

export function parseProviderProfileKey(key: string): {
	toolType: string;
	accountKey: string | null;
} {
	const at = key.indexOf(PROFILE_KEY_SEPARATOR);
	if (at < 0) return { toolType: key, accountKey: null };
	return {
		toolType: key.slice(0, at),
		accountKey: key.slice(at + PROFILE_KEY_SEPARATOR.length),
	};
}

/**
 * Short label for a profile - the account's own name (`smash`) for providers
 * with accounts, and the provider name otherwise. Used where space is tight and
 * the full label would not fit, e.g. a card badge.
 *
 * The implicit `~/<subdir>` account has no name of its own, so it is named
 * after its provider (`Codex default`) rather than as a bare "Default account":
 * that phrase reads identically for every provider, so a Codex card and a
 * Claude card carried the same badge with nothing to tell them apart.
 */
export function providerProfileShortLabel(toolType: string, accountKey: string | null): string {
	const provider = getAgentDisplayName(toolType);
	const helpers = getAccountKeyHelpers(toolType);
	if (!helpers || !accountKey) return provider;
	if (helpers.deriveShortName(accountKey) === 'default') return `${provider} default`;
	return helpers.deriveDisplayName(accountKey);
}

/**
 * Whether a profile is the provider's implicit `~/<subdir>` account on the
 * machine the agent runs on: no billed credential, no named config dir. A user
 * with one account is always on this profile, so naming it tells them nothing;
 * surfaces that show the account only to tell several apart skip it.
 *
 * The default account of an SSH remote is as implicit as the default account
 * of this machine, so the remote host does not make it worth naming: a local,
 * an SSH, and a hosted agent on their default account all read the same.
 */
export function isImplicitDefaultProfile(
	toolType: string,
	profile: Pick<ResolvedAgentProfile, 'accountKey' | 'credential'>
): boolean {
	if (profile.credential || !profile.accountKey) return false;
	return getAccountKeyHelpers(toolType)?.deriveShortName(profile.accountKey) === 'default';
}

/**
 * The account alone, without the `@ host` suffix a remote profile's
 * `shortLabel` carries: the billed credential's label, or the config-dir
 * account's short name. Surfaces about ONE agent (the Main Window header) name
 * the account this way, so the same account reads the same whether the agent
 * runs here or on a remote; where the agent runs is the mode pill's job.
 */
export function profileAccountShortLabel(
	toolType: string,
	profile: Pick<ResolvedAgentProfile, 'accountKey' | 'credential'>
): string {
	return profile.credential?.label ?? providerProfileShortLabel(toolType, profile.accountKey);
}

/**
 * Full label for a profile: `Claude Code - smash`, or just `OpenCode` for a
 * provider with no account split. Used in the filter dropdown, where the
 * provider name has to carry itself.
 */
export function providerProfileLabel(toolType: string, accountKey: string | null): string {
	const provider = getAgentDisplayName(toolType);
	const helpers = getAccountKeyHelpers(toolType);
	if (!helpers || !accountKey) return provider;
	return `${provider} - ${helpers.deriveDisplayName(accountKey)}`;
}

/**
 * The custom env vars an agent's process actually receives from Maestro.
 *
 * The agent's own vars REPLACE the provider-level set; they do not layer over
 * it. That is what `applyAgentConfigOverrides()` and the CLI's
 * `resolveAgentOverrides()` do, so an agent that sets only `ANTHROPIC_API_KEY`
 * never sees the provider's `CLAUDE_CONFIG_DIR`. Attribution built from a
 * layered merge files that agent under an account its process never uses.
 */
export function effectiveAgentCustomEnvVars(
	sessionEnv: Record<string, string> | undefined,
	providerEnv: Record<string, string> | undefined
): Record<string, string> {
	return sessionEnv ?? providerEnv ?? {};
}

/**
 * The env that names the account of an agent a Federation host runs, or null when its own record
 * names none. The host then picks the account from its own provider-level or global variables, so
 * neither this computer's variables nor the default account may stand in for the answer.
 */
export function hostedAgentAccountEnv(
	toolType: string,
	sessionEnv: Record<string, string> | undefined
): Record<string, string> | null {
	const env = sessionEnv ?? {};
	const config = getProviderProfileConfig(toolType);
	if (!config) return env;
	const named =
		isEnvVarSet(env, config.envVar) || resolveAgentBillingCredential(toolType, env) !== null;
	return named ? env : null;
}

/** A credential an agent bills instead of its config dir's login. */
export interface AgentBillingCredential {
	kind: Exclude<CredentialKind, 'oauth'>;
	/** Distinct per credential and never the secret: an API key contributes its last 4 characters. */
	id: string;
	/** `API key …a1b2`, a gateway host, or a cloud provider name. */
	label: string;
}

/**
 * The API key, gateway, or cloud provider known to replace an account's login,
 * or null when no such attribution is established. Null does not prove OAuth
 * or quota participation. A non-null result is used to exclude the agent from
 * the config directory's plan quota, so a mere login-recovery hint is not enough.
 *
 * Only providers with an account split are considered: for the rest there is
 * no login bucket for a credential to be pulled out of.
 */
export function resolveAgentBillingCredential(
	toolType: string,
	env: Record<string, string>
): AgentBillingCredential | null {
	if (!getProviderProfileConfig(toolType)) return null;
	// Grok's environment classifier gates login recovery, not billing. A fallback
	// key may be inactive, inline bundles are opaque, and gateway/deployment hints
	// do not identify the selected model's billed account. None proves quota
	// exclusion without a host-owned observation of the active credential.
	if (toolType === 'grok') return null;
	const classification = classifyCredentialKind(toolType, env);
	if (classification.kind === 'oauth') return null;
	if (classification.kind === 'api-key') {
		const hint = (env[classification.envVarName ?? ''] ?? '').trim().slice(-4);
		return { kind: 'api-key', id: `api-key:${hint}`, label: `API key …${hint}` };
	}
	const label = classification.label ?? classification.kind;
	return { kind: classification.kind, id: `${classification.kind}:${label}`, label };
}

export interface ResolvedAgentProfile {
	key: string;
	accountKey: string | null;
	credential: AgentBillingCredential | null;
	/** SSH remote whose disk the account dir lives on, or null for a local account. */
	sshRemoteId: string | null;
	label: string;
	shortLabel: string;
}

/** The SSH remote an agent runs on, as far as attribution needs it. */
export interface AgentProfileRemote {
	id: string;
	/** Display name. Absent while the remote list loads, or when the remote was deleted. */
	name?: string;
}

/**
 * The profile an agent belongs to, from the env its process receives (see
 * {@link effectiveAgentCustomEnvVars}). Null when the agent needs a config-dir
 * account and $HOME has not resolved yet, or when its credential configuration
 * cannot establish an account identity.
 *
 * An SSH-remote agent's config dir is a path on THAT host and holds the host's
 * own login, so it is a separate profile per host (`banaco @ pedtome`), never
 * the local account that happens to share the directory name. A credential is
 * the same account wherever it is presented, so credential profiles are not
 * split by host.
 */
export function resolveAgentProfile(
	toolType: string,
	env: Record<string, string>,
	homeDir: string | undefined,
	remote?: AgentProfileRemote | null
): ResolvedAgentProfile | null {
	if (toolType === 'grok') {
		const classification = classifyCredentialKind(toolType, env);
		// Neither a generic inline label nor an inactive fallback key identifies
		// an account. An independent auth file can be login-capable without belonging
		// to GROK_HOME. Withhold these profiles instead of merging unrelated accounts
		// or hosts, and never inspect, hash or display inline credential contents.
		if (classification.kind !== 'oauth' || classification.envVarName === 'GROK_AUTH_PATH') {
			return null;
		}
		// The remaining profile is only a selected state root on its owning host.
		// Model/file/managed auth is still unqualified; this is not billing evidence.
	}
	const credential = resolveAgentBillingCredential(toolType, env);
	if (credential) {
		return {
			key: providerProfileKey(toolType, credential.id),
			accountKey: null,
			credential,
			sshRemoteId: null,
			label: `${getAgentDisplayName(toolType)} - ${credential.label}`,
			shortLabel: credential.label,
		};
	}
	const hasAccounts = Boolean(getProviderProfileConfig(toolType));
	const accountKey = hasAccounts ? resolveAgentAccountKey(toolType, env, homeDir) : null;
	if (hasAccounts && !accountKey) return null;
	const label = providerProfileLabel(toolType, accountKey);
	const shortLabel = providerProfileShortLabel(toolType, accountKey);
	if (!remote || !accountKey) {
		return {
			key: providerProfileKey(toolType, accountKey),
			accountKey,
			credential: null,
			sshRemoteId: null,
			label,
			shortLabel,
		};
	}
	const host = remote.name || 'unknown host';
	return {
		key: providerProfileKey(toolType, `${accountKey}@ssh:${remote.id}`),
		accountKey,
		credential: null,
		sshRemoteId: remote.id,
		label: `${label} @ ${host}`,
		shortLabel: `${shortLabel} @ ${host}`,
	};
}
