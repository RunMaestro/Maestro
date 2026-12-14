// Harness rules: parse one rule from the wire, prove its regexes safe, decide
// whether it applies to this Claude Code and Maestro, and merge the downloaded
// rules over the built-in ones. See docs/agent-guides/HARNESS-RULES.md.

import semver from 'semver';

import {
	HARNESS_RULE_KINDS,
	HARNESS_RULES_ALLOWED_FLAGS,
	HARNESS_RULES_MAX_PATTERN_CHARS,
	type HarnessRuleKind,
} from './contract';

/**
 * The rows that tell one dialog apart from a quote of it (see
 * src/maestro-p/dialog-shape.ts, which reads a screen with it). `heading`,
 * `option` and `target` map 1:1 onto a rule's fields.
 */
export interface DialogShape {
	/** The heading, anchored at the start of a row. */
	heading: RegExp;
	/** Any of the dialog's own options, highlighted or not, alone on its row. */
	option: RegExp;
	/** The option the driver answers with, alone on its row. */
	target: RegExp;
}

/** A rule ready to answer a dialog. */
export interface HarnessDialogRule {
	id: string;
	kind: HarnessRuleKind;
	shape: DialogShape;
	claude?: string;
	minMaestro?: string;
	maxMaestro?: string;
	replaces?: string;
	/** `built-in`, or `pack` for a rule from a downloaded pack. */
	origin: 'built-in' | 'pack';
}

/** A rule left out, and why. */
export interface HarnessRuleSkip {
	id: string;
	reason: string;
}

export type ParsedHarnessRule = { rule: HarnessDialogRule } | { skip: HarnessRuleSkip };

const RULE_ID_REGEX = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Whether a regex source repeats a group that itself repeats, such as `(a+)+`
 * or `(?:\s*x)*`: the shape behind catastrophic backtracking. `?` after a group
 * is not a repeat. Character classes and escapes are read as one atom.
 */
export function hasNestedQuantifier(source: string): boolean {
	// One frame per open group: does its body hold an unbounded quantifier?
	const stack: boolean[] = [];
	let i = 0;
	const isQuantifierAt = (at: number): boolean => {
		const ch = source[at];
		return ch === '+' || ch === '*' || (ch === '{' && /^\{\d+(?:,\d*)?\}/.test(source.slice(at)));
	};
	while (i < source.length) {
		const ch = source[i];
		if (ch === '\\') {
			i += 2;
			continue;
		}
		if (ch === '[') {
			i += 1;
			if (source[i] === '^') i += 1;
			if (source[i] === ']') i += 1;
			while (i < source.length && source[i] !== ']') i += source[i] === '\\' ? 2 : 1;
			i += 1;
			continue;
		}
		if (ch === '(') {
			stack.push(false);
			i += 1;
			continue;
		}
		if (ch === ')') {
			const innerRepeats = stack.pop() ?? false;
			i += 1;
			if (isQuantifierAt(i)) {
				if (innerRepeats) return true;
				if (stack.length > 0) stack[stack.length - 1] = true;
			} else if (innerRepeats && stack.length > 0) {
				stack[stack.length - 1] = true;
			}
			continue;
		}
		if (isQuantifierAt(i) && stack.length > 0) stack[stack.length - 1] = true;
		i += 1;
	}
	return false;
}

/** Why a rule's regex source is refused, or null when it is safe to compile. */
export function patternProblem(source: unknown): string | null {
	if (typeof source !== 'string' || source.length === 0) return 'missing';
	if (source.length > HARNESS_RULES_MAX_PATTERN_CHARS) {
		return `longer than ${HARNESS_RULES_MAX_PATTERN_CHARS} characters`;
	}
	if (hasNestedQuantifier(source)) return 'nested quantifier';
	return null;
}

function flagsProblem(flags: unknown): string | null {
	if (flags === undefined) return null;
	if (typeof flags !== 'string') return 'flags is not a string';
	for (const flag of flags) {
		if (!HARNESS_RULES_ALLOWED_FLAGS.includes(flag)) return `flag "${flag}" is not allowed`;
	}
	return new Set(flags).size === flags.length ? null : 'repeated flag';
}

function optionalString(value: unknown): string | undefined {
	return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * One rule off the wire. Anything wrong with it skips this rule alone: an
 * unknown kind (a newer pack for a newer Maestro), a bad or unsafe regex, a bad
 * version range. Unknown fields are ignored.
 */
export function parseHarnessRule(
	raw: unknown,
	origin: HarnessDialogRule['origin']
): ParsedHarnessRule {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return { skip: { id: '?', reason: 'not an object' } };
	}
	const wire = raw as Record<string, unknown>;
	const id = typeof wire.id === 'string' ? wire.id : '?';
	const skip = (reason: string): ParsedHarnessRule => ({ skip: { id, reason } });
	if (!RULE_ID_REGEX.test(id)) return skip('bad id');
	const kind = wire.kind;
	if (typeof kind !== 'string' || !(HARNESS_RULE_KINDS as readonly string[]).includes(kind)) {
		return skip(`unknown kind ${JSON.stringify(kind)}`);
	}
	const flagIssue = flagsProblem(wire.flags);
	if (flagIssue) return skip(flagIssue);
	const flags = typeof wire.flags === 'string' ? wire.flags : '';

	const targetSource = wire.target ?? (kind === 'dismiss-dialog' ? wire.option : undefined);
	const sources = { heading: wire.heading, option: wire.option, target: targetSource };
	const compiled: Partial<DialogShape> = {};
	for (const [field, source] of Object.entries(sources) as Array<[keyof DialogShape, unknown]>) {
		const problem = patternProblem(source);
		if (problem) return skip(`${field}: ${problem}`);
		try {
			compiled[field] = new RegExp(source as string, flags);
		} catch {
			return skip(`${field}: does not compile`);
		}
	}

	const claude = optionalString(wire.claude);
	if (claude !== undefined && semver.validRange(claude) === null) return skip('bad claude range');
	const minMaestro = optionalString(wire.minMaestro);
	if (minMaestro !== undefined && semver.valid(semver.coerce(minMaestro)) === null) {
		return skip('bad minMaestro');
	}
	const maxMaestro = optionalString(wire.maxMaestro);
	if (maxMaestro !== undefined && semver.valid(semver.coerce(maxMaestro)) === null) {
		return skip('bad maxMaestro');
	}
	const replaces = optionalString(wire.replaces);
	if (replaces !== undefined && !RULE_ID_REGEX.test(replaces)) return skip('bad replaces');

	return {
		rule: {
			id,
			kind: kind as HarnessRuleKind,
			shape: compiled as DialogShape,
			...(claude ? { claude } : {}),
			...(minMaestro ? { minMaestro } : {}),
			...(maxMaestro ? { maxMaestro } : {}),
			...(replaces ? { replaces } : {}),
			origin,
		},
	};
}

/** The versions a rule is matched against. Null when unknown. */
export interface HarnessRuleVersions {
	claudeVersion: string | null;
	maestroVersion: string | null;
}

// Maestro bounds compare release numbers only: a `1.1.4-RC` build is a 1.1.4
// build for this purpose, since rc carries what 1.1.4 will ship.
function releaseOf(version: string | null): string | null {
	if (!version) return null;
	return semver.coerce(version)?.version ?? null;
}

/**
 * Whether a rule applies here. A range or bound the running version cannot be
 * compared against (the version is unknown) does not apply.
 */
export function ruleAppliesTo(rule: HarnessDialogRule, versions: HarnessRuleVersions): boolean {
	if (rule.claude) {
		const claude = versions.claudeVersion ? semver.clean(versions.claudeVersion) : null;
		if (!claude || !semver.satisfies(claude, rule.claude, { includePrerelease: true }))
			return false;
	}
	if (rule.minMaestro || rule.maxMaestro) {
		const maestro = releaseOf(versions.maestroVersion);
		if (!maestro) return false;
		const min = releaseOf(rule.minMaestro ?? null);
		const max = releaseOf(rule.maxMaestro ?? null);
		if (min && semver.lt(maestro, min)) return false;
		if (max && semver.gt(maestro, max)) return false;
	}
	return true;
}

export interface MergedHarnessRules {
	/** The rules in force, built-ins first, in their order. */
	rules: HarnessDialogRule[];
	/** Ids of the downloaded rules in force. */
	applied: string[];
	/** Downloaded rules left out, and why. */
	skipped: HarnessRuleSkip[];
}

/**
 * The rules in force: the built-ins, then each downloaded rule that applies to
 * these versions. A rule with `replaces` takes that built-in's place; without
 * it, it is added. The first applicable rule wins any clash.
 */
export function mergeHarnessRules(
	builtIns: readonly HarnessDialogRule[],
	downloaded: readonly HarnessDialogRule[],
	versions: HarnessRuleVersions
): MergedHarnessRules {
	const rules = [...builtIns];
	const replaced = new Set<string>();
	const applied: string[] = [];
	const skipped: HarnessRuleSkip[] = [];
	for (const rule of downloaded) {
		if (!ruleAppliesTo(rule, versions)) {
			skipped.push({ id: rule.id, reason: 'not for this Claude Code or Maestro version' });
			continue;
		}
		if (rule.replaces) {
			if (replaced.has(rule.replaces)) {
				skipped.push({ id: rule.id, reason: `${rule.replaces} already replaced` });
				continue;
			}
			const at = rules.findIndex((r) => r.origin === 'built-in' && r.id === rule.replaces);
			if (at < 0) {
				skipped.push({ id: rule.id, reason: `replaces unknown built-in ${rule.replaces}` });
				continue;
			}
			// The rule takes the replaced built-in's slot; any other id it carries
			// must still be free.
			if (rule.id !== rule.replaces && rules.some((r) => r.id === rule.id)) {
				skipped.push({ id: rule.id, reason: 'duplicate id' });
				continue;
			}
			replaced.add(rule.replaces);
			rules[at] = rule;
		} else if (rules.some((r) => r.id === rule.id)) {
			skipped.push({ id: rule.id, reason: 'duplicate id' });
			continue;
		} else {
			rules.push(rule);
		}
		applied.push(rule.id);
	}
	return { rules, applied, skipped };
}

/**
 * A loose form of a rule's heading for the cheap check on the ANSI-stripped
 * output, where claude's cursor moves vanish and words run together
 * ("Quicksafetycheck"). Only decides whether to replay the screen and read the
 * real shape, so loosening it costs a replay, never a wrong answer.
 */
export function looseHeadingRegex(heading: RegExp): RegExp {
	const source = heading.source
		.replace(/^\^/, '')
		.replace(/\\s\+/g, '\\s*')
		.replace(/(?<!\\) /g, '\\s*');
	try {
		return new RegExp(source, heading.flags.replace('m', ''));
	} catch {
		return new RegExp(heading.source.replace(/^\^/, ''), heading.flags);
	}
}
