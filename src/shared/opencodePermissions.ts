/**
 * OpenCode permission config that Maestro injects through
 * `OPENCODE_CONFIG_CONTENT`, and the user's own deny rules that must survive it.
 *
 * Maestro drives OpenCode headless (`opencode run`), where a permission
 * prompt ("ask") has nobody to answer it and hangs the turn. So Maestro sends
 * an inline config that allows every tool and every external directory.
 *
 * OpenCode loads the inline config after every config file and resolves a
 * permission by the LAST rule that matches. Sent alone, Maestro's blanket
 * allow therefore overrides every `deny` the user wrote in their own
 * opencode.json, such as `"external_directory": { "~/Desktop/**": "deny" }`
 * (issue #2265). A deny never prompts, so it cannot hang a headless turn:
 * {@link composeOpencodeAutoApproveConfig} appends the user's deny rules after
 * Maestro's allows, so OpenCode still enforces them.
 *
 * Pure and CLI-safe. Reading the config files lives in
 * `src/main/agents/opencode-config.ts`.
 */

/** The permission block Maestro sends when the user has written no deny rule. */
export const OPENCODE_AUTO_APPROVE_PERMISSION: Readonly<Record<string, string>> = Object.freeze({
	'*': 'allow',
	external_directory: 'allow',
	// The question tool waits for stdin, which hangs batch mode.
	question: 'deny',
});

/** The tools block Maestro sends: the question tool is off (it waits for stdin). */
const OPENCODE_DISABLED_TOOLS: Readonly<Record<string, boolean>> = Object.freeze({
	question: false,
});

/**
 * The exact `OPENCODE_CONFIG_CONTENT` value in OpenCode's agent definition.
 * A spawn whose env still holds this value got Maestro's default (the user did
 * not set their own), so it is safe to rewrite with
 * {@link composeOpencodeAutoApproveConfig}.
 */
export const OPENCODE_AUTO_APPROVE_CONFIG_CONTENT = JSON.stringify({
	permission: OPENCODE_AUTO_APPROVE_PERMISSION,
	tools: OPENCODE_DISABLED_TOOLS,
});

/**
 * Rules for OpenCode's `plan` agent, which a read-only turn runs on
 * (`--agent plan`). The blanket allow above loads after plan's built-in rules
 * and replaces them; an agent's own rules match after the global ones, so these
 * win. Sent on read-only turns only: a user can pin `plan` for ordinary turns.
 *
 * `bash` also covers v2's `shell`, `edit` covers write and patch, and `task`
 * covers subagents, which run with their own permissions. `disable: false` keeps
 * the agent available when a project config turns it off.
 */
const OPENCODE_READ_ONLY_AGENTS = Object.freeze({
	plan: {
		disable: false,
		permission: { edit: 'deny', bash: 'deny', task: 'deny' },
	},
});

/** {@link OPENCODE_AUTO_APPROVE_CONFIG_CONTENT} for a read-only turn. */
export const OPENCODE_READ_ONLY_CONFIG_CONTENT = JSON.stringify({
	permission: OPENCODE_AUTO_APPROVE_PERMISSION,
	tools: OPENCODE_DISABLED_TOOLS,
	agent: OPENCODE_READ_ONLY_AGENTS,
});

/**
 * Whether an inline config is Maestro's read-only one, with or without the
 * user's deny rules composed into it.
 */
export function isOpencodeReadOnlyConfig(content: string | undefined): boolean {
	if (!content) return false;
	try {
		const agent = (JSON.parse(content) as { agent?: unknown } | null)?.agent;
		return JSON.stringify(agent) === JSON.stringify(OPENCODE_READ_ONLY_AGENTS);
	} catch {
		// A value the user wrote by hand may not be JSON.
		return false;
	}
}

/** One deny rule from a user's OpenCode config: `tool` denied on `pattern`. */
export interface OpencodeDenyRule {
	/** The permission key: a tool (`bash`, `edit`, `shell`), `external_directory`, or `*`. */
	tool: string;
	/** The resource glob the rule covers; `*` for the whole tool. */
	pattern: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Collect every deny rule from one parsed OpenCode config. Reads both shapes
 * OpenCode accepts:
 *
 * - `permission` (object form): `"deny"` for everything, `{ tool: "deny" }`, or
 *   `{ tool: { pattern: "deny" } }`.
 * - `permissions` (list form): `[{ action, resource, effect: "deny" }]`.
 *
 * Rules other than `deny` are ignored: Maestro turns `ask` into `allow` on
 * purpose, because a prompt would hang the headless turn.
 */
export function collectOpencodeDenyRules(config: unknown): OpencodeDenyRule[] {
	if (!isRecord(config)) return [];
	const rules: OpencodeDenyRule[] = [];

	const permission = config.permission;
	if (permission === 'deny') {
		rules.push({ tool: '*', pattern: '*' });
	} else if (isRecord(permission)) {
		for (const [tool, value] of Object.entries(permission)) {
			if (value === 'deny') {
				rules.push({ tool, pattern: '*' });
			} else if (isRecord(value)) {
				for (const [pattern, action] of Object.entries(value)) {
					if (action === 'deny') rules.push({ tool, pattern });
				}
			}
		}
	}

	const permissions = config.permissions;
	if (Array.isArray(permissions)) {
		for (const entry of permissions) {
			if (!isRecord(entry) || entry.effect !== 'deny') continue;
			if (typeof entry.action !== 'string' || entry.action.length === 0) continue;
			const pattern =
				typeof entry.resource === 'string' && entry.resource.length > 0 ? entry.resource : '*';
			rules.push({ tool: entry.action, pattern });
		}
	}

	return rules;
}

/**
 * Build the `OPENCODE_CONFIG_CONTENT` value: Maestro's auto-approve, then the
 * user's deny rules after it, so the deny rules match last and win. With no
 * deny rules, returns {@link OPENCODE_AUTO_APPROVE_CONFIG_CONTENT} unchanged.
 * `readOnly` builds on {@link OPENCODE_READ_ONLY_CONFIG_CONTENT} instead.
 */
export function composeOpencodeAutoApproveConfig(
	denyRules: readonly OpencodeDenyRule[],
	readOnly = false
): string {
	if (denyRules.length === 0) {
		return readOnly ? OPENCODE_READ_ONLY_CONFIG_CONTENT : OPENCODE_AUTO_APPROVE_CONFIG_CONTENT;
	}

	const permission: Record<string, string | Record<string, string>> = {
		...OPENCODE_AUTO_APPROVE_PERMISSION,
	};
	const addDeny = (tool: string, pattern: string): void => {
		const current = permission[tool];
		// Keep Maestro's own action for the tool as the first pattern, so the
		// deny patterns added after it are the ones that match last.
		const patterns: Record<string, string> =
			typeof current === 'string' ? { '*': current } : { ...(current ?? {}) };
		// Delete first so a re-added pattern moves to the end (matches last).
		delete patterns[pattern];
		patterns[pattern] = 'deny';
		permission[tool] = patterns;
	};
	for (const { tool, pattern } of denyRules) addDeny(tool, pattern);
	// Keys are matched in order, so a deny on every tool ('*') sits ahead of
	// Maestro's per-tool allows (external_directory). Repeat it at the end of
	// each other tool so it is the last match there too.
	for (const { tool, pattern } of denyRules) {
		if (tool !== '*') continue;
		for (const other of Object.keys(permission)) {
			if (other !== '*') addDeny(other, pattern);
		}
	}

	return JSON.stringify({
		permission,
		tools: OPENCODE_DISABLED_TOOLS,
		...(readOnly ? { agent: OPENCODE_READ_ONLY_AGENTS } : {}),
	});
}
