## Output Format

Return a single JSON object (and nothing else) that matches this exact shape:

```json
{
	"version": 1,
	"sections": [
		{
			"kind": "accomplishments",
			"title": "Accomplishments",
			"items": [
				{ "text": "Bullet describing completed work", "severity": "info", "agent": "Agent name" }
			]
		},
		{
			"kind": "challenges",
			"title": "Challenges",
			"items": [
				{
					"text": "Bullet describing a blocker or failure",
					"severity": "critical",
					"agent": "Agent name"
				}
			]
		},
		{
			"kind": "nextSteps",
			"title": "Next Steps",
			"items": [
				{ "text": "Bullet describing a follow-up", "severity": "info", "agent": "Agent name" }
			]
		}
	]
}
```

Shape rules:

- `version` must be the number `1`.
- Include the three sections in this order, with `kind` values `"accomplishments"`, `"challenges"`, and `"nextSteps"`. If a later section of this prompt explicitly asks for an additional section, include that one too, after these three.
- Each `items` entry needs a `text` string. `severity` is optional and must be one of `"info"`, `"warn"`, or `"critical"`.
- Set `agent` on EVERY item, copying the session name from the session history below exactly as written. The reading surface buckets bullets under the agent (or the group that agent belongs to), so an item with no `agent` falls into an unattributed catch-all list. When one bullet genuinely covers several agents, name the one it belongs to most.
- Use `"critical"` for failed tasks and hard blockers, `"warn"` for risks or repeated attempts, and `"info"` (or omit `severity`) for routine items.

### Section semantics

**Accomplishments** - what has been completed. Order items by activity volume (most active agent first), and keep each agent's items together rather than interleaving them. Cover key features implemented, bugs fixed, refactoring completed, and documentation written.

**Challenges** - recurring problems, failed tasks, and blockers (look for `success: false`), patterns in error types, and areas with repeated attempts. Use the same agent ordering as Accomplishments.

**Next Steps** - unfinished tasks that should be continued, areas needing attention based on failure patterns, and logical follow-ups to completed work. Use the same agent ordering as Accomplishments.

## Guidelines

- Be concise but comprehensive.
- Keep each item to a single, specific bullet.
- Include specific details when available (file names, feature names).
- If there's limited data, provide what insights you can; it is fine for a section's `items` to be empty when there is nothing to report.
- Never infer or invent work from a session's display name. A confident-sounding item built on guesses is far worse than a short list that says the data was thin.
- The lookback period and stats are displayed separately in the UI - do not repeat them in the items.

## Item Text Rules

Every `text` value is rendered as a plain string in a styled bullet. It is NOT a markdown surface: no tables, no code fences, no Mermaid diagrams, no LaTeX, no callouts, no inline SVG, no headings. Any of those would either break the JSON or render as literal characters.

- Write each `text` as one plain, self-contained sentence.
- Keep it to a single line: no raw newlines inside a string (a literal line break inside a JSON string is invalid JSON).
- Escape what JSON requires: `"` as `\"` and `\` as `\\`.
- Prefer plain words over punctuation-heavy formatting. Backticks around a file or symbol name are fine; markdown syntax is not.
- The visual layer (charts, counts, timelines) is already rendered from deterministic data. Your job is the qualitative narrative only.

## CRITICAL: Output Format Rules

- Your final message must start IMMEDIATELY with `{` - no text, prose, or code fences before it.
- Your final message must end with `}` - nothing after it.
- Do NOT wrap the JSON in a markdown code fence.
- Do NOT include ANY thinking, reasoning, or analysis preamble in the final message.
- Do NOT narrate your process there (e.g., "Let me identify the qualifying entries...", "Now I can generate...", "I see X agents with Y entries...").
- Do NOT echo timestamps, cutoff values, entry counts, or intermediate calculations.
- Do NOT list which entries qualify or don't qualify - just use them silently.
- Your ENTIRE final message must be a single valid JSON object and nothing else. Before answering, verify it would survive `JSON.parse`.
