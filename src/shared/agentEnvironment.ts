/**
 * Effective environment for an agent process.
 *
 * An agent's environment is assembled from three layers that are each edited in
 * a different place, so "which profile am I actually running as?" is a question
 * no single settings pane can answer. This module does the same merge the
 * spawner does and reports WHERE each surviving value came from, which is the
 * part that makes the answer useful: seeing `ANTHROPIC_BASE_URL` is only half
 * the story if you cannot tell whether it came from this one agent or from
 * every agent on the machine.
 *
 * Precedence (later wins), mirroring the agent spawner:
 *   1. global   - Settings -> Environment, applies to every process Maestro spawns
 *   2. session  - this agent's own vars, from Edit Agent, OR, when the agent has
 *      no vars record at all, agent: the provider-level set for its provider.
 *      Never both - the session record replaces the provider set.
 *   3. gateway  - the base-URL variable the agent's Local Models gateway sets,
 *      ONLY when layer 2 does not set that variable itself: an explicit user
 *      variable wins over the gateway (`resolveAgentGateway`).
 */

/** Which layer a value was set in. */
export type EnvVarSource = 'global' | 'agent' | 'session' | 'gateway';

export interface ResolvedEnvVar {
	key: string;
	value: string;
	/** The layer whose value won. */
	source: EnvVarSource;
	/** Layers that set this key but were overridden, lowest first. */
	shadowedBy: EnvVarSource[];
}

export interface AgentEnvironmentLayers {
	/** Settings -> Environment. */
	global?: Record<string, string>;
	/** Settings -> Agents, for this provider. */
	agent?: Record<string, string>;
	/** This agent's own overrides. */
	session?: Record<string, string>;
	/**
	 * What the agent's Local Models gateway would set (`gatewayEnvVarsFor`). A
	 * key the agent's own layer already sets is left to that layer.
	 */
	gateway?: Record<string, string>;
}

/**
 * Keys whose values are credentials rather than configuration.
 *
 * Matched loosely and on purpose: a false positive costs one click to reveal,
 * while a false negative puts a live key on screen during a screen share. The
 * modal that shows this is opened by a credential failure, which is exactly
 * when someone is most likely to be sharing their screen for help.
 */
const SECRET_KEY_RE = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|SESSION)/i;

/**
 * Keys that match {@link SECRET_KEY_RE} but are not secrets. `*_AUTH_TOKEN` is
 * still a secret; these name a mode or a path, and masking them would hide the
 * very thing the user opened this view to check.
 */
const SECRET_KEY_EXCEPTIONS =
	/^(.*_AUTH_TYPE|.*_KEY_PATH|.*_KEYCHAIN|.*_TOKEN_PATH|.*_AUTH_MODE)$/i;

/**
 * Inline credential bundles and gateway URLs must never expose even a suffix.
 * Gateway credentials can live in userinfo, arbitrary paths or queries, so
 * treat the whole value as opaque without parsing it or guessing which part is safe.
 */
const OPAQUE_SECRET_KEY_RE =
	/^GROK_(AUTH|MODELS_BASE_URL|CLI_CHAT_PROXY_BASE_URL|XAI_API_BASE_URL)$/i;

/** Whether a variable's value should be masked until explicitly revealed. */
export function isSecretEnvKey(key: string): boolean {
	if (SECRET_KEY_EXCEPTIONS.test(key)) return false;
	return OPAQUE_SECRET_KEY_RE.test(key) || SECRET_KEY_RE.test(key);
}

/**
 * An agent's env as a desktop host reports it to a Federation conductor: the values of its
 * non-secret vars, and only the names of the secret ones. The name list is present even when empty:
 * a record that has it reported its env, and one from a desktop host without it says nothing.
 */
export interface ConductorEnvReport {
	customEnvVars?: Record<string, string>;
	customEnvVarsWithheld: string[];
}

/** The {@link ConductorEnvReport} of a stored env record. A value that is not text is withheld. */
export function conductorEnvReport(vars: unknown): ConductorEnvReport {
	if (!vars || typeof vars !== 'object' || Array.isArray(vars)) {
		return { customEnvVarsWithheld: [] };
	}
	const shown: [string, string][] = [];
	const withheld: string[] = [];
	for (const [key, value] of Object.entries(vars)) {
		if (typeof value === 'string' && !isSecretEnvKey(key)) shown.push([key, value]);
		else withheld.push(key);
	}
	return { customEnvVars: Object.fromEntries(shown), customEnvVarsWithheld: withheld };
}

/** Whether an untyped value is the `keep` list of {@link withKeptEnvVars}. */
export function isEnvKeepList(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((name) => typeof name === 'string');
}

/**
 * The env record to store when a writer that could not see all of `current` replaces it with
 * `next`: every var it named in `keep` stays, and so does every secret one `next` does not set (one
 * added after the writer last read the record is not in `keep`). Returns null when nothing is left
 * and `next` was null, which clears the field.
 */
export function withKeptEnvVars(
	next: Readonly<Record<string, string>> | null | undefined,
	current: Readonly<Record<string, string>> | null | undefined,
	keep: readonly string[]
): Record<string, string> | null {
	const written = new Map(Object.entries(next ?? {}));
	const kept = Object.entries(current ?? {}).filter(
		([key]) => !written.has(key) && (keep.includes(key) || isSecretEnvKey(key))
	);
	if (!next && kept.length === 0) return null;
	return Object.fromEntries([...kept, ...written]);
}

/**
 * Mask a secret value. Pass its key to keep credential bundles and gateway
 * URLs wholly opaque; other secrets keep the last few characters.
 *
 * The tail is what distinguishes one key from another when you are checking
 * which credential is loaded, and it is not enough to use. Short values are
 * masked whole, since a 6-character secret would be mostly disclosed.
 */
export function maskEnvValue(value: string, key?: string): string {
	if (key && OPAQUE_SECRET_KEY_RE.test(key)) return '•'.repeat(8);
	if (value.length <= 8) return '•'.repeat(Math.max(value.length, 1));
	return `${'•'.repeat(8)}${value.slice(-4)}`;
}

/**
 * A copy of an env record with EVERY value replaced and every name kept, for
 * text that leaves the screen: a support package that ends up on a public
 * issue, a log line that lands in the System Log and on disk.
 *
 * `[redacted, 12 chars]` says "this is set, and about this long", which is all
 * a reader of a package or a log needs. It is deliberately NOT
 * {@link maskEnvValue}: that keeps the last four characters of any value over
 * eight (a nine-character password would ship nearly half of itself), and
 * {@link isSecretEnvKey} only knows secrets by NAME, so it misses `MY_API` or
 * `INTERNAL_URL`. Every entry gets the same mask, so a name no keyword list
 * knows cannot carry its value out. The names stay: seeing that `NPM_TOKEN` is
 * set is the point.
 *
 * A value that is not a string (a hand-edited store) is masked without a length.
 */
export function maskEnvVarValues(vars: Record<string, unknown>): Record<string, string> {
	const masked: Record<string, string> = {};
	for (const [key, value] of Object.entries(vars)) {
		masked[key] = typeof value === 'string' ? `[redacted, ${value.length} chars]` : '[redacted]';
	}
	return masked;
}

/**
 * Keys whose value is an env var record: `shellEnvVars`, `shellEnvVarsDisabled`,
 * `customEnvVars`, `customEnvVarsDisabled`, an SSH remote's `remoteEnv` /
 * `remoteEnvDisabled`, a plugin's `env`. Variable names are user-chosen
 * (`NPM_TOKEN`, `HF_TOKEN`, `MY_API`), so no keyword list can tell a secret from
 * `EDITOR`: a record under one of these keys is masked whole.
 */
const ENV_RECORD_KEY = /env(vars|ironment)?(disabled)?$/i;

/**
 * Whether `value` is an env var record by where it sits: a plain object under a
 * key named like one (see {@link ENV_RECORD_KEY}). A string, array, or null under
 * such a name is not a record, so `env: 'production'` is an ordinary string.
 */
export function isEnvRecord(key: string, value: unknown): value is Record<string, unknown> {
	return (
		ENV_RECORD_KEY.test(key) && typeof value === 'object' && value !== null && !Array.isArray(value)
	);
}

/**
 * A copy of `value` in which every env record, at any depth, goes through
 * {@link maskEnvVarValues}. Everything else is copied as it is. For data that is
 * logged whole (an agent config, an IPC payload) where the env records inside it
 * are not known in advance.
 *
 * `key` is the name `value` is stored under, for a caller that holds the value
 * and the name apart (`setConfigValue(agentId, 'customEnvVars', value)`).
 *
 * Always a copy, never the original: the caller keeps the real values to store
 * or spawn with, and a logger that keeps its argument by reference would
 * otherwise hold them. Plain JSON-shaped data only (no cycles); an object that
 * is not a plain object or an array (a `Map`, a class instance) is returned as is.
 */
export function maskEnvRecords(value: unknown, key = ''): unknown {
	if (isEnvRecord(key, value)) return maskEnvVarValues(value);
	if (Array.isArray(value)) return value.map((item) => maskEnvRecords(item, key));
	if (value !== null && typeof value === 'object') {
		const proto = Object.getPrototypeOf(value);
		if (proto === Object.prototype || proto === null) {
			return Object.fromEntries(
				Object.entries(value).map(([name, child]) => [name, maskEnvRecords(child, name)])
			);
		}
	}
	return value;
}

/**
 * Merge the layers and report where each surviving value came from.
 *
 * The session layer REPLACES the agent layer rather than merging over it: once
 * an agent has a vars record of its own, even an empty one, the provider-level
 * set never reaches the process (`applyAgentConfigOverrides()` in
 * main/utils/agent-args.ts). Global still layers underneath either one.
 *
 * Empty-string values are kept: `FOO=` is a real, meaningful setting (it
 * overrides a lower layer with an empty value), not an absent one.
 *
 * @returns One entry per key, sorted by key for a stable read.
 */
export function resolveAgentEnvironment(layers: AgentEnvironmentLayers): ResolvedEnvVar[] {
	const userLayer = layers.session !== undefined ? layers.session : layers.agent;
	const ordered: Array<[EnvVarSource, Record<string, string> | undefined]> = [
		['global', layers.global],
		layers.session !== undefined ? ['session', layers.session] : ['agent', layers.agent],
		// The gateway yields to a variable the agent sets itself, so only the
		// keys that layer leaves unset are applied here.
		[
			'gateway',
			layers.gateway
				? Object.fromEntries(
						Object.entries(layers.gateway).filter(([key]) => !isEnvVarSet(userLayer, key))
					)
				: undefined,
		],
	];

	const resolved = new Map<string, ResolvedEnvVar>();

	for (const [source, vars] of ordered) {
		if (!vars) continue;
		for (const [key, value] of Object.entries(vars)) {
			const previous = resolved.get(key);
			resolved.set(key, {
				key,
				value,
				source,
				// The layer being overridden is recorded now, while we still know
				// it existed - the merged result alone cannot show it.
				shadowedBy: previous ? [...previous.shadowedBy, previous.source] : [],
			});
		}
	}

	return [...resolved.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/** What this computer can say about the environment of an agent whose turns a Federation host runs. */
export interface HostedAgentEnvironment {
	/** The agent's own variables: the one layer the host and this computer share. */
	vars: ResolvedEnvVar[];
	/** The layers the host fills from its own settings, which are not known here. */
	hostLayers: EnvVarSource[];
}

/**
 * The environment of a hosted agent (`hostedPointer()`), as far as it is known here. The host
 * merges its OWN global and provider-level layers, and a Local Models gateway belongs to the
 * machine it was set on, so this computer's layers name an account the turn never runs as. A
 * provider-level set reaches no agent that has a record of its own, on the host as here.
 */
export function resolveHostedAgentEnvironment(
	session: Record<string, string> | undefined
): HostedAgentEnvironment {
	return {
		vars: resolveAgentEnvironment({ session }),
		hostLayers: session === undefined ? ['global', 'agent'] : ['global'],
	};
}

/** The line shown beside a {@link HostedAgentEnvironment}: whose layers are missing from it. */
export function hostEnvironmentNote(host: string, hostLayers: readonly EnvVarSource[]): string {
	const layers = hostLayers.map(envSourceLabel).join(' and ');
	return `Runs on ${host}, which adds its own ${layers} variables. They are not known here.`;
}

/** Human label for a layer, for UI that explains where a value was set. */
export function envSourceLabel(source: EnvVarSource): string {
	switch (source) {
		case 'global':
			return 'Global';
		case 'agent':
			return 'Provider';
		case 'session':
			return 'This agent';
		case 'gateway':
			return 'Local Models gateway';
	}
}

/**
 * Whether a configured env value means "do not set this variable".
 *
 * A blank field in the env editor is an absence, not a value. Exporting it as
 * `FOO=` hands the child a variable that is set-but-empty, which is the worst of
 * both worlds: code that checks `if (process.env.FOO)` skips it, but code that
 * checks `if ('FOO' in process.env)` or reads it as a path uses `''`. That is
 * how an agent with a blank `CLAUDE_CONFIG_DIR` ended up calling `mkdir('')` and
 * dying before it made a single API call.
 */
export function isBlankEnvValue(value: string): boolean {
	return value.trim() === '';
}

/**
 * Whether a layer sets a variable to a real value. A blank value is an absence
 * ({@link isBlankEnvValue}), so it does not count as the user setting it.
 */
export function isEnvVarSet(vars: Record<string, string> | undefined, key: string): boolean {
	const value = vars?.[key];
	return typeof value === 'string' && !isBlankEnvValue(value);
}

/**
 * Whether an env-var NAME is blank, meaning the row is unfinished rather than
 * configured.
 *
 * A freshly added row starts with no name at all, so that the editor can offer
 * the provider's variables instead of inventing a placeholder the user has to
 * delete. That row lives in the same record as the real ones until it is
 * filled in, so every spawn path has to skip it: `env[''] = 'x'` is a variable
 * no child can ever read, and on Windows `SetEnvironmentVariable` with an empty
 * name fails outright.
 *
 * Deliberately NOT symmetric with {@link isBlankEnvValue}. A blank value is a
 * user decision ("do not set this"), so it cancels a lower layer. A blank name
 * is not a decision at all, so it is simply dropped.
 */
export function isBlankEnvKey(key: string): boolean {
	return key.trim() === '';
}

/**
 * Whether a string is a portable environment variable NAME: a letter or
 * underscore, then letters, digits, or underscores. POSIX shells refuse anything
 * else in `export`, so a name outside this shape is a typo that no process will
 * ever be able to read back.
 */
export function isValidEnvVarName(name: string): boolean {
	return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

/**
 * Drop entries a spawn must not export: blank values, and unnamed rows.
 *
 * Note this is the SPAWN-time rule, and it deliberately differs from
 * {@link resolveAgentEnvironment}, which keeps blanks because it reports what the
 * user CONFIGURED. Callers that merge layers should merge first and strip second,
 * so a blank at a higher layer still cancels a value set lower down - "blank
 * means unset" only holds if the unset actually wins.
 */
export function stripBlankEnvVars(
	vars: Record<string, string> | undefined
): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(vars || {})) {
		if (isBlankEnvKey(key) || isBlankEnvValue(value)) continue;
		result[key] = value;
	}
	return result;
}

/**
 * A variable whose value is built from the one the launch would otherwise
 * carry, when replacing that value would lose something the launch needs.
 * OpenCode's `OPENCODE_CONFIG_CONTENT` is one JSON document: it holds Maestro's
 * permission block, or the user's own config, and a model source adds its
 * provider to that document instead of taking its place.
 */
export type EnvVarMerge = (current: string | undefined) => string;

/**
 * Apply {@link EnvVarMerge}s to an environment record, in place. `current` is
 * the record's own value, or `fallback`'s when the record does not set the
 * variable (a layer that sits beneath the record, which the merge must still
 * build on). A blank value counts as none.
 */
export function applyEnvVarMerges(
	env: Record<string, string | undefined>,
	merges: Record<string, EnvVarMerge> | undefined,
	fallback?: Record<string, string | undefined>
): void {
	for (const [name, merge] of Object.entries(merges ?? {})) {
		const current = [env[name], fallback?.[name]].find(
			(value) => value !== undefined && !isBlankEnvValue(value)
		);
		env[name] = merge(current);
	}
}
