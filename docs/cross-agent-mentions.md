---
title: Cross-Agent Mentions
description: Consult another agent inline by typing @name in any chat. Maestro forwards your conversation and streams the reply straight back.
icon: at
---

Cross-Agent Mentions let you pull another agent into your current conversation without leaving it. Type `@` in any AI input, pick an agent, and Maestro forwards the relevant slice of your chat to that agent, runs it in the background, and streams its answer back inline - stamped with who replied.

It is the lightweight cousin of [Group Chat](./group-chat): no moderator, no shared room, no ceremony. Just a quick "what does the backend agent think about this?" from wherever you already are. Each mention buys you exactly one answer, and you stay the moderator: if the reply needs a follow-up, you write it. When you want an agent to run that back and forth for you instead, open a [Group Chat](./group-chat). For a side-by-side overview of both approaches, see [Agent Collaboration](./agent-collaboration).

## When to Use It

- **Second opinion** - "@Reviewer does this migration look safe?" without copy-pasting your thread into another agent.
- **Cross-project context** - Ask the agent that owns the backend repo a question while you work in the frontend one.
- **Specialist consult** - Route a security or performance question to the agent that has that codebase loaded.
- **Quick fan-out** - Mention several agents in one message (or pick a group, which inserts every member) and let them answer in parallel.

## Mentioning an Agent

1. In the AI input, type `@`. The mention picker opens with two categories: **Files** and **Agents** (agents and groups you can reach from this agent).
2. Keep typing to filter, or use the arrow keys. Pick an agent to insert an `@name` token, which renders as a chip.
3. Write your question as usual and send. The `@name` stays in your message so the consulted agent knows it was addressed.

The picker uses a **single `@` for everything**. Maestro tells files and agents apart by shape: a path-like body such as `@src/app.ts` or `@notes.md` is a file reference, while a bare word like `@codex` is matched against your live roster of agents and groups. A `@word` that names nothing stays plain text.

<Tip>
  You can also type the whole token by hand, or press `Tab` on a partly typed `@name` to complete it (a single match completes it immediately; multiple matches reopen the picker filtered to candidates). Matching is case-insensitive (`@Review-Bot` and `@review-bot` resolve to the same agent). If an agent's name has spaces, use hyphens (`@My-Project` for "My Project").
</Tip>

## What Happens When You Send

The consultation is **non-blocking and isolated**:

- Maestro forwards a window of your current tab's transcript plus your prompt to the target agent.
- The target runs as a **fresh, ephemeral process** - it is not injected into that agent's own live chat, so the consultation never pollutes the other agent's main conversation.
- The answer is still kept. Maestro writes it to a dedicated **consult tab** on the target agent, labeled with who asked and what the first question was about (`↩ YourAgent Export Timeout`), so the target has a durable record of what it was consulted about. That agent's History also logs a "Consulted by _YourAgent_" entry, so it remembers who reached out.
- **Continuity per thread.** Ask the same agent again from the **same tab** and Maestro resumes its consult session, so it carries forward your earlier consults from that thread. A mention from a different tab starts a fresh consult in its own tab.
- **One at a time per thread.** Consults that share a consult session run in the order they were asked, so a second one waits for the first to finish. Stop also ends the ones still waiting. Consults from different tabs still run in parallel. An agent that uses `maestro-cli ask` has one thread per agent it asks, whichever of its tabs asks, and the time a question waits counts toward its `--timeout`.
- Your chat is never blocked. A small pill at the top of the input shows in-flight consultations (each agent's name and elapsed seconds); click it to expand the list. Each agent in that list is itself a link: click it to jump straight to the consult tab working on your question, so you can watch the answer being written. Keep typing while you wait.
- **The consulted agent shows as busy.** While it is answering, its dot in the Left Bar pulses amber and reads "Answering a consult", the same way an agent working on its own turn does. It is only a status: the consult still raises no unread mark and no bell, so nothing is left for you to clear once the answer lands.
- When the target finishes, its reply streams back **inline into the chat you are already in**, attributed to the agent that answered.

Every consulted reply lands in a tinted bubble topped by an **attribution header**: the answering agent's name, its provider, and its session id. That header is what tells replies apart when several agents answer at once, and it does double duty as a jump control. Click the agent name (or the jump button on the right) to open that agent's consult tab in the Left Bar, where the full exchange is kept, so you can continue the thread in its own context; click the session id to copy it. While a reply is still streaming the header shows a spinner, and a consult that failed tints the header red.

Mention several agents in one message and each runs independently and concurrently, so a fan-out returns as fast as the slowest agent, not the sum of them.

### Stopping a consult

**Stop** ends the whole turn, consults included. A consultation is part of your agent's turn even though it runs as its own background process, so pressing Stop (or `Ctrl+C`) signals your agent _and_ every agent it fanned out to. Each one stops where it is: whatever it had already written is kept in its bubble, followed by a note that it was stopped. That is deliberately worded apart from a failure - a consult you stopped did not fail to answer you.

When your message was addressed **only** to other agents (it starts with `@name`), your own agent never goes busy, so the usual Stop on the thinking pill never appears. In that case the in-flight consultation pill carries the Stop button itself, so there is always exactly one Stop on screen while other agents are working for you.

### Mentions in a queued message wait their turn

If your agent is busy, the message you send is added to its [execution queue](./general-usage) instead of running right away - and the mention inside it waits with it. The consultation fires at the moment that queued message becomes your agent's turn, not when you pressed Enter.

That keeps the order you wrote in. A queued "finish the refactor, then have @Reviewer check it" reaches the reviewer after the refactor lands, with the transcript as it stands then, rather than pulling the reviewer into work that has not happened yet. Editing a queued message updates its pending consultation too, so adding or removing an `@name` before it runs does what you would expect. **Force Send** on a queued item runs the consultation immediately, along with the rest of that message.

This applies to a message addressed **only** to another agent too (one that starts with `@name`). Your agent does not answer it, but that is not the same as having nothing to wait for - if you lined work up first, the position of the message is the instruction, so it waits its turn like anything else. It is consulted immediately only when there is genuinely nothing ahead of it: no turn in flight, no queued items, no Auto Run.

### Who answers: your agent, the mentioned agents, or both

Whether your **current** agent also answers depends on where the mention sits:

- **Start the message with an `@agent` mention** (`@Backend does this look right?`) and the message is treated as addressed to the mentioned agent(s) only. Your current agent stays quiet; you still see your message in the chat as the anchor for the replies that stream back.
- **Put the mention later in the sentence** (`does this look right to @Backend?`) and your current agent answers too, with the consulted agent's reply arriving alongside it. Use this when you want both perspectives.

When your current agent answers too, it does not finish before the consult does. It starts right away and does its own share of the work while the mentioned agent thinks, but it is told to hold its final answer. A **WAITING FOR CONSULT** item sits at the top of the queue in the meantime. Nothing else you send to that tab can run ahead of it. Once every mentioned agent has replied, Maestro sends the replies to your agent word for word, and your agent writes its final answer with both sets of findings in hand. If a mentioned agent fails, your agent is told why and finishes anyway. If you press **Stop**, the wait is dropped.

### First, at the same time, or after: say it in plain words

When both agents work on a message, your wording decides the order. You do not need special syntax. Maestro reads the words around the mention:

| You write something like                                                                                                                                | What happens                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `what does @Backend think about this too?`                                                                                                              | **Parallel.** Both start now, and your agent waits for the reply before it finishes (see above).                                                                                                                  |
| `check with @Backend first, then write the migration`, `based on what @Backend says, update the schema`, `ask @Backend about the schema, then write it` | **Consult first.** The mentioned agent answers first. Your agent does not start until the reply is in, and then gets the reply and your message together.                                                         |
| `research MNQ and feed whatever we learn over to @Kensho`, `fix it, then send the results to @Docs`, `let @PM know`                                     | **Hand-off.** Your agent does the work first. When its turn ends, its final answer and your message go to the mentioned agent. That agent's reply shows up in your chat, and your agent is not sent another turn. |

A strip above the message box shows which of these Maestro picked before you press Enter. If it guessed wrong, you have two fixes. Click the mode name on the left of the strip (for example **Parallel**) and pick another mode for this message only; **Auto** goes back to the wording. Or change the wording: click **reword to change** for sample phrasings of each mode. Words like "first" or "based on what @agent says" mean consult first. "Then send it to @agent" or "let @agent know" means a hand-off. Leave both out and the two agents run in parallel. A message has one order. If two mentions disagree ("ask @A first, then send it to @B"), consult first wins, so both agents are consulted before your agent starts.

A hand-off goes out only when your agent's turn ends cleanly. If you press **Stop**, or the turn fails, nothing is sent, and a note in the chat says so. The same wording works from `maestro-cli dispatch`, because the CLI and the message box use the same routing rules.

A leading `@file` reference (`@src/app.ts what does this do?`) is a question for your current agent about that file, so it does not count as addressing another agent.

<Note>
  Consulted agents run wherever they are configured, including [SSH remotes](./ssh-remote-execution) and their own model or token-mode settings. Terminal-only agents cannot be mentioned, and an agent cannot mention itself.
</Note>

<Note>
  A mentioned agent is told your **working directory** and may **read** files there to answer with real context. By default a mention is a **consult**: read-only, so the agent will not write or modify files, and if changes are needed it describes them in its reply so you can apply them yourself. To turn mentions into **delegations**, where the agent applies changes directly, switch **Consult or Delegate** to **Read/Write** under **Settings > Automation > Cross-Agent Mentions**. Leave it on Read-Only (the default and safest choice) unless you trust the mentioned agent to edit its workspace unattended.

A **hand-off** has its own switch, **Hand-offs**, in the same section, and it defaults to **Read/Write**: the point of "feed what we learn to @Kensho" is usually that Kensho saves it. The receiving agent may change files in its own workspace, and may read the sending agent's directory but is told not to change it. A hand-off forwards another agent's output, which can include text from the web, so set **Hand-offs** to **Read-Only** if you would rather the receiving agent only reply.
</Note>

## Controlling How Much Context You Share

By default Maestro forwards your **entire current transcript** so the other agent has the full picture. When that is more than you want to share, add a natural-language hint to your message and Maestro narrows the slice automatically:

| You write...                                          | Maestro forwards...                            |
| ----------------------------------------------------- | ---------------------------------------------- |
| _(nothing)_                                           | The full transcript (default)                  |
| "the **last 5 messages**"                             | The last 5 conversational messages             |
| "the **last 3 turns**" / "the **last 2 exchanges**"   | The last 3 user + assistant turns              |
| "**share the last 10**"                               | The last 10 messages                           |
| "look at **this thread**", "the **most recent** part" | A small recent window (about the last 5 turns) |

An explicit count always wins over a softer hint, and the hint is read from your prose only - the `@name` token itself is ignored when Maestro decides the window.

<Tip>
  Example: `@Backend given the last 3 messages, is our retry logic still correct?` sends only the tail of the conversation, not the whole thing.
</Tip>

## Mentioning a Group

Pick a [group](./general-usage) from the picker (`@Backend-Team`) to consult every agent in it at once. The row shows the member count, and accepting it inserts **each member's own `@name`**, not the group's name - so you can see exactly who you are about to ask and drop anyone you did not mean to include before sending. Each member then runs as an independent consultation, and an agent named twice (say, once on its own and once through a group it belongs to) is still consulted only once.

Groups sort above individual agents in the picker, so a name that matches both surfaces the group first.

<Warning>
  A group name is only shorthand **in the picker**. It is not a target, so typing `@Backend-Team` by hand and sending it consults nobody - the token stays plain text like any other unrecognized `@word`, and the picker will not chip it. Pick the group from the list instead and send the member names it inserts.

This is deliberate. When an agent and a group share a name, a hand-typed token cannot tell you which one it resolved to, and the group used to win - so picking the single agent you could see quietly fanned your message out to five.
</Warning>

## When an agent asks on its own

The consult above is something you type. An agent that decides mid-task it needs another
agent's knowledge reaches the same machinery through the CLI:

```bash
maestro-cli ask "Substrate PedTome" "How does your /GUID + password gate work?" \
  --from <its own agent id>
```

Everything on this page still applies: a hidden consult tab on the target, read-only by
default, continuity across repeat asks, a History entry naming who asked. Two differences,
both because the caller is an agent rather than you:

- **The answer goes back to the agent**, printed on stdout as its tool result, instead of
  into a chat bubble. Your agent then tells you what it learned in its own words.
- **The question stands alone.** No transcript is forwarded unless the agent passes
  `--with-context`, so the target starts from a genuinely fresh context.

`maestro-cli dispatch` is the other verb, and it is not a substitute. Dispatch hands over
**work**, and the prompt lands in a real tab - which means it appears in the middle of
whatever conversation you have open with that agent. Asking a question that way interrupts
you and sends the answer to the screen rather than to the agent that needed it.

### You do not have to type `@`

The `@` picker is how you address an agent **precisely**, not the only phrasing your agent
acts on. "What does the reviewer think of this?" or "let the docs agent know we shipped it"
is a routable instruction on its own: your agent resolves the name against its roster and
picks the verb from what you asked for, consulting with `ask` when you want an answer back
and handing work over with `dispatch` when you do not.

Reach for the picker when the name is ambiguous. Where a plain-language reference fits
several agents or none, your agent names its best guess and asks rather than fanning your
message out, so an `@name` chip is the faster way to say exactly who you meant.

## Cross-Agent Mentions vs Group Chat

Both let you reach other agents, but the difference is not the syntax. It is **who moderates**.

A mention is a **single-turn consult**. The agent you mention answers your question once and stops. It does not reply to another agent, ask a follow-up, or carry the thread forward on its own. If the answer opens a new question, you write the next message. You are the moderator, and every round of the discussion costs you a turn at the keyboard. Mentions will never produce a multi-turn collaboration between agents, by design.

A [Group Chat](./group-chat) **delegates the moderating to an agent**. You appoint a moderator, hand it the question, and it keeps working without you: routing to the right agents, reading what comes back, pushing again when an answer is thin, and going around as many rounds as the question needs before it returns to you with a synthesis. That is the whole reason to open one.

|                        | Cross-Agent Mentions                                | [Group Chat](./group-chat)                           |
| ---------------------- | --------------------------------------------------- | ---------------------------------------------------- |
| **Who moderates**      | You                                                 | An agent you appoint                                 |
| **Rounds per message** | Exactly one                                         | As many as the moderator decides it needs            |
| **Where it happens**   | Inline, in your existing chat                       | A dedicated group conversation                       |
| **The other agents**   | Answer in their own consult tab, resumed per thread | Persistent participants the moderator can re-consult |
| **Best for**           | A quick answer or a parallel fan-out                | Work that takes several rounds of back and forth     |

Reach for a mention when you just need an answer. Open a Group Chat when you want someone other than you to keep the agents working together.
