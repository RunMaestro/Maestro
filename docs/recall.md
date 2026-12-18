---
title: Recall
description: Search every agent's conversations at once and jump straight to the message. Off by default.
icon: magnifying-glass
---

Recall is one search box over the conversations of every agent you have. Type a word, a phrase or a regular expression, narrow the results with filters, and press `Enter` to land on that exact message: Maestro switches to the agent, opens the tab, scrolls to the message, flashes it, and opens the tab's Find bar on your query.

It is an Encore Feature and starts **off**. Turn it on from **Settings > Plugins > Recall**, or with `maestro-cli encore enable recall`. While it is off, nothing of it shows: no shortcut, no menu row, no palette entry.

![Recall searching two agents, with the facet rail on the left and the full message on the right](./screenshots/recall-search.png)

## Open it

| Way in          | How                                                                 |
| --------------- | ------------------------------------------------------------------- |
| Shortcut        | `Opt+Cmd+Shift+A` (macOS) or `Alt+Ctrl+Shift+A` (Windows and Linux) |
| Command palette | `Cmd+K`, then **Recall: Search All Agents**                         |
| Menu            | The hamburger menu, then **Recall**                                 |
| Tab bar         | The magnifying glass, then **Search Messages (all agents)**         |
| CLI             | `maestro-cli open recall`                                           |

`Esc` clears the search box, and a second `Esc` closes Recall. The window remembers its size. Drag the inner edge of the filter column or the preview to resize it; each remembers its width, and a double-click on the edge restores the default.

## What it searches

- Every visible AI tab of every agent, local, SSH and hosted (Federation) alike.
- Recently closed AI tabs that still hold their messages. Their results carry a **Closed** badge, and opening one reopens the tab first.

It does not search hidden consult tabs (the conversations agents hold with each other), switched-off Pianola agents, Cue runs, or group chats. After a restart, each tab keeps its last 100 messages in memory, so older messages of a long tab are not searched.

## Filters

The rail on the left groups the results by **Groups**, **Agents**, **Provider**, **Host**, **Who said it** (You, Agent, Thinking, Tool, Error) and **When** (Today, Past 7 days, Past 30 days, Older). Each number is how many results that choice would show.

Click a row to show only that value. Click it again to exclude it, and a third time to clear it. Choices in one group add up (Alpha or Beta), and groups narrow each other (Alpha, and only your own messages). **Clear all filters** resets the rail.

## Results and actions

Results list newest first, with the agent, the tab, who said it and when. The pane on the right shows the whole message, rendered as markdown the way the chat shows it, with every match marked.

A very broad query is capped. Recall then shows the 500 newest results, and the count reads like `500 of 5000+ messages`. Narrow the query or the filters to reach older messages.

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

Agents and scripts reach the same search through `maestro-cli`. The desktop app must be running, and Recall must be on.

```bash
maestro-cli recall search "deploy failed" --json
maestro-cli recall search "timeout|ETIMEDOUT" --regex --agent Backend --limit 20
maestro-cli recall search "migration" --filter group=Work --filter when=week --exclude speaker=tool
maestro-cli recall open <agentId> <tabId> <messageId> --query "deploy failed"
```

`recall search` prints one line per hit with the ids `recall open` takes. `--filter` and `--exclude` set the rail from the command line: each takes `dimension=value`, where the dimension is `group`, `provider`, `host`, `speaker` or `when`, and the value is a name the rail shows or its id (case does not matter). `--agent` covers the Agents group. `--regex` and `--case-sensitive` match the window's toggles, and `--limit` sets the most hits to print (default 50, at most 500). `recall open` moves the desktop view to that message, the same as pressing `Enter` in the window.
