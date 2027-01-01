# Agent Modals

`maestro-cli modal` puts a window you built on the user's screen: a report they read, or a form they answer. It is ephemeral. Nothing is saved to disk, and it is gone once the user is done with it.

Maestro draws the frame. Every agent modal has the same accent border and the same banner ("AGENT-MADE, Built by the agent <your name>"), with a way to close it and a way to set it aside. You cannot change or hide them, so do not draw your own title bar, close button, or Maestro logo. You own what is inside.

## When to open one

| The user needs...                                                    | Use                                             |
| -------------------------------------------------------------------- | ----------------------------------------------- |
| An answer to one short question                                      | Your normal reply                               |
| Several related answers, a ranking, a comparison they choose from    | A modal with fields                             |
| A result with numbers, a table, or states that a reply would flatten | A modal report                                  |
| A static mockup or layout options                                    | Inline SVG in your reply                        |
| A file they will keep                                                | A document, opened with `maestro-cli open-file` |

A modal takes the user's attention, so it must earn it. One per task is usual. Never open one to say that you finished.

- **Not for unattended work.** In an Auto Run or a Cue turn there may be nobody there. Open it with `--background`, never with `--wait`, and carry on without the answer.
- **Not a permission prompt.** An answer here does not approve a destructive command on its own. Follow the normal rules.
- **Never ask for a password, token, or key.** There is no password field, and the banner tells the user not to enter one.

## Commands

```bash
{{MAESTRO_CLI_PATH}} modal open release-check --title "Release check" --body-file ./report.json
{{MAESTRO_CLI_PATH}} modal open pick-db --title "Pick a database" --body-file ./form.json --wait --timeout 300
{{MAESTRO_CLI_PATH}} modal open tuner --title "Tune the retry policy" --html-file ./tuner.html --size lg
{{MAESTRO_CLI_PATH}} modal update release-check --body-file ./report-2.json
{{MAESTRO_CLI_PATH}} modal inspect release-check --output ./check.png   # look at what you made
{{MAESTRO_CLI_PATH}} modal result pick-db --json                        # kept for a day after it ends
{{MAESTRO_CLI_PATH}} modal list --recent                                 # the open ones, and those that ended in the last day
{{MAESTRO_CLI_PATH}} modal reopen release-check                          # bring an ended one back
{{MAESTRO_CLI_PATH}} modal close release-check
```

- **Content:** exactly one of `--body` / `--body-file` (blocks, as JSON), `--markdown` / `--markdown-file`, or `--html-file`.
- **Size:** `--size sm|md|lg|xl|full`. The default is `md`. The height follows the content. A short form is `sm`; a table or a chart grid is `lg`.
- **Buttons:** `--action id:Label[:tone]`, up to five, with a tone of `primary`, `neutral`, or `danger`. The first one is primary unless you say otherwise. A `neutral` button skips validation, so use it for "Skip". Without any, a form gets Submit and a report gets Done. Name the outcome: "Use Postgres" is better than "OK".
- **It waits its turn.** A modal never covers another one and never comes up while the user is typing. Until then the user sees a notice they can click. If they dismiss the notice or set the modal aside, it stays open and is counted in the Left Bar.

### Getting the answer

- **End your turn** (the default). When the user answers, it arrives as a message in your tab. Use this when the answer is the next step.
- **`--wait`** holds the command until they answer and prints the answer on stdout. Use it when you have work to finish in this turn. Your own shell tool has a time limit, so pass a `--timeout` below it.

| Exit code | Meaning                                                                      |
| --------- | ---------------------------------------------------------------------------- |
| 0         | Submitted. With `--json`: `{ "status", "action", "values" }`                 |
| 1         | The user dismissed it, or it was closed. That is an answer: do not reopen it |
| 5         | `--timeout` passed. The modal is still open, and the answer can still come   |

A dismissed modal and a report the user finished reading send no message.

The user can reopen a modal for a day after it ends (Quick Actions -> **Agent Modals**), so an answer can come after a dismissal, and a changed answer can come after the first one. Act on the newest. Use `modal reopen` only when the user asks for a modal back. An HTML page starts again from `maestro.data`; a blocks form starts from the last answer.

## Blocks: the default

Reach for blocks first. You say what to show and Maestro draws it in the user's theme with its own controls, so it always looks right and works from the keyboard. The body is a JSON array.

```json
[
	{
		"kind": "stats",
		"cards": [
			{ "label": "Tests", "value": 1284, "caption": "all green", "color": "success" },
			{
				"label": "Bundle",
				"value": 412,
				"displayValue": "412 KB",
				"caption": "+9 KB",
				"color": "warning"
			}
		]
	},
	{
		"kind": "field",
		"name": "channel",
		"type": "choice",
		"label": "Where should it go?",
		"required": true,
		"options": [
			{ "value": "beta", "label": "Beta", "description": "About 200 people, easy to pull back" },
			{ "value": "stable", "label": "Stable", "description": "Everyone" }
		]
	},
	{
		"kind": "field",
		"name": "reason",
		"type": "textarea",
		"label": "Why skip the beta?",
		"required": true,
		"when": { "field": "channel", "is": "stable" }
	}
]
```

**Layout** (each takes `children`): `row` (`gap`, `align`, `wrap`), `column` (`gap`, `align`), `grid` (`columns` or `minColumnWidth`, `gap`), `group` (`title`, `color`). `tabs` takes `tabs: [{ label, children }]`. A `gap` is `none`, `sm`, `md`, or `lg`.

**Content:**

| Kind             | Keys                                                                     |
| ---------------- | ------------------------------------------------------------------------ |
| `heading`        | `text`, `level` 1-3                                                      |
| `text`           | `content` (markdown)                                                     |
| `section`        | `title`, `text`                                                          |
| `callout`        | `title`, `text`, `color`                                                 |
| `stat`           | `label`, `value`, `displayValue`, `caption`, `color`, `trend: [numbers]` |
| `stats`          | `cards: [stat]`, `minColumnWidth`                                        |
| `steps`          | `items: [{ title, text, status }]`: `done`, `active`, `error`, or `todo` |
| `progress`       | `value`, `max`, `label`, `color`                                         |
| `keyValue`       | `items: [{ label, value, color }]`                                       |
| `table`          | `columns: [..]`, `rows: [[..]]`                                          |
| `bars`           | `data: [{ label, value, color }]`, `topN`                                |
| `donut`          | `slices: [{ label, value, color }]`, `size`                              |
| `successFailure` | `successCount`, `failureCount`                                           |
| `sparkline`      | `data: [numbers]`, `color`, `height`                                     |
| `code`           | `code`, `language`, `filename`                                           |
| `badge`          | `text`, `color`                                                          |
| `divider`        | none                                                                     |

A color is a meaning: `accent`, `success`, `warning`, `error`, `neutral`, `orange`. There is no hex.

**Fields** (`"kind": "field"`) all take `name` (the key of the answer), `label`, `help`, `required`, and `value` (where it starts):

| Type               | Extra keys                     | You get back     |
| ------------------ | ------------------------------ | ---------------- |
| `text`, `textarea` | `placeholder`, `rows`          | string           |
| `number`, `slider` | `min`, `max`, `step`, `suffix` | number           |
| `choice`, `select` | `options`                      | string           |
| `multi`            | `options`                      | array of strings |
| `toggle`           |                                | true or false    |
| `date`             |                                | `YYYY-MM-DD`     |

Use `choice` for up to about five options, where each `description` helps the user decide, and `select` for more.

**`when`** works on any block: `{ "field": "x", "is": "a" }`, `"is": ["a", "b"]`, or no `is` for "has any value". A hidden field is not validated and not sent.

## HTML: when blocks cannot do it

Use a page for something that must react as the user works: a live preview, a chart that follows a slider, a drag to rank, a custom diagram. The page is sandboxed: no network, no CDN, no web fonts, no remote images, no storage, and no access to Maestro. Inline everything.

Maestro adds a stylesheet in the user's theme and a small script. Write plain semantic HTML and it already looks right. A fragment is enough: you do not need `<html>` or `<head>`.

```html
<div class="stack">
	<label
		>Retries <small>Before the job fails</small>
		<input type="range" name="retries" min="0" max="10" value="3" />
	</label>
	<div class="grid">
		<div class="card enter" style="--i: 0">
			<span class="dim">Worst case</span><span class="stat" id="worst"></span>
		</div>
	</div>
	<div class="row">
		<button class="push" data-dismiss>Cancel</button
		><button class="primary" data-submit="use">Use this policy</button>
	</div>
</div>
<script>
	const draw = () => {
		const { retries } = maestro.values();
		worst.textContent = `${(2 ** retries - 1) * maestro.data.baseSeconds}s`;
	};
	addEventListener('input', draw);
	maestro.onUpdate(draw);
</script>
```

- **Answer:** a button with `data-submit="action"` sends every named control. `data-dismiss` closes. `maestro.submit(values?, action?)`, `maestro.dismiss()`, and `maestro.values()` do the same from code.
- **Data:** pass `--data` or `--data-file` and read `maestro.data`. Draw inside `maestro.onUpdate(draw)`: it runs once the data is there and again after each `modal update --data`, with no reload. A new `--html-file` does reload the page and loses what the user entered.
- **Colors:** `--bg`, `--surface`, `--border`, `--text`, `--dim`, `--accent`, `--accent-text`, `--success`, `--warning`, `--error`. Never write a hex color: the user may have any theme, light or dark.
- **Space and type:** `--space-1` to `--space-6` (4 to 32px), `--radius`, `--font`, `--mono`.
- **Classes:** `stack`, `row` (with `push` to send the rest right), `grid` (set `--min` for the column width), `card`, `callout`, `stat`, `badge`, `choice` (a `<label>` around a radio or checkbox), `dim`, `mono`, `help`, `success`, `warning`, `error`, `accent`, and `enter` (set `--i` to stagger). On a button: `primary`, `danger`.

## Style guide

1. **Lead with the answer.** The first thing on screen is the conclusion or the question. Evidence goes under it, detail in `tabs`.
2. **One job.** A modal is a report or a decision. If it needs a scroll and a half, cut it.
3. **Give one thing the weight.** One big number, one chart, or one choice. A wall of equal cards says nothing.
4. **Pick the shape that fits.** Progress over time is a sparkline, parts of a whole are bars or a donut, a sequence is `steps`, exact values are a table. Do not decorate.
5. **Color is meaning.** Green is good, yellow needs a look, red is broken. If everything has a color, nothing does.
6. **Ask for little.** Fill in what you already know with `value`, hide follow-ups behind `when`, and say in `help` what each choice changes. Mark what you recommend, and why.
7. **Buttons are one line and name the outcome.** Exactly one is primary.
8. **Motion explains.** Let a value move when it changes. Nothing loops, and nothing blocks the user while it plays.
9. **Write for a person.** Short labels, sentence case, real units, no internal ids.
10. **Look before you rely on it.** Once it is on screen, run `modal inspect --output`, open the PNG, and read the page's console errors it prints.

For work that takes a while, open a report with `steps` or `progress` and `modal update` it as you go: the bars and steps move in place, and what the user entered stays.
