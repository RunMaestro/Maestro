---
type: architecture
title: A Cappella Voice Session Protocol
created: 2026-08-14
tags:
  - voice
  - architecture
  - acappella
  - protocol
related:
  - '[[system-overview]]'
  - '[[adr-001-webrtc-transport]]'
  - '[[adr-002-main-process-session]]'
---

# Voice Session Protocol

The protocol is the contract between the headless session service in the main process and every
client (desktop renderer today, iPhone later, CLI if it ever wants in). It is defined in
`src/shared/acappella/protocol.ts` as a discriminated union on `type`.

The protocol is deliberately transport-agnostic. The same object graph travels over Electron IPC
(`acappella:event`) and over the authenticated WebSocket at `/$TOKEN/ws`. Nothing in it may refer
to a `BrowserWindow`, a DOM node, or a React store. See [[adr-002-main-process-session]].

## Envelope

Every event carries the same three fields:

```ts
interface VoiceEventBase {
	/** The voice session this event belongs to. Not an agent id. */
	sessionId: string;
	/** Monotonic per voice session, starting at 1. A gap means events were lost. */
	seq: number;
	/** Emission time, epoch ms. */
	ts: number;
}
```

`sessionId` is the **voice** session id, minted by `startSession()`. It is not an agent id and it
is not a provider session id. When a voice session is bound to an agent, the agent id travels in
the scope, never in `sessionId`.

`seq` exists so a client can detect gaps. It is monotonic and per voice session, incremented by
the service for every emitted event regardless of subscriber count. A client that sees `seq` jump
must not interpolate: it re-reads `acappella:get-state` and `acappella:get-roster` and resumes.

## Direction

`client -> service` events are commands. `service -> client` events are announcements, fanned out
to every subscriber so two clients watching the same session see identical state.

Four events travel **both** ways (`wake`, `final-transcript`, `barge-in`, `stop-word`). When a
client sends one, the service validates it against the
state machine and, if it is legal, echoes it outward with a fresh `seq` so every other client sees
it. The echoed copy is the authoritative one; a client must render its own optimistic state only
until the echo lands.

## Event catalogue

| Event                | Direction         | Emitted when                                                                       |
| -------------------- | ----------------- | ---------------------------------------------------------------------------------- |
| `wake`               | both              | A wake word or push-to-talk key fires on a client, then echoed as the session arms |
| `listen-start`       | service -> client | The floor opens and audio is being consumed                                        |
| `listen-stop`        | service -> client | The floor closes (endpointed, stopped, or interrupted)                             |
| `partial-transcript` | service -> client | STT produces an interim hypothesis                                                 |
| `final-transcript`   | both              | STT settles an utterance; inbound when the client owns STT                         |
| `route-decision`     | service -> client | The brain resolves a target, tab action, and prompt                                |
| `dispatch`           | service -> client | The decision was executed against a real agent and tab                             |
| `agent-reply`        | service -> client | The agent produced text worth speaking                                             |
| `speak-start`        | service -> client | TTS begins a reply                                                                 |
| `speak-sentence`     | service -> client | One sentence of the reply is spoken                                                |
| `speak-end`          | service -> client | TTS finishes or is cancelled                                                       |
| `barge-in`           | both              | The user speaks or clicks over active speech                                       |
| `stop-word`          | both              | The stop word or Stop button ends the session                                      |
| `session-error`      | service -> client | A classified, known failure mode                                                   |
| `audio-level`        | service -> client | A downsampled input level, ~20 a second, so a client can draw a meter              |
| `mic-state`          | service -> client | The microphone's permission, device, or availability changes                       |
| `tab-state`          | service -> client | The bound agent's tab set or active tab changes                                    |
| `agent-roster`       | service -> client | Roster snapshot, on subscribe and on change                                        |

## Payloads

### `wake` (both)

```ts
{
	type: 'wake';
	source: 'wake-word' | 'hotkey' | 'client-button';
	scope: VoiceScope;
}
```

`VoiceScope` is `{ kind: 'conductor' }` or `{ kind: 'agent'; sessionId: string }`, where that
`sessionId` is an **agent** id. Inbound, `wake` requests a session in that scope. Outbound, it
announces `idle -> arming`.

### `listen-start` (service -> client)

```ts
{
	type: 'listen-start';
	scope: VoiceScope;
	sttProviderId: string;
}
```

State becomes `listening`. `sttProviderId` lets the HUD show which tier is active (`mock`,
`whisper-local`, `openai-realtime`, ...), which matters because provider substitution is never
silent.

### `listen-stop` (service -> client)

```ts
{
	type: 'listen-stop';
	reason: 'endpoint' | 'stopped' | 'interrupted' | 'error';
}
```

### `partial-transcript` (service -> client)

```ts
{
	type: 'partial-transcript';
	text: string;
	stability: number;
	scope?: VoiceScope;
}
```

`text` is the full hypothesis so far, not a delta, so a client that missed one partial still
renders correctly. `stability` is 0 to 1; the mock STT emits two partials with rising stability
before the final. `scope` is present only when the words go somewhere other than the session's scope:
a sentence started on a tab the user has since left.

### `final-transcript` (both)

```ts
{ type: 'final-transcript'; text: string; confidence: number; durationMs?: number }
```

Outbound in the cascade tier. **Inbound** when a client owns transcription, which is exactly the
iPhone case if on-device dictation ever beats the desktop pipeline. Either way it lands on the
same seam as `submitUtterance(text)`, so the dev harness and a real microphone are
indistinguishable to everything downstream.

### `route-decision` (service -> client)

```ts
{
	type: 'route-decision';
	decision: RouteDecision;
	brainProviderId: string;
	latencyMs: number;
}
```

`RouteDecision` is defined in `src/shared/acappella/route-decision.ts`:

```ts
{
	target: 'conductor' | { sessionId: string };
	tabAction: 'current' | 'new' | 'recall';
	tabId?: string;
	tabName?: string;
	prompt: string;
	confidence: number;
}
```

The same file exports a JSON Schema constant for this shape. Phase 07 compiles that schema into a
GBNF grammar so a local model is structurally incapable of emitting an invalid decision. Keeping
the schema next to the type is what makes that possible without a second, drifting definition.

### `dispatch` (service -> client)

```ts
{
	type: 'dispatch';
	agentSessionId: string;
	agentName: string;
	tabId: string;
	tabName?: string;
	action: 'focused' | 'created' | 'recalled';
	promptSent: boolean;
}
```

This is what lets any client narrate "opened a new tab named Auth Refactor on agent Backend". It
is emitted **after** the renderer confirms the operation, not when it is requested, because tab
creation is a round trip that can time out (see [[system-overview]], "Where tab state actually
lives").

### `agent-reply` (service -> client)

```ts
{
	type: 'agent-reply';
	agentSessionId: string;
	tabId: string;
	text: string;
	spokenText: string;
}
```

`text` is what the agent actually wrote. `spokenText` is `BrainProvider.converse()` output: the
same content reshaped for the ear, because reading a diff aloud is useless. Clients that show a
transcript should show `text` and speak `spokenText`.

### `speak-start` / `speak-sentence` / `speak-end` (service -> client)

```ts
{
	type: 'speak-start';
	utteranceId: string;
	sentenceCount: number;
	ttsProviderId: string;
	aside?: boolean;
}
{
	type: 'speak-sentence';
	utteranceId: string;
	index: number;
	text: string;
}
{
	type: 'speak-end';
	utteranceId: string;
	reason: 'complete' | 'cancelled' | 'error';
	replyOpen?: boolean;
}
```

`replyOpen: true` means the agent is still working on this reply: the session is back in
`dispatching`, no `listen-start` follows, and another `speak-start` may. It is sent after "it is still
working" and when an agent goes quiet partway through an answer. `aside: true` on `speak-start` marks
that "it is still working" line: the agent is still thinking while it is spoken.

`utteranceId` scopes a speech run so a late `speak-sentence` from a cancelled run can be dropped
rather than rendered after the next reply started. Sentence granularity is what makes barge-in
feel instant: the client already knows the sentence boundary it was cut at.

### `barge-in` (both)

```ts
{ type: 'barge-in'; source: 'voice' | 'client-button'; cancelledUtteranceId?: string }
```

Cancels TTS and **keeps the floor**: `speaking -> interrupted -> listening`. It does not end the
session. This is the difference that makes the interface usable.

### `stop-word` (both)

```ts
{ type: 'stop-word'; phrase?: string; source: 'voice' | 'client-button' }
```

Ends the session: any state `-> idle`. TTS is cancelled, the floor is released, providers are torn
down.

### `session-error` (service -> client)

```ts
{
	type: 'session-error';
	code: 'provider-unavailable' | 'no-agent-matched' | 'dispatch-failed' | 'audio-capture-failed';
	message: string;
	recoverable: boolean;
	providerId?: string;
}
```

The union is closed on purpose. Only classified, known failure modes become events; anything else
bubbles to Sentry per the repo error policy. A new code means a new, deliberately handled failure
mode, not a catch-all.

### `audio-level` (service -> client)

```ts
{
	type: 'audio-level';
	level: number;
	speech: boolean;
	transcribing?: boolean;
}
```

The input level, downsampled to roughly 20 a second by `main/acappella/audio/level-meter.ts`, so a
client can draw a live meter without ever receiving PCM. `level` is a linear RMS from 0 to 1 and the
client picks its own curve; `speech` says whether the detector held the floor open across the
window, which is how a meter shows the difference between a loud room and a person talking.

Silence is published once and then withheld until something moves. An open microphone in a quiet
room is the normal state of a session, and 20 identical zeros a second is traffic nobody can use.

`transcribing` is `true` while an ended utterance is still being read by the recogniser. It is sent
on its own when that changes, even in a quiet room, so a client can tell "heard you, still working
out the words" from "heard nothing". It is absent when false. Words dropped because the session
ended first are logged by the service, not sent to the client.

### `mic-state` (service -> client)

```ts
{
	type: 'mic-state';
	permission: 'unknown' | 'granted' | 'denied';
	capturing: boolean;
	deviceId: string | null;
	deviceLabel: string | null;
	issue: 'permission-denied' | 'no-device' | 'device-lost' | 'unavailable' | null;
	deviceChanged: boolean;
}
```

Every transition is published, including the benign ones. The failure this exists to prevent is a
client showing a listening indicator over a microphone that will never produce a transcript: a
denied permission and a quiet room are indistinguishable from the rest of the stream. `deviceLabel`
is null until permission is granted, because Chromium redacts device labels before that.

### `tab-state` (service -> client)

```ts
{ type: 'tab-state'; agentSessionId: string; tabs: RosterTab[]; activeTabId: string | null }
```

### `agent-roster` (service -> client)

```ts
{ type: 'agent-roster'; agents: RosterAgent[] }

interface RosterAgent {
	sessionId: string;
	name: string;
	agentType: string;
	cwd: string;
	tabs: RosterTab[];
}

interface RosterTab {
	id: string;
	name: string | null;
	lastActiveAt: number | null;
}
```

The roster is the brain's routing context and, later, the phone's project wheel. It is built by
`buildAgentRoster()` in `src/main/acappella/dispatch/route-executor.ts` from the main-process
stores via `src/main/stores/getters.ts`, the same source the web server's session callbacks read.
It is deliberately compact: no logs, no usage stats, nothing that would make it expensive to push
on every change or to send to a model as context.

## Flow

A complete turn, with the mock tier:

```mermaid
sequenceDiagram
	participant C as Client (HUD)
	participant S as VoiceSessionService
	participant B as BrainProvider
	participant R as Renderer (tabs)
	participant T as TtsProvider
	C->>S: wake / startSession
	S-->>C: wake, listen-start (seq 1,2)
	C->>S: submitUtterance("new tab on backend about auth")
	S-->>C: partial-transcript x2, final-transcript (seq 3-5)
	S->>B: route(text, roster)
	S-->>C: route-decision (seq 6)
	S->>R: remote:newTab + remote:renameTab
	R-->>S: response channel
	S-->>C: dispatch (seq 7)
	S-->>C: agent-reply (seq 8)
	S->>T: speak(spokenText)
	S-->>C: speak-start, speak-sentence..., speak-end (seq 9+)
	C->>S: barge-in
	S-->>C: speak-end(cancelled), listen-start
```

## Electron IPC binding

The desktop client speaks the protocol over `src/main/ipc/handlers/acappella.ts`, exposed to the
renderer as `window.maestro.voice.*` (`src/main/preload/acappella.ts`). The handlers are
registered from `setupIpcHandlers()` in `src/main/ipc/bootstrap/index.ts`, which is the path the
running app actually takes; `registerAllHandlers()` in `handlers/index.ts` is not called at
runtime, so a handler wired only there would be dead.

| Channel                        | Preload method             | Returns                                                |
| ------------------------------ | -------------------------- | ------------------------------------------------------ |
| `acappella:start-session`      | `voice.start(scope?)`      | `{ snapshot, substitutions }`                          |
| `acappella:stop-session`       | `voice.stop()`             | `void`                                                 |
| `acappella:submit-utterance`   | `voice.submitUtterance()`  | `boolean` (false when the state cannot take one)       |
| `acappella:interrupt`          | `voice.interrupt(source)`  | `boolean` (false when nothing is speaking)             |
| `acappella:stop-word`          | `voice.stopWord(payload?)` | `void`                                                 |
| `acappella:submit-agent-reply` | `voice.submitAgentReply()` | `boolean` (false when no reply was awaited)            |
| `acappella:get-roster`         | `voice.getRoster()`        | `RosterAgent[]`                                        |
| `acappella:get-state`          | `voice.getState()`         | `VoiceSessionSnapshot`, or null before the first start |
| `acappella:event` (push)       | `voice.onEvent(handler)`   | every `VoiceEvent`, in `seq` order                     |

Five properties of this binding are deliberate:

- **Registration builds nothing.** The service, its provider trio, and the dispatch executor are
  all constructed on the first `start-session`. Enabling the Encore Feature opens no device and
  downloads nothing.
- **Events are broadcast, not addressed.** `acappella:event` goes to every window and to the
  web-desktop bridge through `safeSend`, matching the multi-window invariant in
  `src/main/utils/safe-send.ts`. There is no per-window subscriber list: a client that does not
  want the stream simply does not listen.
- **The Encore gate rejects with `ACappellaDisabled`**, so the renderer can tell "feature off"
  from "no session". `stop-session` is the one ungated channel, because toggling the feature off
  mid-session must still be able to release the floor.
- **`get-state` returns null before the first start.** Synthesising an idle snapshot would have to
  name provider ids that nothing has resolved yet, and reporting a requested-but-unavailable
  provider as the running one is the substitution lie in a different costume.
- **The floor is released on `will-quit`.** Registering the handlers also registers an
  `app.on('will-quit')` that calls `disposeVoiceSessionService()`. The mock tier holds no OS
  device, but a real microphone (Phase 05) does, and a live session must not outlive the last
  window.

A provider selection change in settings rebuilds the service on the next start, which is how Voice
Setup takes effect without an app restart.

`submit-agent-reply` is the reply seam over the transport. Phase 05 feeds real agent output to
`VoiceSessionService.submitAgentReply()` in-process, but nothing outside main can push a session
past `dispatching` without this channel, and a session that never leaves `dispatching` never
speaks. It is what the dev harness uses to demonstrate speech, barge-in, and the difference
between barge-in and the stop word.

### The renderer client

`src/renderer/components/ACappella/` holds the desktop client, and it is deliberately thin:

- `useVoiceSession(enabled)` owns the ONE subscription to `acappella:event`. A second subscriber
  would apply every event twice, so the HUD is the only mount point and it renders the harness
  itself.
- `voiceSessionStore` is a pure projection of the stream. It derives state from the event rather
  than from the return value of an IPC call, flags a `seq` gap instead of smoothing it over, and
  refuses to let a late `get-state` catch-up rewind a projection the stream has already carried
  past.
- `VoiceHud` renders that projection: bound scope, state, a listening/speaking indicator that
  differs in shape and not only in hue, the streaming transcript, and any provider substitution.
  Closing it ENDS the session, because an open floor behind an invisible surface is a microphone
  the user cannot see.

## Invariants

1. **`seq` is never reused and never goes backwards** within a voice session.
2. **Clients hold no authoritative state.** Every client is a projection of the event stream.
3. **Barge-in keeps the floor; stop releases it.** No event may blur the two.
4. **An illegal state transition throws.** The transition table in `session-state.ts` is the only
   place legality is defined.
5. **No provider substitution is silent.** Every provider-bearing event names its provider id.
6. **The union is closed.** Adding an event means adding it to `protocol.ts`, not stuffing an
   extra field into an existing payload.

## Related

- [[system-overview]] - the service, tiers, and client model.
- [[adr-001-webrtc-transport]] - why the phone's media leg is WebRTC.
- [[adr-002-main-process-session]] - why the session is headless in main.
