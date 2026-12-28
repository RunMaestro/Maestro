---
title: Agent Modals
description: Reports and forms your agents build and put on your screen, in one frame that always says an agent made them.
icon: window-maximize
---

An agent can show you more than text. With `maestro-cli modal` it builds a window for the moment: a report with charts and tables, or a form with choices, sliders, and a live preview. You read it or answer it, and it is out of the way. You can bring it back for a day. The modal itself is never saved to disk. An answer sent back to a tab becomes a message in that conversation.

![A release check report built by an agent, under the AGENT-MADE banner](./screenshots/agent-modal-report.png)

Ask for one in plain words: "show me that as a report", "give me a form for the options", "let me tune it with sliders".

## You always know an agent made it

Maestro draws the frame, and the agent cannot change it. Every agent modal has:

- A thick accent border and a striped banner that reads **AGENT-MADE** and names the agent that built it.
- **Set aside**, which hides the modal and keeps what you entered.
- An `ESC` pill. `Escape` closes the modal. If you entered something, it asks before it throws your answers away.

<Warning>
An agent modal is not a Maestro screen. Do not enter passwords or keys in one.
</Warning>

## When it comes up

A modal never covers another modal, and it never comes up by itself while you type or dictate in Maestro. If one has to wait, a notice stays on screen until you open the modal or dismiss the notice. A dismissed notice does not close the modal: it still waits.

A modal you set aside, or whose notice you dismissed, raises no more notices. It stays in the count beside the robot icon in the Left Bar.

## Bring one back

**Agent Modals** lists every modal that is waiting or set aside, then the ones that ended in the last day: dismissed, answered, read, or closed by the agent. Pick one with the arrow keys and `Enter`, or click it. Open the list from:

- Quick Actions (`Cmd+K` / `Ctrl+K`): **Agent Modals**
- The robot icon at the top of the Left Bar, open or collapsed. It shows a count while a modal waits.
- The hamburger menu: **Agent Modals**, with the same count
- A shortcut: **Agent Modals** is unassigned by default. Bind it in **Settings** -> **Shortcuts**.
- `maestro-cli open agent-modals`

A form you answered comes back with your answers in it. Close it, and the first answer stands. Send it again, and the agent gets a message that your answer changed. A form you dismissed comes back empty, and an HTML page starts over. The list is empty after Maestro restarts.

## Send an answer

![A form with three choices, a slider, and a switch, built by an agent](./screenshots/agent-modal-form.png)

`Cmd+Enter` / `Ctrl+Enter` sends a form. Your answer goes back to the tab that asked, as a message, unless the agent is waiting for it.

## Two kinds of content

|          | Blocks                                                        | HTML                                                              |
| -------- | ------------------------------------------------------------- | ----------------------------------------------------------------- |
| What     | A JSON list of stats, charts, tables, steps, tabs, and fields | A page the agent writes, for something that reacts as you use it  |
| Drawn by | Maestro, in your theme                                        | A sandboxed frame with your theme's colors and a small script API |
| Limits   | Fixed vocabulary                                              | No network, no storage, and no access to Maestro                  |

## From the command line

```bash
maestro-cli modal open release-check --title "Release check" --body-file ./report.json
maestro-cli modal open pick-db --title "Pick a database" --body-file ./form.json --wait --timeout 300
maestro-cli modal open tuner --title "Tune it" --html-file ./tuner.html --data '{"base": 2}' --size lg
maestro-cli modal update tuner --data '{"base": 5}'    # changes in place
maestro-cli modal result pick-db --json                # kept for a day
maestro-cli modal inspect tuner --output ./tuner.png   # a picture, and what the page logged
maestro-cli modal list --recent                        # the open ones, and those that ended in the last day
maestro-cli modal reopen release-check                 # bring an ended one back
maestro-cli modal close tuner
```

With `--wait` the command prints the answer and exits `0`. It exits `1` when the modal was dismissed or closed, and `5` when `--timeout` passed. There is no command that answers a modal, and only you can answer one made of blocks. The script in an HTML modal can send an answer by itself, so do not treat an answer from one as proof that you approved something.

The full vocabulary and the style guide agents follow are in one prompt. Read it with `maestro-cli prompts get _agent-modals`, or change it in **Settings** -> **Maestro Prompts**.
