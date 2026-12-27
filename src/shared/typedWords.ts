/**
 * The words a person typed, as a mark on the message they became. PURE.
 *
 * A chat holds messages from many senders under the same name: the composer, the command
 * line, schedules, plugins, other agents. Only what a person typed carries this mark, so
 * whatever is new or forgotten counts as nobody's words, never as theirs.
 */

/** `true` where the text is just what was typed. The words themselves where more came along. */
export type TypedMark = true | string;

/** The mark for a message, spread into it. Nothing for blank words. */
export const typedFields = (
	words: string | undefined,
	/** The message as it stands in the chat, which may hold a page or an expanded command. */
	text: string | undefined
): { typed?: TypedMark } => (words?.trim() ? { typed: words === text ? true : words } : {});

/** What the person typed of a message, or null when nobody did. */
export const typedWordsOf = ({ text, typed }: { text?: string; typed?: unknown }): string | null =>
	typed === true ? (text ?? null) : typeof typed === 'string' && typed.trim() ? typed : null;

/** The mark of the message that a failure kept only the text of: the last one that says it. */
export const typedMarkOf = (
	rows: readonly { source?: string; text?: string; typed?: TypedMark }[],
	text: string
): { typed?: TypedMark } => {
	const typed = rows.filter((row) => row.source === 'user' && row.text === text).at(-1)?.typed;
	return typed ? { typed } : {};
};

/**
 * What a person typed of a message that holds more than their words, after they edited it: what
 * they had typed as far as it is still there, and every line that is new.
 */
export const typedAfterEdit = (typed: string, before: string, after: string): string => {
	const lines = new Set(before.split('\n'));
	return [
		...typed.split('\n').filter((line) => after.includes(line)),
		...after.split('\n').filter((line) => !lines.has(line)),
	].join('\n');
};

/** The rows of a chat that came from another machine. What was typed there was not typed here. */
export const withoutTyped = <T>(rows: readonly T[]): T[] =>
	rows.map((row) => {
		if (!row || typeof row !== 'object' || !('typed' in row)) return row;
		const { typed: _typed, ...rest } = row;
		return rest as T;
	});
