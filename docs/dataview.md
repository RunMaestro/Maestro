---
title: Obsidian Compatibility
description: Render Obsidian Dataview, DataviewJS, and Tasks blocks and note embeds in your notes, hide comments, open a note in Obsidian, and list every task of a vault in the Tasks window.
icon: database
---

Open an Obsidian vault in Maestro and its **Dataview**, **DataviewJS**, and **Tasks** blocks work. Write a `dataview` code block in a note, as you would in Obsidian, and Maestro renders its result instead of the code. A People note that lists every meeting linking to it shows that list as a table in File Preview, and it stays current as you add meetings.

Obsidian Compatibility is an [Encore Feature](./encore-features), off by default. (It was named Dataview before; its CLI verb is still `maestro-cli dataview`.) Maestro carries the query engine of the Obsidian Dataview plugin (version 0.5.68) itself, so queries mean the same thing they mean in Obsidian. You do not need Obsidian installed.

## What renders

| You write                           | What you see                                                                      |
| ----------------------------------- | --------------------------------------------------------------------------------- |
| A `dataview` block with `TABLE`     | A table, one row per page (or per group with `GROUP BY`)                          |
| A `dataview` block with `LIST`      | A bulleted list                                                                   |
| A `dataview` block with `TASK`      | A task list whose checkboxes tick the task in its own note                        |
| A `tasks` block (Obsidian Tasks)    | The matching tasks, each followed by its note (see [Tasks blocks](#tasks-blocks)) |
| Inline `` `= this.file.name` ``     | The value, in place of the code span                                              |
| A `dataviewjs` block                | Whatever the script draws with the `dv` API (see [DataviewJS](#dataviewjs))       |
| Inline `` `$= dv.pages().length` `` | The value of the JavaScript expression (DataviewJS)                               |
| `![[Note]]` on its own line         | The note itself, or one part of it (see [Note embeds](#note-embeds))              |
| `%%a comment%%`                     | Nothing (see [Comments](#comments))                                               |

Queries support `FROM` (tags, folders, links, and `and` / `or` / `-` combinations), `WHERE`, `SORT`, `GROUP BY`, `FLATTEN`, `LIMIT`, and `WITHOUT ID`, plus Dataview's full function library. For example:

````markdown
```dataview
TABLE file.cday as Created, Summary
FROM #meeting or "meetings"
WHERE contains(file.outlinks, this.file.link)
SORT file.cday DESC
LIMIT 25
```
````

The index reads, for every note: frontmatter, inline fields (`Key:: value`, `[key:: value]`, `(key:: value)`), tags, wiki links and markdown links in both directions, aliases, tasks and list items, and the implicit `file.*` fields (`file.name`, `file.cday`, `file.outlinks`, `file.inlinks`, `file.tasks`, and the rest).

Results behave like the rest of the preview:

- **Links** open the note they name, the same as clicking a `[[wiki link]]`.
- **Task checkboxes** in a `TASK` result rewrite that task's line in the note it came from.
- **Live refresh.** Edit, add, or delete a note and every block whose result could change runs again.
- **Errors** show inside the block with Dataview's own message. A broken query never breaks the rest of the preview.
- **Large results.** A block shows at most 1,000 rows (or tasks) and says how many the query found. Add a `LIMIT` to choose which ones.
- **Slow queries.** Queries run in the background, so a slow one never freezes Maestro. A query that runs longer than 5 seconds is stopped and shows an error. It runs again after a minute, or as soon as you edit it.
- **Opens at once.** Maestro keeps each block's last result with the note. Open a note you have not changed and its blocks show that result right away, with no query and no script run. Editing the note runs its blocks again. So does any change to a note in the vault, also one made while the note was closed or Maestro was not running: the last result stays on screen until the new one is ready. **Rebuild Index** clears the kept results of a whole vault.
- **Finishes without you.** Open a note and go somewhere else: its blocks finish in the background, and the result is there when you come back.
- **Dataview time.** The row under the file name shows when the note's blocks were last rendered, after **Created**. The button beside it renders them all again. Use it when a result depends on something other than your notes, such as today's date or a CSV file a script reads.
- **While it computes.** A block with no result yet shows placeholder rows and a **Calculating** pill in the center. A refresh keeps the last result on screen, dimmed, with a **Recalculating** pill. Inline values dim the same way, without a pill. An answer that comes back within 300 ms shows no indicator.
- **Source stays readable.** Wherever a `dataview` or `dataviewjs` fence shows as code (the feature is off, the **Source** view of a result in chat, the DataviewJS trust prompt, or the markdown editor), it is syntax-highlighted: DQL keywords, functions, links, and tags for `dataview`, JavaScript for `dataviewjs`.

Dataview renders wherever Maestro shows markdown that belongs to an agent:

- **Notes:** File Preview (both the rich and the fast renderer), the Auto Run document preview, and the Document Graph preview. `this` is the note.
- **Messages:** agent chat, queued messages, History details, Search, Group Chat replies, the Thought Stream, Quick Chat, the memory viewer, and cadenzas. A query runs in the vault of that agent's working directory. A message is not a note, so `this` is empty there and `dv.current()` is `undefined`. The result sits in a frame with **Result** and **Source** buttons, so the query an agent shows you is one click away. A fence that is still streaming in stays code until it closes, and an inline `` `= ...` `` with no answer stays code.

A message can quote text from anywhere, so it gets less trust than your notes. A DataviewJS script in a message always waits for **Run once**, even in a trusted vault. An image from the web in the result of a message's query shows as a link, so a query cannot send vault text out in an image address. Quick Chat and the floating cadenza window cannot run scripts and show them as code.

Markdown with no agent behind it stays code: release notes, Marketplace and Symphony pages, Director's Notes, and Maestro Prompts.

## Turning it on

1. Open **Settings > Plugins**, select **Obsidian Compatibility**, and turn it on (or run `maestro-cli encore enable dataview`). `dataview` blocks and inline `=` spans render from now on.
2. To run DataviewJS too, turn on **Run DataviewJS** in the same tile's settings. It is off by default.
3. Trust a vault before its scripts run. Open a note with a `dataviewjs` block: it shows the script and two buttons.
   - **Run once** runs that block for this app session. Editing the script asks again.
   - **Always trust this vault** adds the vault to **Trusted Vaults**, and every DataviewJS block in it runs from then on.

To trust a vault before you open one of its notes, choose **Add vault…** under **Trusted Vaults** and pick its folder, or run `maestro-cli dataview trust <root>`. Remove a vault from **Trusted Vaults** in the same settings, or with `maestro-cli dataview untrust`. Turning the feature off stops every index and watcher, and Dataview blocks render as plain code again.

## Note embeds

An embed on its own line shows the content of another note in place:

| You write                  | What you see                                                 |
| -------------------------- | ------------------------------------------------------------ |
| `![[Note]]`                | The whole note, without its frontmatter                      |
| `![[Note#Heading]]`        | The section under that heading, with its subsections         |
| `![[Note#^block-id]]`      | The paragraph, list item, or other block that carries the id |
| `![[#Heading]]`            | A section of the note you are reading                        |
| `![[Note\|Another title]]` | The note under a title of your choice                        |

Click the title to open the note. Links, images, and queries inside an embed belong to the embedded note, and the embed follows that note as it changes. Its task checkboxes are read-only: open the note to tick them.

Embeds can hold embeds, up to three deep, and a note is never shown inside itself. Past either limit you see the title only. A note larger than 512 KB is not embedded.

Embeds show in File Preview and in the Auto Run document preview, not in agent messages. In a very large note, which File Preview draws with its fast renderer, an embed inside a list item or a quote stays a link.

## Comments

File Preview hides text between two `%%` marks, on one line or across many, as Obsidian does in reading view. Marks inside code are left alone, so comments in a Mermaid diagram still work, and a single `%%` with no partner stays visible. A query or script inside a comment does not run.

The Auto Run document preview still shows comments, because an unchecked task inside one still runs. The editor always shows them.

## Open a note in Obsidian

Right-click a markdown file in the Files panel, or a link to one, or open the menu of its tab, and choose **Open in Obsidian**. The note must be on this computer and inside a vault (a folder with `.obsidian/`), and Obsidian must be installed. From a terminal, run `maestro-cli dataview open <file>`.

## Tasks blocks

A `tasks` block is a query for the [Obsidian Tasks](https://publish.obsidian.md/tasks/) plugin. Maestro reads it as Tasks would and runs it with the Dataview engine, so you do not need the plugin:

````markdown
```tasks
not done
path includes {{query.file.root}}
sort by due
```
````

Maestro supports the common instructions: `done` and `not done` (cancelled tasks count as done), `due`, `scheduled`, `starts`, `created`, `done`, and `happens` dates (`before`, `after`, `on`, `in`, ranges, and words like `today` or `in two weeks`), `has` / `no` date, `priority is`, `is recurring`, `path`, `folder`, `root`, `filename`, `description`, `heading`, and `tags` with `includes`, `does not include`, or `regex matches`, `AND` / `OR` / `NOT` combinations, `filter by function` with `task.` and `query.file.` fields, `sort by`, `group by` (the first one), `limit`, and `{{query.file.*}}` placeholders. The vault's Tasks settings apply too: the global filter and the global query. Layout instructions such as `short mode` or `hide backlink` are ignored. Any other instruction is left out, and the block says which one under its result.

A query runs against the vault the note sits in:

- The vault root is the nearest folder above the note that holds an `.obsidian/` folder.
- With no `.obsidian/` folder above it, the root is the working directory of the agent that owns the note.

Maestro indexes every markdown file under the root, except files in dot folders (`.git`, `.obsidian`, and the like) and `node_modules`. Notes larger than 2 MB keep their `file.*` fields but are not read. The first index of a vault takes a moment; after that Maestro keeps a cache on disk, so reopening a vault shows results at once and catches up in the background.

Agents on an [SSH remote](./ssh-remote-execution) work too. Their vault is indexed over SSH and checked for changes every 30 seconds instead of being watched. An index nobody has used for 10 minutes closes.

## Tasks browser

The **Tasks** window lists every task in the active agent's vault, so you can review and tick off work without writing a query. Open it with <kbd>Opt</kbd>+<kbd>Cmd</kbd>+<kbd>X</kbd>, from the command palette (**Tasks**), or from the hamburger menu (**Tasks**). It appears only while Obsidian Compatibility is on.

- **Status** chips: **Open** (the default), **Done**, or **All**.
- **Due**: any time, overdue, due today, due this week, due later, or no due date.
- **Search box**, **Path contains**, and **Tag**: narrow by the task's text, the note's path, or a tag.
- **Group by** file, folder, or due date, and **Sort by** due date, priority, or file path.

Tick a box to complete the task in its note. Click a note link to open the note in a tab. The list refreshes when the vault changes. Your filter choices are kept for the next time you open it, and the window remembers its size.

The window builds a `tasks` query from your filters. The copy button in the search row copies it as a `tasks` block you can paste into a note.

## DataviewJS

DataviewJS blocks are JavaScript in your notes, with Dataview's `dv` object in scope. Maestro supports the documented `dv` API: page queries (`dv.pages`, `dv.page`, `dv.current`), rendering (`dv.table`, `dv.list`, `dv.taskList`, `dv.header`, `dv.paragraph`, `dv.el`, and the `markdown*` variants), DQL from a script (`dv.query`, `dv.execute`, `dv.evaluate`), file reads (`dv.io.load`, `dv.io.csv`), `dv.view` for a `view.js` (and optional `view.css`) stored in the vault, and the utilities (`dv.date`, `dv.duration`, `dv.luxon`, `dv.array`, and so on).

A script that takes longer than 5 seconds is stopped, and its block shows a timeout error. The other blocks in the note keep running.

To keep scripts fast, the page data a script receives leaves out the tasks and list items of very large pages. When that happens, the block says so under its output, for example "Tasks and lists of 2 large pages were left out to keep this script fast."

## What is not supported

| Not supported                                                      | What happens                                                                    |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `CALENDAR` queries                                                 | The block shows "CALENDAR queries are not supported in Maestro."                |
| Obsidian's `app` API (`app`, `this.app`, `dv.app`, plugin lookups) | The script stops with `Obsidian API not available in Maestro`.                  |
| Writing files from a script (`app.vault.modify` and the like)      | Not available. Scripts can read vault files, never write them.                  |
| DataviewJS in the browser build                                    | The block shows its source and "DataviewJS runs in the desktop app". DQL works. |
| Dataview's own settings (date formats, null text)                  | Dataview's defaults apply.                                                      |

## Security model

DQL queries only read your notes, so they run whenever the feature is on.

DataviewJS runs code someone wrote into a note, possibly a note you downloaded or cloned. Maestro treats it as untrusted:

- **Off until you say so.** The **Run DataviewJS** switch is off by default, and a vault must be trusted (or the block run once) before any script in it runs.
- **Isolated.** Each script runs in a separate sandboxed process with no Node.js, no access to Maestro, no network, and no way to open windows or navigate.
- **Read-only, inside the vault.** A script can read files inside its own vault and nothing outside it. It cannot write any file. The only actions it can ask for are opening a link and ticking a task, the same things you can click in the result.
- **Time-limited.** A script that runs longer than 5 seconds is killed.

Trust is per vault, so trusting your own vault does not let a cloned repository's notes run.

## CLI

Every result the preview shows is available from `maestro-cli`, with the app running. See the [CLI reference](./cli#dataview) for every flag.

```bash
# Run every dataview and tasks block in a note (one table per block)
maestro-cli dataview query "People/Ada Lovelace.md"

# List the tasks in an agent's vault, with the Tasks window's filters
maestro-cli dataview tasks --due overdue --sort priority
maestro-cli dataview tasks --status all --tag '#work' --json
maestro-cli dataview tasks --search invoice --print-query   # print the tasks block, run nothing

# Run an ad-hoc query, or an inline expression, with `this` bound to the note
maestro-cli dataview eval notes/today.md 'LIST FROM #meeting'
maestro-cli dataview eval notes/today.md '= this.file.name'

# Show when a note's blocks were last rendered, or render them all again in the app
maestro-cli dataview rendered "People/Ada Lovelace.md"
maestro-cli dataview refresh "People/Ada Lovelace.md"

# Open a note in the Obsidian app
maestro-cli dataview open "People/Ada Lovelace.md"

# Show the state of each open vault index, or rebuild one from scratch
maestro-cli dataview index status
maestro-cli dataview index rebuild ~/Vault

# Trust a vault, stop trusting it, and list the trusted vaults
maestro-cli dataview trust ~/Vault
maestro-cli dataview untrust ~/Vault
maestro-cli dataview trusted
```

The CLI never runs DataviewJS itself; `dataview refresh` has the app do it, in the same sandbox and only where the note's scripts may run. `dataview query` on a `dataviewjs` block prints "DataviewJS renders in the desktop app only" and exits with code `2`.
