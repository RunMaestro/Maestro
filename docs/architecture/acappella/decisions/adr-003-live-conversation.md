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

**Status:** Proposed. Phase 0 is done; nothing else is built.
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
   In Agent and Tab mode the send tool has no agent parameter at all.
2. **Every call is checked in code before it runs.** `scopeAllowsTarget()` in
   `src/shared/acappella/voice-mode.ts` is the one test, already used by corrections. A call that
   fails it runs nothing and returns the refusal to the conversation.

| Tool            | Conductor          | Agent                             | Tab           | Runs through                                   |
| --------------- | ------------------ | --------------------------------- | ------------- | ---------------------------------------------- |
| `send_to_agent` | any agent, any tab | a tab of this agent, or a new one | this tab only | `validateRouteDecision()`, then `executeRoute` |
| `read_tab`      | any tab            | this agent's tabs                 | this tab      | `readTabBriefing()`                            |
| `list_working`  | yes                | no                                | no            | the Operator's `report-working` action         |
| `use_maestro`   | yes                | no                                | no            | `operator-executor.ts`                         |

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
- A finished or failed agent becomes a system item, then a `response.create` at the next quiet
  moment (`isFloorQuiet()`). A failure is also spoken word for word if that response fails.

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

- **Phase 0 first, and only that.** The full build is decided on its result.
- **Default model:** open again. It was `gpt-realtime-2.1-mini`, with `gpt-realtime-2.1` as an option,
  until mini failed the interruption test below. `gpt-realtime-2.1` is recommended.
- **Spending limit:** $20 a session by default.
- **Tab text:** the model reads a tab only when the user asks about it.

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
