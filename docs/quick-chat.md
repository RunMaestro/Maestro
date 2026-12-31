---
title: Quick Chat
description: Press a system-wide hotkey from any app to open a small floating chat with one of your agents.
icon: comment-dots
---

Quick Chat is a small floating window for a fast conversation with one agent. Press the hotkey from any app, type, read the answer, and press the hotkey again to put it away. You never switch to the main Maestro window.

The first message of a chat finds its tab. A message about something an open tab is already discussing goes to that tab, a message that picks up a conversation you closed last week reopens it, and a new subject starts a new tab. Messages after that continue in the same tab. You can also ask the next question before the last one is answered: it runs in parallel, and each answer appears under its own question. See [Asking several questions at once](#asking-several-questions-at-once). See [How a chat finds its tab](#how-a-chat-finds-its-tab).

![Quick Chat](./screenshots/quick-chat.png)

Quick Chat is an [Encore Feature](/encore-features), on by default. It ships as the first-party **Quick Chat** plugin.

## Opening and closing it

| Action                                       | How                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Open, focus, or close the window             | `Opt+Space` (macOS) / `Alt+Space` (Windows, Linux), from any app                                                                                                                                                                                                                                                                                                                                         |
| Open it from inside Maestro                  | **Open Quick Chat** in the command palette, **Quick Chat** in the Left Bar hamburger menu, or `maestro-cli open quick-chat`                                                                                                                                                                                                                                                                              |
| Close it                                     | `Esc`, `Cmd+W` / `Ctrl+W`, or the **X** in the window                                                                                                                                                                                                                                                                                                                                                    |
| Go back to Maestro                           | ``Cmd+` `` (macOS) moves between Quick Chat and the Maestro windows and leaves Quick Chat up, so you can switch back and forth. The hotkey that summons Maestro closes Quick Chat and brings the Maestro window forward                                                                                                                                                                                  |
| Start a new chat                             | `Cmd+N` / `Ctrl+N`, or the pencil in the window. Before you type anything, press it again to switch the first message between **Choose tab** and **New tab** (your Default Tab setting comes first); each press switches back. In Daily tab mode it alternates between today's chat and a new tab instead                                                                                                |
| Bring back an earlier chat                   | `Cmd+Y` / `Ctrl+Y`, or the History button. Type to filter (any word you sent matches), then `Enter`. The window switches to that chat's agent, its tab, and its messages. See [Recent chats](#recent-chats)                                                                                                                                                                                              |
| Switch agent                                 | Click the agent name at the top left, or `Cmd+O` / `Ctrl+O`. Type to filter, then `Enter`                                                                                                                                                                                                                                                                                                                |
| Choose the tab                               | Click the tab name beside the agent, or `Cmd+T` / `Ctrl+T`. Pick a tab, **New tab**, or **Any tab** (Maestro finds one). The chat continues where you send it                                                                                                                                                                                                                                            |
| Send                                         | `Enter` (`Shift+Enter` for a new line). You do not have to wait for a reply: the next message runs in parallel while the last is still being answered                                                                                                                                                                                                                                                    |
| Attach images                                | Paste them (`Cmd+V` / `Ctrl+V`), drop image files on the window, click the image button, or press `Cmd+A` / `Ctrl+A` to pick files. With text in the draft, `Cmd+A` selects it instead. Thumbnails sit above the draft: click one to view it, drag to reorder, **x** to remove. They go to the tab with the message, like images pasted into the main window. A message of images alone starts a new tab |
| Stop                                         | The square button, shown beside Send while anything is in motion. It stops the replies in progress and withdraws messages still waiting                                                                                                                                                                                                                                                                  |
| Open the tab a message went to               | Click the pill under the message                                                                                                                                                                                                                                                                                                                                                                         |
| Stop waiting on a busy tab                   | **Send to a new tab**, or **Steer** it into the running reply, shown under a message that is queued                                                                                                                                                                                                                                                                                                      |
| Disagree with the tab Maestro chose          | The thumbs-down beside the pill. The message is sent to a new tab instead, and the chat continues there                                                                                                                                                                                                                                                                                                  |
| Open the chat in Maestro                     | `Cmd+Shift+T` / `Ctrl+Shift+T`, or the arrow in the window. The chat becomes a visible tab and Maestro comes forward                                                                                                                                                                                                                                                                                     |
| View a diagram full screen                   | The expand button on a diagram or image. The window fills its screen until you press `Esc`                                                                                                                                                                                                                                                                                                               |
| Make the conversation text bigger or smaller | `Cmd+=` / `Cmd+-` (`Ctrl` on Windows and Linux), or the A buttons at the bottom left. `Cmd+0` resets. Maestro remembers the size across restarts, and `maestro-cli quick-chat font` sets it                                                                                                                                                                                                              |
| Jump to the latest message                   | Scroll up and an arrow appears at the bottom of the conversation. It lights up, with a count, when a reply arrives below you. Click it, or press `Cmd+Shift+J` / `Ctrl+Shift+J` (the same Jump to Bottom shortcut as the main window, so it follows your binding)                                                                                                                                        |
| Keep the chat as a tab                       | `Cmd+S` / `Ctrl+S`, or the bookmark in the window. Press again to make it temporary                                                                                                                                                                                                                                                                                                                      |
| Pin the window on top                        | `Cmd+P` / `Ctrl+P`, or the pin in the window. Press again to unpin                                                                                                                                                                                                                                                                                                                                       |
| Show the agent's thinking                    | `Cmd+Shift+K` / `Ctrl+Shift+K`. It steps through hidden, shown while the agent works (gone once the answer arrives), and kept above each answer. Remembered across restarts                                                                                                                                                                                                                              |
| Talk instead of typing                       | The microphone beside Send, when [A Cappella](./voice-mode) is on. Click (or `Cmd+M` / `Ctrl+M`) to start or end, hold to talk                                                                                                                                                                                                                                                                           |

The hotkey toggles: when the window is closed it opens; when it is open but behind another window it comes to the front; when it is in front it closes. Closing the window keeps the conversation, so the next press brings you back where you were.

The window shows on every desktop. It appears over a full-screen app only when you press the hotkey while that app is in front, and it leaves full-screen spaces again once you switch to another space, so a window left open does not follow you into every full-screen app. While the pin in the window is on (the default, toggled with `Cmd+P` / `Ctrl+P`), it floats above other apps. Turn the pin off and it behaves like an ordinary window: it falls behind whatever you click next, and the hotkey still brings it to the front. Maestro remembers the pin across restarts.

Drag the grip at the top of the window (or the header, once a conversation is showing) to move it, and drag an edge or corner to resize it. Maestro remembers the size and the spot across restarts. Until you move the window yourself, it opens centered on the screen under your pointer.

Before your first message the window is just the composer: it grows taller as your draft gets longer (up to a limit, then the draft scrolls), and you can drag only its width. Once a conversation is showing, you can make it taller or shorter too, and that height is kept for the next conversation. If the screen the window was on is no longer connected, it opens on your main screen instead.

### On your phone, over Remote Control

Quick Chat also opens in the browser: pick **Open Quick Chat** from the command palette, or **Quick Chat** from the menu. On a phone it fills the screen. It is the same chat as in the window on your computer, with the same settings, so a [daily tab](#daily-tab) you started at your desk continues on your phone. **Open in Maestro** shows the chat's tab in the browser and leaves the computer's screen alone. The hotkey, the pin, and the keyboard shortcuts belong to the window; the browser has none of them. Text size is kept per browser.

## How a chat finds its tab

Every message you send from Quick Chat runs in a real AI tab on the agent you chose. It uses that agent's provider, working directory, SSH remote, and permissions, exactly like a tab you type into yourself. The model and effort are Quick Chat's own (see [Settings](#settings)). Which tab is decided once, for the chat's first message. Every later message goes to that same tab, even one whose words would fit another tab better, because a follow-up belongs to the conversation it follows. The exception is a message sent while that tab is still answering (see [Asking several questions at once](#asking-several-questions-at-once)). A new chat (`Cmd+N` / `Ctrl+N`, or the pencil) is how you start a new subject; its first message finds a tab again. If you close the chat's tab, the next message finds one again too.

The tab name beside the agent at the top of the window shows where your next message goes. Until the chat has a tab it reads **Choose tab**, and Maestro finds one for the first message. Set **Default Tab** to **New tab** in the settings and it reads **New tab** instead: every chat starts in a new tab and nothing is searched. Set it to **Daily tab** and it reads today's tab name, such as **Quick Chat 2026-12-09** (see [Daily tab](#daily-tab)). To move the chat, click it (or press `Cmd+T` / `Ctrl+T`) and pick another of the agent's tabs, **New tab** to start fresh in a new one, **Today's tab** for the day's Quick Chat tab, **Yesterday's tab** to go back to the previous day's (shown when it is open or can be reopened), or **Any tab** to let Maestro find the one that fits the next message. The chat continues in whatever tab that message lands in. The picker opens on the row in effect, with **New tab** at the top: from **Any tab**, `Cmd+T`, `Up`, `Enter` is the fast way to a new tab. From the command line, `maestro-cli quick-chat tab` does the same (`status` lists the tab ids; `daily` picks today's tab, `yesterday` the previous day's).

### Daily tab

With **Default Tab** set to **Daily tab**, Quick Chat keeps one tab per day on the chat's agent, named `Quick Chat YYYY-MM-DD` with the local date. A chat with no tab to follow goes to today's tab. If that tab is open, the message goes there. If you closed it, Maestro reopens it instead of making a second one. Otherwise Maestro creates it. The day's tab is hidden, with no chip in the agent's tab bar, until you ask for it: press the bookmark (`Cmd+S` / `Ctrl+S`), open it from the window or from [Search](./search), or turn on **Keep new chats as tabs**. Hidden or not, starting a new chat never deletes it, and it keeps its date name.

Maestro checks the date only when you send a message (or when the window opens), never on a timer. When the chat is in an older day's tab:

- If that tab has had no activity for an hour or more, the message goes to today's tab without asking.
- If the conversation is still going, the window shows **New day.** with two buttons: **Start Quick Chat YYYY-MM-DD** moves the chat to today's tab, and **Keep going in YYYY-MM-DD** stays where you are. Keep going is the default: pressing `Enter` sends to the older tab. Once you choose, the chat does not ask again that day.

Picking a tab yourself always wins, and so does reopening a chat from the recent chats list: that chat keeps going in its own tab.

In this mode, new chat (`Cmd+N` / `Ctrl+N`, or the pencil) alternates between today's tab and a new tab. From a blank window it brings back today's latest chat. Press it again for a new chat that starts in a new tab, and again to go back to today's chat. When today's tab has no chat to bring back, it alternates between a blank chat for today's tab and a new tab. `maestro-cli quick-chat new` does the same.

![A Quick Chat message in the day's tab](./screenshots/quick-chat-daily-tab.png)

![The new-day banner](./screenshots/quick-chat-daily-banner.png)

While a tab is being chosen, the message shows **Searching tabs**. Then a pill under it names the tab it went to:

| Pill                  | What happened                                                                                                              |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| An open tab's name    | The message continued a conversation one of the agent's open tabs already holds                                            |
| A reopened tab's name | The message continued a conversation you closed in the last two weeks. Maestro reopened it, hidden unless the chat is kept |
| A new tab's name      | Nothing fit, so the message started a new tab. The tab is named from the message                                           |

Click a pill to open that tab in the main Maestro window.

For that first message, Maestro chooses in two steps. First it compares the words of your message with each candidate: the agent's open tabs, and the conversations in its [History](/history) from the last two weeks. A tab that clearly matches wins at once. A message that resembles nothing starts a new tab at once, as long as the chat has no conversation in progress. Everything else is a close call, and goes to a small, fast model that reads a short list of candidates and picks one, for example when two tabs are about the same thing. Expect **Searching tabs** to show for a few seconds then. When that model is unavailable or too slow, the message starts a new tab.

The choice leans toward a new tab. A message sent into the wrong conversation becomes part of that conversation, and that cannot be undone. To start over with no conversation in progress, start a new chat (`Cmd+N` / `Ctrl+N`).

When Maestro picks the wrong tab, click the thumbs-down beside the pill. A reply still being written there stops, the message is sent again in a new tab, and the chat continues in that new tab. What already reached the old tab stays in it. From the command line, `maestro-cli quick-chat new-tab <message-id>` does the same.

### Asking several questions at once

Send as many messages as you like without waiting. A message sent while the chat is still answering runs in parallel, and its answer appears under its own question whichever finishes first. The pill under it reads **Answered in parallel** when you point at it.

The conversation still ends up in one tab:

- Each parallel question runs in a hidden tab of its own for as long as its answer takes. When that answer is done and the chat's tab is free, the question and its answer move into the chat's tab together, in the order you asked, and the hidden tab is deleted. With a [Daily tab](#daily-tab), the day's tab holds everything you asked that day.
- The parallel tab is told what the chat has said so far. It uses the same model, effort, and read-only mode as the chat's tab.
- The agent in the chat's tab is told about the answers that moved in, with the next message sent there, from Quick Chat or from the main window.

**Follow-ups wait for the answer they are about.** A message that names its own subject starts at once. One that may refer back to a question still being answered ("why is that?", "and for cameras?", or a question that shares a subject word with it) gets a quick check by a light model first. If it is about an unfinished answer, it waits for that answer and shows **Queued**. If it is not, or the check gives no answer within 8 seconds, it runs in parallel. When Maestro holds a message you would rather run now, click **Send to a new tab**.

To make a message wait for the reply in progress, or to steer it into that reply, pick the chat's tab in the tab picker (`Cmd+T` / `Ctrl+T`) before you send. A slash command always waits, because it acts on the conversation it is typed into.

Parallel questions apply when the chat is in a tab Quick Chat made or reopened, the day's tab included. When the chat is in one of your own tabs, a message sent mid-reply waits there, as described next.

On an agent [hosted](/federation) by another computer, that computer owns the transcript, so parallel answers stay in their own tabs. The chat's agent is still told about them.

### When the tab is busy

A tab answers one message at a time. When Maestro finds a tab for a message, it skips the agent's tabs that are in the middle of a reply, so a message that matches a busy tab starts a new tab instead of waiting behind it. A message you sent to a busy tab yourself, or a follow-up in one of your own tabs sent before the last answer finished, waits in the agent's queue and shows **Queued** under it. It runs when that tab is free.

If you would rather not wait, click **Send to a new tab** next to **Queued**. The message leaves the queue and runs in a new tab now. If it was waiting in one of your own tabs, the chat moves with it: your next message goes to that new tab. If it was waiting in a Quick Chat tab, it runs in parallel and the chat stays where it is. The same thing from the command line is `maestro-cli quick-chat new-tab`.

When the running reply can take input, a **Steer** button shows beside **Queued** too. It hands the message to the reply in progress, so the agent can change course now instead of answering it afterwards. It is the same steer as the queue card's [Steer](./general-usage#steer) button in the main window, offered under the same conditions, and the message never sends twice: if the agent does not take it, it goes back to **Queued**. From the command line, `maestro-cli quick-chat steer [message-id]` does the same, and `status` marks a queued message that can be steered.

A message waits only for its own tab, never for the agent's other tabs. This is true whatever **Forced Parallel Execution** is set to: that setting governs **Force Send** in the main window, and Quick Chat has always run beside whatever else the agent is doing.

<Warning>
Two replies running at once on one agent share its working directory. If both edit files, they can step on each other. Quick questions are safe. For two tasks that both change code, let the first finish, or use agents in separate worktrees.
</Warning>

### Tabs Quick Chat creates

A chat has one of two modes, and you can flip between them at any time with the bookmark in the window or `Cmd+S` / `Ctrl+S`. Quick Chat never adds a tab to the tab bar unless you ask. The mode applies to the tabs the chat **creates**, and to a closed conversation it **reopens** for a message. A tab the agent already had open is yours: Quick Chat never hides or deletes it. The day's tab (see [Daily tab](#daily-tab)) is hidden or shown the same way, and is never deleted.

| Mode                | What happens to a tab the chat creates or reopens                                                                                                                                                   |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ephemeral (default) | The tab is hidden: no chip in the tab bar. When you start a new chat, the tab is deleted once any reply in progress has finished. Whether its turns write [History](/history) entries is a setting. |
| Kept (bookmark on)  | The tab is visible on the agent like any other and stays there after you start the next chat.                                                                                                       |

Only Stop stops a reply. Closing the window, starting a new chat, switching agents, or bringing back a recent chat never cuts off a message already sent: it goes through out of sight, and its reply lands in the recent chats (`Cmd+Y` / `Ctrl+Y`), where bringing the chat back shows it, live if it is still running.

An ephemeral chat that wrote History entries is still a conversation from the last two weeks, so a later message about the same subject can reopen it.

### Recent chats

Maestro remembers your last 30 chats on this computer. Click the History button (or press `Cmd+Y` / `Ctrl+Y`) to list them, newest first, with each chat's agent, its number of messages, and when it was last active. Type to filter: the agent's name, the tab's name, and every message you sent in a chat all match. Pick a chat to bring it back:

- The window switches to the chat's agent, and that agent becomes Quick Chat's agent, as switching agents does.
- The chat continues in its tab. When that tab is closed (an ephemeral chat's tab is deleted when you start the next chat), Maestro reopens the conversation. It comes back hidden unless the chat was kept.
- The messages come back with their replies. A reply shows what its tab holds now, or what it held when you last saw it if the tab is gone. Images are not kept in the list; they are in the tab with their message.

The chat in the window is saved to the list before the other one comes back, so nothing is lost by switching. If a chat's conversation cannot be reopened (its transcript is gone), the chat still comes back and your next message finds a tab the usual way. From the command line, `maestro-cli quick-chat history` lists the chats and `maestro-cli quick-chat recall <n>` brings one back.

A reply in a tab Quick Chat created never raises a completion toast in the main window: you are reading it in Quick Chat. The audio or spoken notification you configured still plays. A reply in one of your own tabs notifies the way that tab always does.

## Talking to it

With [A Cappella](./voice-mode) turned on, the composer has a microphone beside Send. It opens a voice session that is locked to this chat: what you say is sent as your message, word for word, and the reply is spoken as well as shown.

| Gesture | What it does                                                                            |
| ------- | --------------------------------------------------------------------------------------- |
| Click   | Starts the session with the microphone open. Click again to end it                      |
| Hold    | Push-to-talk: the microphone is open while you hold, and letting go sends what you said |

While a session is running, the microphone shows what it is doing (listening, working, speaking), and what it hears appears in the window as you speak. Spoken and typed messages land in the same conversation, so you can mix them.

When you stop talking, a 3-second countdown runs under your words before they are sent. Any sound you make (a word, a "hmm") holds the countdown, and it starts over once you are quiet, so you can pause to think without the sentence going early. **Send now**, or a send phrase, sends at once.

A spoken message is routed like a typed one: it continues the conversation it belongs to, or starts a new tab. When that tab is still answering an earlier message, the spoken one waits in the queue, and its reply is spoken once the tab answers it.

Three things differ from the voice session you start in the main window:

- **It stays here.** There is no Tab / Agent / Conductor switch, and the session does not follow the agent or tab you click in the main window. To talk somewhere else, end it and start a session there.
- **Nothing is routed.** Naming another agent is part of the message, not an instruction to send it elsewhere.
- **Closing the window ends it.** `Esc`, the **X**, the hotkey, and **Open as a tab** all put the window away, and the microphone closes with it. Switching agents or starting a new chat keeps the session: it follows the chat.

Starting a voice session from the main window while this one is running replaces it, since there is one microphone.

## Settings

Open **Settings -> Plugins**, select **Quick Chat**, and open its **Settings** tab.

- **Hotkey.** Click the button and press a new combo. Leave it blank to turn the hotkey off. If another app or Maestro hotkey already holds the combo, Maestro shows a warning and the hotkey stays off until you pick another one.
- **Agent.** The agent every new chat talks to. "The agent active in the main window" follows whatever agent you last selected. You can also switch agents from the window itself: click the agent name at the top left (or press `Cmd+O` / `Ctrl+O`), type a few letters of the agent's name, group, or provider, and press `Enter`. Switching starts a new chat on that agent and saves the choice; picking the agent you are already on keeps the chat. A chat in progress stays on its agent even if you change this setting.
- **Model and Effort.** How Quick Chat answers. **Fast** (the default) uses the provider's light model at its lowest effort, because Quick Chat is for quick questions: Haiku at low effort on Claude Code, for example. Where Maestro knows of no light model or effort for a provider, Fast is the agent's own. You can pick **The agent's own**, or any model and effort the provider offers. The choice is kept per provider and takes effect with your next message. It applies to the tabs Quick Chat makes, not to a tab of your own or a conversation it reopens, and a model you pick on a tab wins.
- **Default Tab.** Where a new chat's first message goes, and the next message after you close the chat's tab. **Choose tab** (the default) lets Maestro find the tab: an open tab already on the subject, a conversation you closed in the last two weeks, or a new tab when nothing fits. **New tab** always starts a new tab and skips the search, so the first message sends at once. **Daily tab** keeps one tab per day, named `Quick Chat YYYY-MM-DD` (see [Daily tab](#daily-tab)). Whichever you choose, later messages stay in the chat's tab, and you can still pick a tab, **New tab**, or **Any tab** for any one message from the window.
- **Keep new chats as tabs.** The default mode for a new chat. Off by default, so no Quick Chat tab shows in the tab bar until you ask for it. The day's tab follows this setting too, and is never deleted.
- **Record ephemeral chats in History.** On by default, so an ephemeral chat still leaves a History entry after its tab is gone. Kept chats follow your normal history setting.

![The Default Tab setting with Daily tab selected](./screenshots/quick-chat-daily-setting.png)

<Note>
On Windows, `Alt+Space` normally opens a window's system menu. While Quick Chat holds the combo, it opens Quick Chat instead. Pick a different hotkey if you rely on that menu.
</Note>

## From the command line

Every button in the window has a `maestro-cli quick-chat` verb that takes the same path:

```bash
maestro-cli quick-chat toggle              # exactly what the hotkey does
maestro-cli quick-chat show
maestro-cli quick-chat hide
maestro-cli quick-chat return            # close the window and bring Maestro forward (the show-Maestro hotkey)
maestro-cli quick-chat send "what does this error mean?"
maestro-cli quick-chat send "what is this?" --image ~/Desktop/shot.png   # attach images (PNG, JPG, GIF, WebP); put the message first
maestro-cli quick-chat status              # window, agent, mode, and each message with the tab it went to (--json for scripts)
maestro-cli quick-chat new                 # start a new chat (Daily tab mode: alternate today's chat and a new tab)
maestro-cli quick-chat keep                # keep the current chat as a tab ("keep off" makes it ephemeral)
maestro-cli quick-chat pin                 # float the window above other windows ("pin off" lets it fall behind)
maestro-cli quick-chat font in             # bigger conversation text: in, out, reset, or a size such as 120%
maestro-cli quick-chat thinking sticky     # show the agent's reasoning and keep it: off, on, sticky, or cycle
maestro-cli quick-chat tab new             # send the next message to a new tab (or a tab id, auto, or daily); the chat stays there
maestro-cli quick-chat agent <agent-id>    # switch agents and start a new chat
maestro-cli quick-chat reveal              # open the latest message's tab in Maestro
maestro-cli quick-chat reveal <message-id> # open the tab that message went to
maestro-cli quick-chat new-tab             # send the latest queued message to a new tab instead of waiting
maestro-cli quick-chat new-tab <message-id> # send that message to a new tab: queued, or routed to the wrong tab
maestro-cli quick-chat stop                # stop replies in progress and withdraw queued messages
maestro-cli quick-chat history             # the recent chats, numbered, newest first (--json for scripts)
maestro-cli quick-chat recall 2            # bring back a recent chat: its number in history, its id, or an id prefix
maestro-cli quick-chat bounds --x 200 --y 120 --width 640 --height 520   # move or resize, as dragging does
```

`send` returns as soon as the message is accepted, while a tab is still being found for it. `status` shows each message you sent with its id and where it went, for example `You [m7] (queued for open tab "CI Build")`, or `(running in new tab "Merkle trees" in parallel)` for one that did not wait. That id is what `reveal` and `new-tab` take.

The microphone has no `quick-chat` verb of its own because it is a voice session: `maestro-cli voice start --quick-chat` opens the window and starts one locked to the chat, `voice stop` ends it, and `voice status` reads it. `voice scope` is refused for it.

`bounds` takes any of the four flags (`--x` and `--y` together). `--height` is the conversation height, so before the first message it is remembered rather than applied. `quick-chat status` reports the current size and spot.

The settings live in `quickChatSettings` (`hotkey`, `agentId`, `defaultTab` (`auto`, `new`, or `daily`), `persistent`, `ephemeralHistory`, `models`, `efforts`), readable and writable with `maestro-cli settings get` / `settings set`. `models` and `efforts` hold one value per provider: `fast`, `agent` (the agent's own), or a value the provider offers, as in `maestro-cli settings set quickChatSettings.models.claude-code sonnet`. Turn the feature off or on with `maestro-cli encore disable quickChat` / `encore enable quickChat`.

## Turning it off

Disabling Quick Chat releases the hotkey and closes the window. Chats you kept as tabs stay on their agents.
