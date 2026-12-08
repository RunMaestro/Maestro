// Harness rules: the rules one maestro-p run answers with. Built-ins, then the
// downloaded rules that apply to the detected Claude Code version. A missing,
// invalid or expired pack leaves the built-ins alone in force.

import { BUILT_IN_HARNESS_RULES } from './builtInRules';
import type { HarnessRulesPackSource } from './handoff';
import { mergeHarnessRules, type HarnessRuleVersions, type MergedHarnessRules } from './rules';
import { verifyHarnessRulesPack } from './verify';

/** The `x.y.z` in `claude --version` output ("2.1.326 (Claude Code)") or in an install path. */
export function parseClaudeVersion(output: string): string | null {
	const match = /(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/.exec(output);
	return match ? match[1] : null;
}

export interface ResolvedHarnessRules extends MergedHarnessRules {
	/** Serial of the pack in force, or null for the built-ins alone. */
	serial: number | null;
	/** Why a pack that was handed over is not in force. */
	problem?: string;
}

export interface ResolveHarnessRulesInput {
	source: HarnessRulesPackSource | null;
	/** Read only when a pack is handed over, so a run with none never asks claude its version. */
	claudeVersion: () => string | null;
	maestroVersion: string | null;
	now: number;
	publicKeys?: Readonly<Record<string, string | null>>;
}

export function resolveHarnessRules(input: ResolveHarnessRulesInput): ResolvedHarnessRules {
	const builtInsOnly = (problem?: string): ResolvedHarnessRules => ({
		rules: [...BUILT_IN_HARNESS_RULES],
		applied: [],
		skipped: [],
		serial: null,
		...(problem ? { problem } : {}),
	});
	if (!input.source) return builtInsOnly();
	const verdict = verifyHarnessRulesPack(input.source.raw, input.source.sig, {
		now: input.now,
		publicKeys: input.publicKeys,
	});
	if (!verdict.ok) return builtInsOnly(verdict.reason);
	const versions: HarnessRuleVersions = {
		claudeVersion: verdict.pack.rules.some((rule) => rule.claude) ? input.claudeVersion() : null,
		maestroVersion: input.maestroVersion,
	};
	const merged = mergeHarnessRules(BUILT_IN_HARNESS_RULES, verdict.pack.rules, versions);
	return {
		...merged,
		skipped: [...verdict.pack.skipped, ...merged.skipped],
		serial: verdict.pack.serial,
	};
}
