// Tool calls Claude refused because nobody was there to approve them.
//
// A turn that does not bypass permissions asks before a call its rules do not
// settle. With no person and no permission prompt tool, the call is refused, the
// model explains that in its answer, and claude exits 0. The exit code therefore
// says nothing: whoever runs an unattended turn has to read the refusal itself.
//
// It arrives in one of two forms:
// - `claude -p` writes a `system` / `permission_denied` event.
// - maestro-p, which drives the TUI, writes one stderr line per refused prompt.

/** Starts the stderr line maestro-p writes when no permission prompt tool decided. */
export const UNAPPROVED_PROMPT_STDERR_PREFIX =
	'maestro-p: refused a permission prompt mid-turn, as claude -p would: ';

export interface UnapprovedToolCall {
	/** The tool (`Bash`), or the prompt's own question when only the screen named it. */
	what: string;
	/** Whether the call would have written a file with one of claude's edit tools. */
	writesFile: boolean;
}

const FILE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

// "Do you want to make this edit to a.ts?", "... create a.ts?", "... overwrite a.ts?"
const FILE_WRITE_HEADING_REGEX = /^do you want to (?:make this edit|create|overwrite)\b/i;

// Reasons that are a decision, not a missing approver: a deny rule, or auto mode's classifier.
const DECIDED_REASON_TYPES = new Set(['rule', 'classifier']);

/**
 * The refused call in one parsed stream-json line, or null.
 *
 * `permission_denials` on the `result` line is not used: it also lists calls a
 * deny rule or a hook blocked, which are settled answers. A blocking hook writes
 * no `permission_denied` event. A deny rule on a shell command does, under the
 * same `subcommandResults` type as a command that needs approval, so its fixed
 * wording tells the two apart (measured on 2.1.358).
 */
export function unapprovedCallFromClaudeEvent(raw: unknown): UnapprovedToolCall | null {
	if (typeof raw !== 'object' || raw === null) return null;
	const event = raw as Record<string, unknown>;
	if (event.type !== 'system' || event.subtype !== 'permission_denied') return null;
	const reasonType = event.decision_reason_type;
	if (typeof reasonType === 'string' && DECIDED_REASON_TYPES.has(reasonType)) return null;
	if (typeof event.message === 'string' && /\bhas been denied\.?$/.test(event.message.trim())) {
		return null;
	}
	const tool = typeof event.tool_name === 'string' ? event.tool_name : 'unknown tool';
	return { what: tool, writesFile: FILE_WRITE_TOOLS.has(tool) };
}

/** The refused call in one line of maestro-p's stderr, or null. */
export function unapprovedCallFromStderrLine(line: string): UnapprovedToolCall | null {
	if (!line.startsWith(UNAPPROVED_PROMPT_STDERR_PREFIX)) return null;
	const heading = line.slice(UNAPPROVED_PROMPT_STDERR_PREFIX.length).trim();
	return { what: heading, writesFile: FILE_WRITE_HEADING_REGEX.test(heading) };
}

/** One sentence for a run's error text: how many calls were refused, and which. */
export function describeUnapprovedToolCalls(calls: readonly UnapprovedToolCall[]): string {
	const names = [...new Set(calls.map((call) => call.what))].join(', ');
	const [count, them] =
		calls.length === 1 ? ['1 tool call was', 'it'] : [`${calls.length} tool calls were`, 'them'];
	return `${count} refused because this unattended run had no one to approve ${them} (${names}).`;
}
