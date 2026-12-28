---
title: Search
description: Search every agent's conversations and tab names at once and jump straight to the message or the tab.
icon: magnifying-glass
---

Search is one search box over the conversations and tab names of every agent you have. Type a word, a phrase or a regular expression, narrow the results with filters and a time window, and press `Enter` to land on that exact message: Maestro switches to the agent, opens the tab, scrolls to the message, flashes it, and opens the tab's Find bar on your query. Press `Enter` on a tab instead and Maestro opens that tab, even one you closed long ago.

Search is built in: there is nothing to turn on. It was called Recall while it was an Encore Feature; the old name still works on the command line.

![Search across two agents, with the facet rail on the left and the full message on the right](./screenshots/recall-search.png)

## Open it

| Way in          | How                                                                                   |
| --------------- | ------------------------------------------------------------------------------------- |
| Shortcut        | `Opt+Cmd+F` (macOS) or `Alt+Ctrl+F` (Windows and Linux)                               |
| Command palette | `Cmd+K`, then **Search**. Or type your query in `Cmd+K` and pick **Search for "..."** |
| Menu            | The hamburger menu, then **Search**                                                   |
| Tab bar         | The magnifying glass, then **Search (all agents)**                                    |
| CLI             | `maestro-cli open search`                                                             |

`Opt+Cmd+F` is the step up from `Cmd+F`: `Cmd+F` finds text in the tab you are in, and `Opt+Cmd+F` searches every tab of every agent. It also works while a tab's Find bar is open.

Before you type, Search lists your last five searches and, under **Jump back in**, the eight tabs with the newest activity across every agent, open, closed or from History. `Up`, `Down` and `Enter` work on them right away. Pick a search to run it again, or a tab to open it. A search is remembered once it finds something and you open a result, clear the box or close Search. **Clear** forgets them. The list stays on this device.

`Esc` clears the search box, and a second `Esc` closes Search. The window remembers its size. Drag the inner edge of the filter column or the preview to resize it; each remembers its width, and a double-click on the edge restores the default.

## What it searches

- Every visible AI tab of every agent, local, SSH and hosted (Federation) alike.
- Recently closed AI tabs that still hold their messages. Their results carry a **Closed** badge, and opening one reopens the tab first.
- Tab names: open tabs, every tab in the closed-tab stack, and every named conversation the agent's History remembers. History keeps a tab's name long after the tab is gone, so Search finds every name a tab ever had there.

It does not search hidden consult tabs (the conversations agents hold with each other), switched-off Pianola agents, Cue runs, or group chats. After a restart, each tab keeps its last 100 messages in memory, so older messages of a long tab are not searched.

## Tabs and messages

The chips above the results pick what to show: **All**, **Messages** or **Tabs**, each with its count. From the search box, `Tab` steps to the next one. `Cmd+Shift+[` and `Cmd+Shift+]` (`Ctrl+Shift+[` / `Ctrl+Shift+]` on Windows and Linux) step both ways from anywhere in the window. `Shift+Tab` leaves the search box for the filters.

Each new search opens on **All** with no filters and no time window, and so does the next one after you empty the box. **Match case** and **Regular expression** stay as you left them.

In **All**, at most three matching tabs sit above the messages, so a query that names many tabs never pushes the messages down. A **Show all N tabs** row under them switches to **Tabs**.

Each tab carries a badge:

| Badge   | Meaning                               | `Enter` does                              |
| ------- | ------------------------------------- | ----------------------------------------- |
| Open    | The tab is open                       | Switches to it                            |
| Closed  | The tab is in the closed-tab stack    | Reopens it in place                       |
| History | Only the agent's History remembers it | Opens its conversation again in a new tab |

The preview of a tab shows its first two and last two messages, with a **• • • N more messages** row between them. Click that row to show the rest. A History tab shows the History synopses of its first and last turns instead.

## Time strip

The strip across the top shows when the matches happened, one bar per day (per week or month when they span longer), stacked by who said it: you, the agent, and tab names. Drag across the strip to narrow every result to that window. Drag an edge of the window to resize it, drag inside it to move it, and click one bar to pick that day alone. Double-click the strip or click the **X** to clear the window. The bars outside the window stay drawn, so you can drag back to them.

## Filters

The rail on the left groups the results by **Groups**, **Agents**, **Provider**, **Host**, **Who said it** (You, Agent, Thinking, Tool, Error) and **Tab** (Open, Closed, History). Each number is how many results that choice would show. Who said it does not apply to tab names, so it never hides a tab.

Click a row to show only that value. Click it again to exclude it, and a third time to clear it. Choices in one group add up (Alpha or Beta), and groups narrow each other (Alpha, and only your own messages). **Clear all filters** resets the rail.

## Search by meaning

When [Semantic search](./local-models#semantic-search) has a source that is ready, a **Semantic** chip shows beside the search box. Turn it on and describe what you are looking for: Search then finds messages by meaning, even when they share no word with your query.

Results list best match first, each with how close it is (a percentage) and the passage that matched. The time strip, the filters, the preview and the actions work the same way. Match case and regular expressions are off in this mode, and tab names are searched as text only, so they do not show. `Enter` jumps to the message and leaves the tab's Find bar as it was, because the message need not contain your words.

A search by meaning never falls back to matching text. When it cannot run, the line above the results says why.

## Results and actions

Results list newest first, with the agent, the tab, who said it and when. The pane on the right shows the whole message, rendered as markdown the way the chat shows it, with every match marked.

A very broad query is capped. Search then shows the 500 newest results, and the count ends in `(showing the newest)`. Narrow the query, the filters or the time window to reach older messages.

| Key                            | Action                           |
| ------------------------------ | -------------------------------- |
| `Up` / `Down`, `PgUp` / `PgDn` | Move through results             |
| `Enter` or double-click        | Jump to the message or tab       |
| `Tab` in the search box        | Next of All, Messages, Tabs      |
| `Cmd+Shift+[` / `Cmd+Shift+]`  | Step through All, Messages, Tabs |
| `Shift+Tab` in the search box  | Move to the filters              |
| `Cmd+Enter` or right-click     | Open the actions menu            |
| `Opt+Cmd+R`                    | Toggle regular expressions       |
| `Opt+Cmd+C`                    | Toggle match case                |

![After Enter: Maestro switched to the other agent, opened the tab, scrolled to the message and opened Find on the query](./screenshots/recall-jump.png)

The actions menu has four items: **Jump to message**, **Copy message**, **Copy session ID** (the provider's session id, when the tab has one) and **Copy deep link** (`maestro://session/<agent>/tab/<tab>`). On a tab, the first two are **Open tab** and **Copy tab name**, and a History tab has no deep link until it is open again.

## From the command line

Agents and scripts reach the same search through `maestro-cli`. The desktop app must be running.

```bash
maestro-cli search "deploy failed" --json
maestro-cli search "timeout|ETIMEDOUT" --regex --agent Backend --limit 20
maestro-cli search "migration" --filter group=Work --since 7d --exclude speaker=tool
maestro-cli search "release" --in tabs --filter tab=history
maestro-cli search "how we handled rate limits" --semantic
maestro-cli search "retry backoff" --source history,notes
maestro-cli search open <agentId> <tabId> <messageId> --query "deploy failed"
maestro-cli search open <agentId> <tabId-or-sessionId>
maestro-cli search recent
```

`maestro-cli search "<text>"` is short for `maestro-cli search search "<text>"`, and `maestro-cli recall` is an alias of `maestro-cli search`. A search prints matching tabs first, then messages, one line each with the ids `search open` takes. `--in all|messages|tabs` matches the chips. `--since` and `--until` set the time window: each takes `30m`, `2h`, `7d`, `1w`, an ISO date or an epoch time. `--filter` and `--exclude` set the rail from the command line: each takes `dimension=value`, where the dimension is `group`, `provider`, `host`, `speaker` or `tab`, and the value is a name the rail shows or its id (case does not matter). `--agent` covers the Agents group. `--regex` and `--case-sensitive` match the window's toggles, and `--limit` sets the most message hits, and the most tab hits, to print (default 50, at most 500). `search open` moves the desktop view to that message, the same as pressing `Enter` in the window. Without a message id it opens the tab: give a tab id, or for a History tab the session id the search printed. `search recent` lists the recent searches and tabs the window shows before you type, and `search recent --clear` forgets the searches.

`--semantic` searches by meaning, and `--source history|notes|transcripts` searches [past work](./cli#searching-past-work-search) as exact text. Both read History entries, Director's Notes and tab transcripts, take one `--agent`, and refuse the filter, scope, time and pattern flags above.
