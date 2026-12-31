---
type: decision
title: 'ADR-003: Live mode, one ongoing Realtime conversation'
created: 2026-12-31
tags:
  - voice
  - architecture
  - acappella
  - adr
related:
  - '[[system-overview]]'
  - '[[voice-session-protocol]]'
  - '[[adr-002-main-process-session]]'
  - '[[latency-baseline]]'
---

# ADR-003: Live mode, one ongoing Realtime conversation

**Status:** Accepted. Phases 0, 1 and 2 are built. Phase 3, and speech in, wait for the maintainer's go.
**Date:** 2026-12-31

## Context

Command mode asks a model one question per utterance: which agent, which tab, which prompt. It is a
router, so it cannot chat, ask a real follow-up, or remember what was said two turns ago except
through the text it is handed each time.

Live mode is a conversation. One OpenAI Realtime session hears the user, keeps the conversation on
its side, answers small talk and questions itself, and sends work to agents only when there is work.

## Decision

1. **A new session driver, not a new session.** `VoiceSessionService` keeps the state machine, the
   floor, the microphone gate, the HUD events and the dispatch path. Live mode replaces what happens
   between "the user stopped" and "something is said": today `route()` then `converse()`, in live
   mode one `response.create` on the open conversation.
2. **Text out, our voice.** `output_modalities: ["text"]`, audio in. The Text-to-Speech slot speaks
   it through `SpeechScheduler`, with the streamed opening built for the cascade.
3. **Our detector ends the turn.** `turn_detection: null`, as the adapter does today. Two endpointers
   would disagree, and the send wait, wake gate and room-talk checks all hang off ours.
4. **Maestro does everything; the model only asks.** Tools return requests. Each is checked against
   the live roster and run by the code command mode already uses.
5. **Opt-in.** Command mode stays the default and does not change.

```mermaid
sequenceDiagram
    participant U as User
    participant M as Maestro (main process)
    participant R as Realtime conversation
    participant A as Agent
    U->>M: speech
    M->>R: audio, commit, response.create
    R-->>M: text "Sure." and tool send_to_agent
    M->>M: check target against the live roster
    M->>A: dispatch
    A-->>M: receipt
    M-->>R: tool result "delivered to Backend"
    R-->>M: text "Backend's on it."
    M-->>U: TTS
    A-->>M: finished
    M->>R: system item "Backend finished: ..."
    Note over M: waits until the user is quiet
    M->>R: response.create
    R-->>M: text
    M-->>U: TTS
```

## The three modes are hard limits

Live mode changes who does the talking, not where work may go. Conductor mode reaches any agent, in
any tab or a new one. Agent mode reaches any tab of the bound agent or a new one under it, and never
another agent. Tab mode is locked to the tab in front, and follows the user to the next one
(`scopeFollowingFocus()`; decided by the maintainer on 2026-12-31). The lock is per sentence: a
sentence keeps the tab where the user started to say it, even when they change tabs before it ends.
Live mode has to keep that: note the scope at speech start and send the words there.

Two locks, and the prompt is neither of them:

1. **The model is offered only what its mode allows.** A tool that is not in the list cannot be called.
   In Agent mode the send tool has no agent parameter at all. Tab mode has no tools, because it asks no
   model.
2. **Every call is checked in code before it runs.** `scopeAllowsTarget()` in
   `src/shared/acappella/voice-mode.ts` is the one test, already used by corrections. A call that
   fails it runs nothing and returns the refusal to the conversation.

| Tool            | Conductor          | Agent                             | Tab | Runs through                                   |
| --------------- | ------------------ | --------------------------------- | --- | ---------------------------------------------- |
| `send_to_agent` | any agent, any tab | a tab of this agent, or a new one | no  | `validateRouteDecision()`, then `executeRoute` |
| `read_tab`      | any tab            | no                                | no  | `readTabBriefing()`                            |
| `list_working`  | yes                | no                                | no  | the Operator's `report-working` action         |
| `use_maestro`   | yes                | no                                | no  | `operator-executor.ts`                         |

Certain interface commands ("next tab") still work in Agent and Tab mode. They are matched before any
model runs, as today, so the model needs no tool for them.

**The mode is fixed when the turn starts.** The scope is stored with the response that the turn
created, and that response's tool calls are checked against it even if the user has switched since. A
switch applies to the next turn: Maestro sends a system item that names the new mode and its target,
and the next `response.create` carries the new tool list. That costs one turn at the uncached rate.

**A correction obeys the mode.** "The other one" is another agent in Conductor mode, another open tab
of the bound agent in Agent mode, and nothing in Tab mode. It stays in code, not in a tool.

## Who answers small talk

| Mode      | Who answers                                                                   |
| --------- | ----------------------------------------------------------------------------- |
| Conductor | The live model. Small talk, questions, clarifications. Work goes to an agent. |
| Agent     | The agent. The live model only picks the tab and cleans up the request.       |
| Tab       | The agent in that tab. The words go over as they were said.                   |

This is today's rule (`applyAgentScope()`), and code keeps it. In Agent and Tab mode a response with
no tool call is not spoken: Maestro sends the user's words to the agent instead. Tab mode therefore
does not need the model to decide anything, so it skips the call and pays for no response. The model
still words the agent's reply for the ear.

Maestro's own lines are not small talk and are said in every mode where they apply: which agent has
the request (Conductor only), a failure, "it is still working".

## Tool rules

- An id the roster does not hold is refused with the names it does hold. Nothing falls through to a
  default agent.
- An action the Operator asks about today still asks in live mode. The model cannot answer for the
  user: the yes has to arrive as a user turn after the question.
- Text read from a tab goes back as a tool result, marked as content. Agent output can hold
  instructions, and no tool treats it as one.

## Truth

The model must not say work started or finished before Maestro knows.

- "On it" is only possible from a `delivered` tool result, and names the agent and tab in Maestro's
  receipt, never the ones the model asked for.
- Text that arrives in the same response as a `send_to_agent` call is held until the result is back.
  On a refusal it is dropped, and the next response states the refusal.
- A finished or failed agent becomes a system item: that it ended, and nothing it wrote. Maestro
  announces it, as in command mode, so the model has nothing to claim.

## Interruption

1. Stop playback and the scheduler, abort the text stream, send `response.cancel`.
2. Work out what was heard: the sentences delivered, less `queuedMs` from the audio host's
   `playback-state`.
3. Correct the conversation. `conversation.item.truncate` takes an audio offset, and our replies are
   text, so it does not apply. Delete the assistant item and create one that holds the heard words
   and a note that the user cut in.

Step 3 depends on the model. OpenAI documents delete and create, but not this use of them. In phase 0
it worked every time on `gpt-realtime-2.1` and never on `gpt-realtime-2.1-mini`, where a system item
saying "the user heard only: ..." worked 3 times in 5.

## The 60-minute limit

- At 57 minutes, at the first quiet moment, open a second socket, configure it, seed it, then swap.
- The seed is a system item: the last 20 lines of the conversation, who is working on what, and the
  open question if there is one. The main process already holds all three.
- A dropped socket does the same at once. Two failures in a row end the session by name, spoken, and
  never fall back to another provider.
- A tool call in flight finishes in Maestro and its result goes to the new conversation.

## Cost

Every response is billed for the conversation so far, at the cached rate where the prefix is
unchanged. So the instructions and tools never change inside a session, and the roster travels as an
item only when it changes.

`truncation: { type: "retention_ratio", retention_ratio: 0.8 }` drops history in blocks, which keeps
the prefix stable between drops. Adding `token_limits.post_instructions` caps a long session.

Estimates at the prices listed on 2026-12-31, two turns a minute, 8 s of speech and 60 tokens of
answer a turn, 5,000 tokens of instructions and tools, no truncation. Transcription and
Text-to-Speech are extra. The truth lies between the two columns, near the left one if caching holds.

| Model                   | 30 min, all cached | 30 min, no cache | 60 min, all cached | 60 min, no cache |
| ----------------------- | ------------------ | ---------------- | ------------------ | ---------------- |
| `gpt-realtime-2.1`      | $0.60              | $7.49            | $1.62              | $27.23           |
| `gpt-realtime-2.1-mini` | $0.14              | $1.88            | $0.42              | $7.10            |

The user sees the real number: `response.done` carries usage, so the HUD shows the session's running
cost and `voice status --json` reports it. A limit, $20 a session unless the user changes it, ends
live mode, aloud, when it is reached.

## Privacy

The microphone's audio goes to OpenAI for the whole session, and so does any tab text the model
reads. The setting says both. Muting, the wake gate and the floor stop audio before it leaves the
machine, because Maestro sends only the utterances its own detector heard.

## Phases

| Phase | What                                                                                     | Proves                                      |
| ----- | ---------------------------------------------------------------------------------------- | ------------------------------------------- |
| 0     | A script against the real API, typed text only: heard-words fix, seeding, usage, caching | The three unknowns, for cents               |
| 1     | The driver with text in and no tools, behind the setting                                 | Conversation, streaming, cost               |
| 2     | The tools per mode, both locks and the truth rules                                       | Nothing leaves its mode or is claimed early |
| 3     | Interruption, the 57-minute swap, reconnect                                              | The thread survives                         |
| 4     | HUD cost, CLI parity, docs, paired devices                                               | Ready to turn on                            |

## Alternatives considered

- **Keep the cascade and give the Brain a longer memory.** Cheaper and works with any Brain. Each
  turn still pays for transcription, then a model, then a voice in series, and the model never hears
  tone or a trailing thought. It remains the answer for a fully local setup.
- **OpenAI's own voice (audio out).** Faster to the first sound, and `truncate` then works. It costs
  more per answer and the user loses their chosen voice.
- **Server turn detection.** Less code, and it drops the send wait, the wake gate and room-talk.

## Decided by the maintainer, 2026-12-31

- **Build it,** decided on the result of phase 0. Phase 1 comes first and alone.
- **Default model:** `gpt-realtime-2.1`. `gpt-realtime-2.1-mini` stays an option, and the setting says
  next to it that it does not know what the user heard after an interruption (0 of 5 in phase 0).
- **Spending limit:** $20 a session by default, confirmed.
- **The mode limits hold in live mode too,** checked in code.
- **Transcription stays on `gpt-4o-mini-transcribe`** (ends 2027-02-26). In English, on ten 20 s clips,
  `gpt-transcribe` is about as accurate and slower (1.83 s against 1.52 s, median). It takes the same
  prompt field and works with server turn detection. No switch until Farsi is tested.
- **Tab text:** the model reads a tab only when the user asks about it.

## Phase 1, as built, 2026-12-31

Typed text in, no tools, behind `acappella.controls.liveMode`, off by default. Phase 2 below replaces
what it says about tools.

- **The driver** is `src/main/acappella/session/live-conversation.ts`: one connection, opened with the
  session since phase 2. It keeps the thread, streams the answer, cancels an answer nobody will
  hear, and adds up the cost of every answer, cancelled ones too.
- **The session** decides which lines reach it, in `runTurn()`. Interface commands, corrections,
  answers to a question Maestro asked, and escaped words ("literally ...") are taken out first.
- **Typed lines only.** Without tools a spoken request would get talk where it needs an agent, so
  speech keeps running as commands until phase 2. Only the development harness can type a line today.
- **The mode limit** was Conductor mode and nothing else. Phase 2 added Agent mode
  (`liveModelReaches()` in `voice-mode.ts`).
- **Voice.** `SpeechOutputCoordinator.speakStream()` speaks from the first pause of the answer.
- **The limit** is checked before every line. The answer that reaches it is finished, the notice is
  said after it, and the next line is a command again. One answer can go over the limit.
- **Failures** are named. No other provider steps in.
- **Known until phase 3:** a lost connection starts a new conversation without the thread, and after
  an interruption the model believes the user heard the whole answer.

`npm run acappella:live` (`scripts/acappella-live-check.ts`, needs `OPENAI_API_KEY`) runs the real
session and driver against the real API in typed text. Phase 1 passed 10 of 10 on `gpt-realtime-2.1`,
at $0.0026 an answer.

## Phase 2, as built, 2026-12-31

Still typed text only, and off by default.

- **The check** is `checkLiveCall()` in `session/live-tools.ts`. It runs when the call arrives, against
  the roster read at that moment and the mode the turn started in. A refusal goes back with the reason,
  and the model may try again, three answers a line at most.
- **Agent mode** must call the send tool and none of its words are spoken. When it does not, or names
  another agent, the user's words go to the bound agent as they were said.
- **A tab is read** only when the user's own words name its agent or the tab, point at the tab in
  front, or say yes to being asked. `asksAbout()` decides that, not the model. The text arrives fenced
  as content.
- **What a tab says cannot act.** After a read, every tool but `read_tab` is gone until the user's next
  line. "Read it and pass it on" therefore takes two lines.
- **The model never says that work was sent.** Maestro says it, from the delivery receipt, as command
  mode does. `LiveTruth` (`session/live-truth.ts`) holds back a sentence that claims work was sent,
  started or finished, and says what the record holds in its place. A tool call that follows the claim
  replaces it. The check reads English; in any other language the prompt is the only guard.
- **An unanswered call** (cut off, failed, session moved on) is answered as not done before the next
  line, so the thread never holds an open promise.
- **What leaves the machine:** the lines, agent and tab names and ids, and a tab the user asked about.
  Not the working folders and not the summaries of recent work, which the router does get.
- **`list_working` and `use_maestro`** run through the Operator, which speaks for itself and asks
  before anything it would ask about in command mode.

- **A command needs asking.** `use_maestro` runs only when the user's own words ask to go, open or change
  something (`asksToOperate()`), or say yes to being asked. A question about work is refused and pointed
  at `list_working`.
- **A tool that fails ends nothing.** The model gets the failure as the tool's result, Maestro says why,
  and the session goes on. A send that fails does the same.
- **Leaked tool calls are not spoken.** The model once wrote `functions.send_to_agent` and half a
  Georgian word before its call. `isToolJunk()` holds back tool names, code, JSON and words that change
  script halfway, and what follows them in that answer.

### The first run against the real API

On `899e8f157e` the check stopped at the sixth line, three runs of three. The three rules above come from
it. "Voice navigation is not available in this session" did not prove that the model moved the window:
the check script had no Operator, and `list_working` fails with the same words. The script now has one,
and prints every tool call.

### The first words

| Setup                 | First word, median of 6 |
| --------------------- | ----------------------- |
| `minimal`, no tools   | 923 ms                  |
| `minimal`, with tools | 1099 ms                 |
| `low`, no tools       | 1121 ms                 |
| `low`, with tools     | 1130 ms                 |

- Effort explains little of it. The wait for a first pause is 34 to 81 ms.
- Of the 1550 ms in phase 1, 270 ms was the script, whose typed-text recogniser pretended to type.
- **Connecting takes 2.3 to 2.5 s,** and the first line paid for it. The connection now opens when a
  voice session starts, or switches, into Conductor or Agent mode. Only the instructions and the names
  of agents and tabs can be sent ahead of a line, and today only the instructions are.
- **482 ms in phase 0 is not explained yet.** It was timed the same way, from the user's line to the
  first word, on an open connection. The request differed in four ways: other instructions, no
  truncation, no effort, and no tools named with each answer. The measurements above also ran beside
  other checks. `--latency` now starts from the phase 0 request and adds one of these at a time.

## Phase 0 results, 2026-12-31

`npm run acappella:realtime` (`scripts/acappella-realtime-probe.ts`, needs `OPENAI_API_KEY`), once per
model, against the real API. Typed text, no microphone. Five tries a question, eight sentences read.

| Question                                              | `gpt-realtime-2.1-mini` | `gpt-realtime-2.1` |
| ----------------------------------------------------- | ----------------------- | ------------------ |
| Remembers an earlier turn                             | 5/5                     | 5/5                |
| First word, median                                    | 439 ms                  | 482 ms             |
| Knows what was heard, answer replaced                 | 0/5                     | 5/5                |
| Knows what was heard, system note                     | 3/5                     | 5/5                |
| Knows what was heard, nothing done (control)          | 0/5                     | 0/5                |
| A new connection picks up the thread                  | 5/5                     | 5/5                |
| Input billed at the cached rate, after the first turn | 99%                     | 98%                |
| Text cost of a turn, 4,500 tokens of context          | $0.00035                | $0.00273           |
| Reads a sentence word for word                        | 8/8                     | 8/8                |
| Time to audio when reading, median                    | 1098 ms                 | 1817 ms            |

- **Interruption decides the model.** Left alone, both models believe the user heard the whole answer.
  Only `gpt-realtime-2.1` takes the correction every time.
- **Seeding works on both**, so the swap at 57 minutes can keep the thread.
- **Caching holds in text**, which puts the cost near the left column above. Audio input was not
  measured.
- **Reading aloud stays on mini** (`openai-tts.ts`): as exact, and 0.7 s sooner.
