---
title: Studio
description: A calmer, conversation-first main window - a quiet Left Bar, a centered transcript, and a floating composer.
icon: window-maximize
---

Studio is an alternative look for Maestro's main window, built for long sessions of reading and steering agents. It puts the conversation first and lets the chrome around it step back. It changes how the window looks, never what it does: every panel, shortcut, setting, and command works the same, and your theme still supplies every color.

Studio is an [Encore Feature](/encore-features), off by default. It ships as the first-party **Studio** plugin.

## Turning it on

Open **Settings -> Plugins**, find **Studio**, and enable it. Or, from a shell:

```bash
maestro-cli encore enable studio
```

The window restyles the moment you turn it on, and turning it off (`maestro-cli encore disable studio`) restores the classic look at once. Studio stores nothing of its own, so there is nothing to clean up.

## What changes

| Area          | Classic                                                            | Studio                                                                                                                                                                                  |
| ------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Transcript    | Every message in a bordered card, with a clock column beside it    | One centered reading column at a slightly smaller size. Agent replies are plain text, your messages are quiet bubbles on the right, and timestamps appear when you hover a message      |
| Headings      | Each heading level in its own theme color                          | One text color; size and weight carry the hierarchy                                                                                                                                     |
| Tool calls    | One card per call                                                  | Two or more calls in a row fold into one line ("Used 3 tools · Read, Grep, Edit"); click it to see each call. A call that is still running stays visible as a card                      |
| Thinking      | A tinted card                                                      | A quiet aside with a thin rule                                                                                                                                                          |
| Busy state    | A floating pill above the composer                                 | A tab on the composer's top edge: agent, Thinking, timer, and a neutral Stop                                                                                                            |
| Composer      | A box with the Send and notification buttons in a column beside it | A rounded card in the transcript's column with Send in its corner. Prompt Composer, Attach Image, History, Thinking, and Enter-to-send live in its **+** menu                           |
| Pickers       | Model and effort in colored pills                                  | Neutral pills with a chevron. The permission mode keeps its color when it is Read-only (it is a safety signal)                                                                          |
| Queue         | A full-width strip with per-tab chips, and the queue in the log    | A "7 items queued" tab on the composer that opens the queue browser                                                                                                                     |
| New tab       | An empty transcript                                                | A short greeting ("What should we build in Development?") with the composer under it; the Right Bar waits until the first message                                                       |
| Left Bar      | Two lines per agent, badges and the bookmark always shown          | One line per agent with when it last moved; the active agent adds the tab it is on. On hover, the badges and the bookmark take the date's place                                         |
| Status dot    | Green for every ready agent                                        | Ready agents show no dot; busy agents spin, unread shows one accent dot, waiting and error keep their color                                                                             |
| Header & tabs | Separate bars, folder-style tabs with shortcut numbers             | One block of chrome with pill tabs; the `Ctrl+1`..`Ctrl+9` numbers appear as small corner badges while you hover the strip. Context use is labelled; spend lives on the Usage Dashboard |
| Right Bar     | Open beside the conversation                                       | Folds away when you turn Studio on and in windows under 1280px wide. Reopening it is respected, and turning Studio off hands it back                                                    |
| Git Diff      | A dimmed modal in the middle of the window                         | A pane docked to the right edge; the conversation reflows beside it                                                                                                                     |

The notification bell beside Send is hidden in Studio; notification settings stay in **Settings -> Notifications**, and the Left Bar footer keeps its bell. The tab strip's unread filter (`Ctrl+U`) shows only while it is on. **New Group** and **New Chat** shrink to a `+` with a tooltip so a section label never wraps around them.

In windows under 1200px wide the Left Bar narrows (your saved width is untouched) and drops the dates.

## Where it applies

Studio restyles the desktop main window and the browser build at desktop widths. A phone keeps its own composer layout. Modals other than Git Diff, the Usage Dashboard, Group Chat, and the other full-window surfaces keep their usual look.
