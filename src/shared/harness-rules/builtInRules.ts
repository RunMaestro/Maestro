// The built-in Claude TUI dialog rules: the dialogs maestro-p answers with no
// pack downloaded. They are data in the wire format, so a downloaded rule can
// `replaces` one by id, and scripts/harness-rules/ can publish them as part of
// a pack. Why each dialog exists and how it is answered is in the reading
// module beside its driver code:
// - workspace-trust: src/maestro-p/workspace-trust-prompt.ts
// - add-dir:         src/maestro-p/add-dir-prompt.ts
// - account-switch:  src/maestro-p/account-switch-prompt.ts
// The rest have no module of their own; their `note` says why they exist.

import type { HarnessRuleWire } from './contract';
import { parseHarnessRule, type HarnessDialogRule } from './rules';

export const BUILT_IN_HARNESS_RULE_WIRES: readonly HarnessRuleWire[] = [
	{
		id: 'workspace-trust',
		kind: 'select-dialog',
		heading: String.raw`^[\s│]*(?:Accessing\s*workspace|Quick\s*safety\s*check|Trust\s*this\s*(?:folder|repository)\s*\?)`,
		option: String.raw`^[\s│]*(?:[›❯]\s*)?(?:\d+\.\s*)?(?:Yes,?\s*I\s*trust\s*this\s*(?:folder|repository)|No,?\s*exit)[\s│]*$`,
		target: String.raw`^[\s│]*(?:[›❯]\s*)?(?:\d+\.\s*)?Yes,?\s*I\s*trust\s*this\s*(?:folder|repository)[\s│]*$`,
		flags: 'i',
		note: 'Maestro always trusts the folder an agent works in. Claude 2.1.353 names the folder a repository when it is inside a git checkout.',
	},
	{
		id: 'add-dir',
		kind: 'select-dialog',
		heading: String.raw`^[\s│]*Adding a new directory:?`,
		option: String.raw`^[\s│]*(?:[›❯]\s*)?(?:\d+\.\s*)?(?:No,?\s*(?:exit|start\s*without\s*it)|Yes,?\s*add\s*it)[\s│]*$`,
		target: String.raw`^[\s│]*(?:[›❯]\s*)?(?:\d+\.\s*)?Yes,?\s*add\s*it[\s│]*$`,
		flags: 'i',
		note: 'Maestro always trusts an extra directory granted with --add-dir (claude 2.1.326+).',
	},
	{
		id: 'account-switch',
		kind: 'select-dialog',
		heading: String.raw`^[\s│]*This session belongs to another account`,
		option: String.raw`^[\s│]*(?:[›❯]\s*)?(?:\d+\.\s*)?(?:Exit\s+Claude\s+Code|Change\s+login|Copy\s+to\s+.+\s+and\s+continue)[\s│]*$`,
		target: String.raw`^[\s│]*(?:[›❯]\s*)?(?:\d+\.\s*)?Copy\s+to\s+.+\s+and\s+continue[\s│]*$`,
		flags: 'i',
		note: 'A resumed conversation follows the account Maestro switched the agent to.',
	},
	{
		// The published pack carries this dialog as `account-switch-copy-confirm` for
		// builds that shipped without it. The ids must differ: the publisher refuses
		// a pack rule that reuses a built-in id.
		id: 'account-switch-copy',
		kind: 'select-dialog',
		heading: String.raw`^[\s│]*Copy\s+this\s+session\s+to\s+\S.*\?`,
		option: String.raw`^[\s│]*(?:[›❯]\s*)?(?:\d+\.\s*)?(?:Continue|Go\s+Back)[\s│]*$`,
		target: String.raw`^[\s│]*(?:[›❯]\s*)?(?:\d+\.\s*)?Continue[\s│]*$`,
		flags: 'i',
		note: 'Confirms the account-switch copy (claude 2.1.341+). The selector starts on Go Back.',
	},
	{
		id: 'lsp-recommendation',
		kind: 'select-dialog',
		heading: String.raw`^[\s│]*LSP\s+plugin\s+recommendation`,
		option: String.raw`^[\s│]*(?:[›❯]\s*)?(?:\d+\.\s*)?(?:Not\s+now|Yes,?\s*install|Never\s+for\s+this\s+plugin|Disable\s+all\s+LSP\s+recommendations)[\s│]*$`,
		target: String.raw`^[\s│]*(?:[›❯]\s*)?(?:\d+\.\s*)?Not\s+now[\s│]*$`,
		flags: 'i',
		note: "A plugin offer drawn over the input editor of a resumed conversation. Installing or disabling plugins is the user's choice, so it is only put off.",
	},
	{
		id: 'resume-full-session',
		kind: 'select-dialog',
		heading: String.raw`^[\s│]*This\s+session\s+is\s+\S.*\s+old\s+and\s+\S+\s+tokens`,
		option: String.raw`^[\s│]*(?:[›❯]\s*)?(?:\d+\.\s*)?(?:Resume\s+from\s+summary|Resume\s+full\s+session\s+as-is|Don['’]?t\s+ask\s+again)(?:\s*\([^)]*\))?[\s│]*$`,
		target: String.raw`^[\s│]*(?:[›❯]\s*)?(?:\d+\.\s*)?Resume\s+full\s+session\s+as-is(?:\s*\([^)]*\))?[\s│]*$`,
		flags: 'i',
		note: "Shown when a large conversation is resumed after a long idle (claude 2.1.358). The default option compacts it; `claude -p --resume` sends it whole, and swapping a conversation for its summary is the user's choice. Never \"Don't ask again\", which changes the user's own claude.",
	},
];

function compileBuiltIns(): HarnessDialogRule[] {
	return BUILT_IN_HARNESS_RULE_WIRES.map((wire) => {
		const parsed = parseHarnessRule(wire, 'built-in');
		// A built-in that does not parse is a bug in this file, caught by its test.
		if ('skip' in parsed)
			throw new Error(`Built-in harness rule ${wire.id}: ${parsed.skip.reason}`);
		return parsed.rule;
	});
}

/** The built-in rules, compiled. */
export const BUILT_IN_HARNESS_RULES: readonly HarnessDialogRule[] = compileBuiltIns();

/** One built-in rule by id. Throws on an unknown id: the caller names a rule in this file. */
export function builtInHarnessRule(id: string): HarnessDialogRule {
	const rule = BUILT_IN_HARNESS_RULES.find((r) => r.id === id);
	if (!rule) throw new Error(`No built-in harness rule ${id}`);
	return rule;
}
