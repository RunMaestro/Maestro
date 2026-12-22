---
title: Search
description: Search every agent's conversations at once and jump straight to the message.
icon: magnifying-glass
---

Search is one search box over the conversations of every agent you have. Type a word, a phrase or a regular expression, narrow the results with filters, and press `Enter` to land on that exact message: Maestro switches to the agent, opens the tab, scrolls to the message, flashes it, and opens the tab's Find bar on your query.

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

`Esc` clears the search box, and a second `Esc` closes Search. The window remembers its size. Drag the inner edge of the filter column or the preview to resize it; each remembers its width, and a double-click on the edge restores the default.

## What it searches

- Every visible AI tab of every agent, local, SSH and hosted (Federation) alike.
- Recently closed AI tabs that still hold their messages. Their results carry a **Closed** badge, and opening one reopens the tab first.

It does not search hidden consult tabs (the conversations agents hold with each other), switched-off Pianola agents, Cue runs, or group chats. After a restart, each tab keeps its last 100 messages in memory, so older messages of a long tab are not searched.

## Filters

The rail on the left groups the results by **Groups**, **Agents**, **Provider**, **Host**, **Who said it** (You, Agent, Thinking, Tool, Error) and **When** (Today, Past 7 days, Past 30 days, Older). Each number is how many results that choice would show.

Click a row to show only that value. Click it again to exclude it, and a third time to clear it. Choices in one group add up (Alpha or Beta), and groups narrow each other (Alpha, and only your own messages). **Clear all filters** resets the rail.

## Results and actions

Results list newest first, with the agent, the tab, who said it and when. The pane on the right shows the whole message, rendered as markdown the way the chat shows it, with every match marked.

A very broad query is capped. Search then shows the 500 newest results, and the count reads like `500 of 5000+ messages`. Narrow the query or the filters to reach older messages.

| Key                            | Action                     |
| ------------------------------ | -------------------------- |
| `Up` / `Down`, `PgUp` / `PgDn` | Move through results       |
| `Enter` or double-click        | Jump to the message        |
| `Cmd+Enter` or right-click     | Open the actions menu      |
| `Opt+Cmd+R`                    | Toggle regular expressions |
| `Opt+Cmd+C`                    | Toggle match case          |

![After Enter: Maestro switched to the other agent, opened the tab, scrolled to the message and opened Find on the query](./screenshots/recall-jump.png)

The actions menu has four items: **Jump to message**, **Copy message**, **Copy session ID** (the provider's session id, when the tab has one) and **Copy deep link** (`maestro://session/<agent>/tab/<tab>`).

## From the command line

Agents and scripts reach the same search through `maestro-cli`. The desktop app must be running.

```bash
maestro-cli search "deploy failed" --json
maestro-cli search "timeout|ETIMEDOUT" --regex --agent Backend --limit 20
maestro-cli search "migration" --filter group=Work --filter when=week --exclude speaker=tool
maestro-cli search open <agentId> <tabId> <messageId> --query "deploy failed"
```

`maestro-cli search "<text>"` is short for `maestro-cli search search "<text>"`, and `maestro-cli recall` is an alias of `maestro-cli search`. A search prints one line per hit with the ids `search open` takes. `--filter` and `--exclude` set the rail from the command line: each takes `dimension=value`, where the dimension is `group`, `provider`, `host`, `speaker` or `when`, and the value is a name the rail shows or its id (case does not matter). `--agent` covers the Agents group. `--regex` and `--case-sensitive` match the window's toggles, and `--limit` sets the most hits to print (default 50, at most 500). `search open` moves the desktop view to that message, the same as pressing `Enter` in the window.
