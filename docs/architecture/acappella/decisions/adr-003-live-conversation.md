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

**Status:** Accepted. Phases 0 to 3 are built, with the language gate below. The maintainer opened it to
speech on 2026-12-31: see "Speech in, as built". Off by default.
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
- A dropped socket does the same at once. Two failures in a row are said aloud, and never fall back to
  another provider.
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

No audio goes to the live conversation. The microphone's audio goes where the Speech-to-Text setting
sends it, as in command mode, and live mode gets the finished line as text. OpenAI also gets the names of
agents and tabs, and any tab text the model reads. The setting says so. Muting, the wake gate and the floor
stop audio before the recogniser, because Maestro sends only the utterances its own detector heard.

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
  prompt field and works with server turn detection. The switch has to happen before that date.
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

On `6bd1619eea` it passed 16 of 16, three runs of three. A status question calls `list_working` and moves
nothing, so the first reading of that error was wrong and the tool choice was right all along.

### The first words

Measured alone, median of 5 or 6 answers, on `gpt-realtime-2.1`:

| Setup                               | First word |
| ----------------------------------- | ---------- |
| The phase 0 request                 | 481 ms     |
| The same, with our instructions     | 550 ms     |
| The same, with truncation           | 569 ms     |
| The same, with minimal effort       | 419 ms     |
| The same, with tools in the session | 647 ms     |
| The same, with tools in each answer | 738 ms     |
| Live mode, all of it                | 586 ms     |

Live mode costs about 0.1 s over phase 0. The higher numbers before came from checks that ran beside
each other. Single answers spread from 398 to 1133 ms, so no difference in this table is worth tuning
for. Connecting takes 0.3 to 0.4 s, and happens when the voice session starts.

## Phase 3, as built, 2026-12-31

Still typed text only, and off by default.

- **What was heard** is worked out by `HeardSpeech` (`speech/heard-speech.ts`) from the length of every
  clip, the time it could start, and the audio the speaker still has queued. The lower figure wins, and
  a word cut in half was not heard.
- **Most cuts come after the turn.** Speech is handed over faster than it plays, so the session is often
  listening again while the answer sounds. Talking over that end silenced it before, but the session
  was not told. It is now (`noteTalkOver()`).
- **The correction happens at the cut.** The answer is taken out of the conversation and put back as it
  was heard, with "[the user cut in here]". A line said before the server has ended the old answer waits
  behind that correction.
- **The same path** corrects an answer that Maestro did not speak as it was written, because a claim or a
  leaked tool call was taken out.
- **The thread is kept in Maestro,** as it was heard: the last 20 lines, and what the delivery record
  holds. A new connection is told that, in the form phase 0 proved. The text of a tab is not part of it.
- **The swap** opens the next connection at 57 minutes beside the old one, and moves between two answers,
  when no tool call waits for its result.
- **A lost connection** is replaced. Before the first word the line is asked again and the user notices
  nothing. After it, Maestro says "I lost the connection for a moment. Ask me that again."
- **Two failures in a row** are said aloud and end the turn, not the session. That differs from the
  design above: ending the session empties the speaker, and with it the sentence that says why. The next
  line tries again, and no other provider steps in.

`npm run acappella:live -- --thread` checks each of these against the real API, with a simulated speaker
that plays silent clips in real time. On `b0b437e7fc`, three runs: what the user heard was right 18 times
of 18, and the swap, an idle loss and a loss before the first word passed every time. The check that cut
an answer halfway was wrong itself: it waited for the first spoken words, and by then the model had
written everything. It now cuts at the first text event, and a second check cuts after the last one.

**A slow connection is not silent.** Connecting took up to 8.6 s in one run. After 2 s without a word
Maestro says "One moment, I am connecting.", and every 6 s "Still connecting." When the connection is
there and only the model is slow, it says "One moment." once. In Agent mode the request does not wait: it
goes to the agent as it was said, because the model only helps to pick the tab.

## Speech in, as built, 2026-12-31

Speech goes through the detector, the Speech-to-Text engine and the turn detection of command mode. Live
mode gets the finished line as text. Raw audio to the model was not built: the language gate, the user's
own words, the claim check and the check for room talk all work on that text before the model sees it.

- **Open to the microphone of this computer.** A paired phone stays with commands.
- **Room talk** is judged before a live turn, as it is before a command.
- **The cut is real.** The detector stops the speaker, and the clips that sounded say what was heard. In
  the simulated room, silence comes 200 ms after the first sound over an answer.
- **Its own voice is not the user.** Echo cancellation and the detector's guard come first. An echo that
  still cuts an answer off does it in the first words, and is transcribed as one or two words that match
  nothing. So there are three checks on what a cut brought:
  - Three words or more are compared with what was sounding at the cut (`isOwnVoice()`, `wordsAroundCut()`).
  - One or two words from a cut in the first second of an answer are doubted, unless they are something a
    user says to stop or answer an assistant (`isDoubtfulLine()`).
  - A transcript of no words at all is nobody's.
- **Then the rest is said, once.** The screen says why. An answer that was still being written, or was about
  to use a tool, is answered again instead, because its end never existed.
- **Every answer is measured.** Its first second tells how loud the speaker is in the microphone. After that,
  only a voice 1.5 times as loud cuts the answer off. Speech of six macOS voices never rose that far above its
  own first second, from any starting point. With headphones the measured level is near zero, and the normal
  threshold stays. Command mode is not measured.
- **A room that echoed once is guarded from the start.** An echo taken for a cut means the first second needs a
  guard too, so from then on voice does not cut that second off, until capture starts again.
- **A bare "stop" over an answer is done when it is quiet.** The model is not asked (`isBareStop()`), unless a
  request waits for a yes or a no.
- **The log holds what a room does, and no words:** the speaker's level in the first second and at its loudest,
  the level at each cut with what was needed, and who the line was taken for. Look for "Speaker in the
  microphone", "Barge-in" and "Line after a cut".
- **The recogniser's own hints are never the user.** OpenAI's transcriber gets agent and tab names as a prompt
  and hands them back for a sound without words. Three or more in their order are dropped, in every mode and
  for a paired phone (`isVocabularyReadBack()`).
- **The end of an answer stays out of the transcript.** An answer still sounds after its turn is over. Until
  somebody talks over it, the recogniser gets none of that, only the usual half second before speech.
- **Agent mode sends the user's own words.** The model only picks the tab.
- **The HUD and the dock say "Live"** next to the state, only where live mode answers.

Checked without a microphone or a speaker: `scripts/acappella-simulated-room.ts` runs the real audio bridge
on samples. The tests use it, and so does `npm run acappella:live -- --voice`, with speech made as files.

**Known limits**

- Speech between the end of a request and the first word of the answer is not taken down, except in Tab
  mode. That is command mode's rule too.
- Three words or more that the user repeats over the very words being said are taken for an echo. The
  screen says so. After the first second of an answer, an echo of one or
  two words is taken for the user.
- Where the speaker comes back into the microphone, a voice that is not clearly louder does not stop it. The button and
  the hotkey do.
- A real room, a real speaker and a real microphone have not been tried.

## Languages other than English

**A Cappella is English only,** decided by the maintainer on 2026-12-31. Nothing in it is built or tuned
for another language.

`LiveTruth`, `asksToOperate()` and `asksAbout()` read English words. In another language the last two
fail safe, because nothing matches. The claim check fails open: "I have sent it" in Spanish matches no
pattern. So a gate keeps other languages away from the live model.

- A line goes to the live model only when it is English beyond doubt (`isClearlyEnglish()` in
  `src/shared/acappella/english.ts`). Every other line goes to the router, as it does without live mode,
  and is never put in the live conversation.
- A letter from another script says no. After that at least half of the words that can prove anything
  must be common English ones. Words a developer says in any language ("test", "branch") prove nothing,
  and agent and tab names are left out.
- A wrong no costs a conversation and still gets a command, so a line in doubt goes to the router.
- The model is told to answer in English. An answer with letters from another script is not spoken
  (`isPlainlyForeign()`), and Maestro says "I can only answer in English here."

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
