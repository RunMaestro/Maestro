// Harness Rules: signed Claude TUI dialog rules downloaded from runmaestro.ai,
// so a Claude Code release that adds or rewords a startup dialog is fixed
// without a Maestro release. docs/agent-guides/HARNESS-RULES.md is the wire
// contract (shared with the RunMaestro.ai site, which serves the packs); keep
// this file and that one in step.
//
// Shared by the main process (fetch, verify, store), maestro-p (read the
// stored pack, answer dialogs), the CLI spawner (env handoff), and the
// publisher scripts in scripts/harness-rules/.

/** The harness a pack drives. One pack per harness. */
export const HARNESS_RULES_HARNESS = 'claude-code';

/** Schema major. It lives in the URL path, so old builds keep reading their own major. */
export const HARNESS_RULES_SCHEMA = 1;

export const HARNESS_RULES_URL = `https://runmaestro.ai/harness-rules/${HARNESS_RULES_HARNESS}/v${HARNESS_RULES_SCHEMA}/rules.json`;
export const HARNESS_RULES_SIG_URL = `${HARNESS_RULES_URL}.sig`;

/** Folder under the data directory that holds the verified pack. */
export const HARNESS_RULES_DIR_NAME = 'harness-rules';
/** The verified pack, byte for byte as it was signed. */
export const HARNESS_RULES_PACK_FILE = `${HARNESS_RULES_HARNESS}.json`;
/** The pack's detached signature (base64), beside it. */
export const HARNESS_RULES_SIG_FILE = `${HARNESS_RULES_PACK_FILE}.sig`;

/** Local spawns: the path of the verified pack (its `.sig` sits beside it). */
export const HARNESS_RULES_FILE_ENV = 'MAESTRO_HARNESS_RULES_FILE';
/**
 * SSH spawns: the pack itself, as base64 of `{"pack": "<rules.json text>", "sig": "<base64>"}`,
 * because the remote maestro-p cannot read this machine's data directory.
 */
export const HARNESS_RULES_PACK_ENV = 'MAESTRO_HARNESS_RULES_PACK';

/**
 * Ed25519 public keys, by `keyId`, as the base64url `x` of an OKP JWK. Two
 * slots so a key can rotate: ship the next key in `k2`, publish with it, then
 * retire `k1`. A null slot is empty. The private keys live only in the
 * publisher's macOS login Keychain (service `maestro-harness-rules`).
 */
export const HARNESS_RULES_PUBLIC_KEYS: Readonly<Record<string, string | null>> = {
	k1: 'gY2eyOzfnUTegQkhvRSLKwJ0xwhGDZKCWmyLn-oK67U',
	k2: null,
};

/** Longest regex source a rule may carry. */
export const HARNESS_RULES_MAX_PATTERN_CHARS = 512;
/** Most rules one pack may carry; the rest are skipped. */
export const HARNESS_RULES_MAX_RULES = 64;
/** Largest pack accepted, in bytes. A real pack is a few KB. */
export const HARNESS_RULES_MAX_PACK_BYTES = 256 * 1024;
/** Regex flags a rule may set. `g` and `y` make `test()` stateful, so they are refused. */
export const HARNESS_RULES_ALLOWED_FLAGS = 'imsu';

/** Rule kinds this build answers. A rule of any other kind is skipped on its own. */
export const HARNESS_RULE_KINDS = ['select-dialog', 'dismiss-dialog'] as const;
export type HarnessRuleKind = (typeof HARNESS_RULE_KINDS)[number];

/** One rule as it travels in rules.json. Unknown fields are ignored. */
export interface HarnessRuleWire {
	id: string;
	kind: string;
	/** semver range of Claude Code versions the rule applies to. Absent: every version. */
	claude?: string;
	minMaestro?: string;
	maxMaestro?: string;
	/** Id of a built-in rule this one overrides for matching versions. */
	replaces?: string;
	heading: string;
	option: string;
	/** Required for `select-dialog`; a `dismiss-dialog` without it reads any option as shown. */
	target?: string;
	flags?: string;
	note?: string;
}

/** rules.json, schema 1. */
export interface HarnessRulesPackWire {
	schema: number;
	harness: string;
	serial: number;
	issuedAt: string;
	expiresAt: string;
	keyId: string;
	rules: unknown[];
}
