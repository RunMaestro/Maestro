/**
 * What a turn really did, read from its tool calls instead of from its words. PURE.
 * "All tests pass" is a claim. A test command that ended well after the last edit
 * is evidence.
 */

import type { PianolaMessage } from '../types';
import { isRecord } from '../../typeGuards';

export interface TurnEvidence {
	/** Files the turn's own edit calls named. */
	files: string[];
	/** Checks in the order they ran. */
	checks: { command: string; passed: boolean }[];
	/** The last check ran after the last edit, and it passed. */
	proven: boolean;
	/** Any tool call at all: the turn did something besides talking. */
	acted: boolean;
	/** Every call in order, for a reader that has to know what a step does. */
	calls: ToolCall[];
}

export interface ToolCall {
	name: string;
	input: string;
	output: string;
	failed: boolean;
}

const EDITS = /edit|write|patch|create_?file|str_?replace|notebook/i;
const CHECK =
	/\b(?:tests?|spec|vitest|jest|mocha|pytest|playwright|cypress|tsc|typecheck|type-check|eslint|lint|ruff|mypy|clippy|build|compile|verify|check|cargo\s+(?:test|check|build)|go\s+(?:test|build|vet)|gradle|mvn|rspec|phpunit|ctest|make)\b/i;
/** Reads a file or looks around. "cat test.ts" is not a check. */
const LOOKS =
	/^\s*(?:cat|ls|grep|rg|find|head|tail|sed|awk|echo|git\s+(?:log|show|diff|status|add|commit)|cd\s+\S+\s*$)\b/i;
const FAILED =
	/\b(?!0\b)\d+\s+(?:failed|failing|failures?|errors?)\b|\bFAIL(?:ED)?\b|\berror TS\d|\bnpm ERR!|exit(?:ed)?(?: with)?(?: code)?[: ]+[1-9]/;
const PASSING_TEST_LINE = /^\s*(?:[✓✔√]|PASS\b|ok\s+\d+\b)/;

function hasFailureOutput(output: string): boolean {
	for (const line of output.split(/\r?\n/)) {
		if (PASSING_TEST_LINE.test(line)) continue;
		if (FAILED.test(line)) return true;
	}
	return false;
}

function toolState(row: PianolaMessage): Record<string, unknown> | null {
	if (!row.structured) return null;
	try {
		const parsed: unknown = JSON.parse(row.structured);
		const metadata = isRecord(parsed) ? parsed.metadata : undefined;
		const state = isRecord(metadata) ? metadata.toolState : undefined;
		return isRecord(state) ? state : null;
	} catch {
		return null;
	}
}

/** Files a patch names in its own text, where the tool has no path of its own. */
const PATCHED =
	/^(?:\[([^\]#\n]+)#\w+\]|\*\*\* (?:Update|Add|Delete) File: (.+)|\+\+\+ (?:b\/)?(\S+))\s*$/gm;

const text = (value: unknown): string =>
	typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value);

export function turnEvidence(turn: readonly PianolaMessage[]): TurnEvidence {
	const from = turn.map((message) => message.role).lastIndexOf('user') + 1;
	const files = new Set<string>();
	const checks: TurnEvidence['checks'] = [];
	const calls: ToolCall[] = [];
	let acted = false;
	let editedAfterCheck = false;
	for (const row of turn.slice(from)) {
		if (row.role !== 'tool') continue;
		const state = toolState(row);
		acted = true;
		if (!state) {
			calls.push({ name: row.content, input: '', output: '', failed: false });
			continue;
		}
		const broke =
			state.status === 'error' || state.status === 'failed' || state.interrupted === true;
		const input = isRecord(state.input) ? state.input : {};
		const path = input.file_path ?? input.filePath ?? input.path ?? input.notebook_path;
		const command = input.command ?? input.cmd ?? input.script;
		calls.push({
			name: row.content,
			input: typeof command === 'string' ? command : text(state.input),
			output: text(state.output),
			failed: broke,
		});
		if (typeof command === 'string') {
			if (!CHECK.test(command) || LOOKS.test(command)) continue;
			checks.push({ command, passed: !broke && !hasFailureOutput(text(state.output)) });
			editedAfterCheck = false;
		} else if (!broke && EDITS.test(row.content)) {
			if (typeof path === 'string') files.add(path.replace(/\\/g, '/'));
			else
				for (const [, header, patch, diff] of text(input.input ?? input.patch).matchAll(PATCHED))
					files.add((header ?? patch ?? diff).trim().replace(/\\/g, '/'));
			editedAfterCheck = true;
		}
	}
	return {
		files: [...files],
		checks,
		proven: checks.length > 0 && checks.at(-1)!.passed && !editedAfterCheck,
		acted,
		calls,
	};
}

/** Files nothing can be run against. */
export const onlyProse = (files: readonly string[]): boolean =>
	files.length > 0 &&
	files.every((file) => /\.(?:md|mdx|txt|rst|adoc|csv|svg|png|jpe?g)$/i.test(file));
