/**
 * A call id that is only a counter: `codex exec` counts its items from `item_0` in every run, so
 * the same id comes back in the tab's next turn.
 */
const COUNTER_CALL_ID = /^(?:[a-z]+[_-])?\d{1,6}$/i;

/**
 * A provider's tool call id as one turn says it. The tab keeps a tool row as `tool-<call id>`, so a
 * counter would merge a new turn's call into an earlier turn's row. `scope` is a value no other turn
 * of the tab has. Any other id is unique already and stays as it is, so a call can still name a
 * parent from an earlier turn. Scope a call's own id and its parent's alike: subagent rows nest by
 * matching the two.
 */
export function turnScopedCallId(id: string, scope: () => string | undefined): string {
	if (!COUNTER_CALL_ID.test(id)) return id;
	const turn = scope();
	return turn ? `${turn}:${id}` : id;
}
