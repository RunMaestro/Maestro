---
type: architecture
title: A Cappella System Overview
created: 2026-08-14
tags:
  - voice
  - architecture
  - acappella
related:
  - '[[voice-session-protocol]]'
  - '[[adr-001-webrtc-transport]]'
  - '[[adr-002-main-process-session]]'
  - '[[transport-and-pairing]]'
  - '[[local-models]]'
---

# A Cappella System Overview

A Cappella turns Maestro into something you talk to. You say "start a new tab on the backend
agent about the auth refactor" and a correctly named tab appears on the right agent, primed with
the prompt. The agent answers, and the answer is spoken back in conversational form rather than
read out as raw terminal output.

This document describes the skeleton that Phase 01 lands. Everything real that arrives later
(Whisper, Kokoro, OpenAI Realtime, ElevenLabs, the iPhone leg) drops in behind the interfaces
named here.

## The one architectural rule

**The voice session lives in the MAIN process and is transport-agnostic.**

The desktop renderer is a client of the session. The iPhone will be a second client on the same
protocol, not a port of the desktop UI. Nothing in the session service may reference a
`BrowserWindow`, a React store, or the DOM. The rationale is recorded in
[[adr-002-main-process-session]].

```mermaid
flowchart LR
	subgraph clients[Clients]
		R[Desktop renderer<br/>Voice HUD]
		P[iPhone<br/>WebRTC peer]
		C[maestro-cli<br/>future]
	end
	subgraph main[Main process]
		S[VoiceSessionService<br/>state machine + seq]
		X[route-executor]
		PR[provider registry]
	end
	subgraph prov[Providers]
		STT[SttProvider]
		TTS[TtsProvider]
		B[BrainProvider]
	end
	R <-->|IPC acappella:*| S
	P <-->|WS signaling + WebRTC media| S
	C <-->|IPC/WS| S
	S --> PR
	PR --> STT
	PR --> TTS
	PR --> B
	S --> X
	X -->|remote:* to the renderer| R
```

## A Cappella is a consumer of Local Models

A Cappella owns no model stack. Everything that is about a MODEL belongs to the core Local Models
service ([[local-models]]), which is not an Encore Feature and serves other features too (tab
naming, AI command mode, semantic search, the Cue gate, dictation). Everything that is about VOICE
stays here.

| Concern                                             | Owner                                                                     |
| --------------------------------------------------- | ------------------------------------------------------------------------- |
| Which models exist, their pinned files and hashes   | Core: `src/shared/local-models/model-catalog.ts`                          |
| Download, verification, install layout, disk totals | Core: `src/main/local-models/` (`model-store`, `model-downloader`)        |
| Native runtimes (ONNX Runtime, llama.cpp)           | Core: `src/main/local-models/runtime/`, loaded through `loadLocalRuntime` |
| Speech-to-text engines (Parakeet, Whisper)          | Core: `src/main/local-models/stt/`, leased from `SpeechToTextPool`        |
| Text generation for a local or endpoint Brain       | Core: the `voice-routing` task through `runLocalTask()`                   |
| Voice slots, capability tags, setup bundles         | Voice: `src/shared/acappella/voice-models.ts`, keyed by core model id     |
| Voice readiness (can this session start?)           | Voice: `src/main/acappella/models/capability-gate.ts`                     |
| Live streaming policy, wake word, session, HUD      | Voice: `src/main/acappella/`                                              |

Three consequences follow, and each one is a rule for code in this folder:

1. **Voice never opens a model for itself.** A local provider leases its engine or loads its
   runtime from the core (`loadVoiceRuntime()` is a thin adapter over `loadLocalRuntime()` that
   maps `LocalModelError` to `VoiceProviderError`). One loaded copy of a speech-to-text model
   serves a voice session, the wake word, and a dictated clip.
2. **The core never learns a voice word.** A slot, a wake phrase, or the `hands-free-local` bundle
   is a table in `voice-models.ts` keyed by model id. Do not add a voice field to the catalog.
3. **The Encore gate is on the voice channels only.** `models:*` and `runtimes:*` (Voice Setup)
   delegate to the same service functions as the ungated `localModels:*` channels, so a model
   downloaded from Voice Setup and one downloaded from Settings -> Models are one install in
   one store. Reclaiming voice's disk passes `isVoiceReclaimableModelDir`, so it spares the models
   another consumer runs.

Voice Setup and Settings -> Models draw the same model rows over that one store.

## Surveyed precedent

Phase 01 is built on top of code that already exists. The survey below records what was read and
what each piece contributes.

| Existing code                                                   | What it contributes                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/renderer/hooks/utils/useVoiceInput.ts`                     | Web Speech dictation for the AI composer on touch devices. It appends a transcript to a draft; it has no session, no routing, and no speech out. A Cappella eventually subsumes it, but it stays until the local STT tier lands.                                                                                |
| `src/main/global-hotkey-manager.ts`                             | A singleton owning exactly one system-wide accelerator (`setGlobalShowHotkey`). Push-to-talk needs a second binding, so Phase 06 generalizes this from a singleton into a registry.                                                                                                                             |
| `src/main/app-lifecycle/cadenza-hud-window.ts`                  | The precedent for an auxiliary always-on-top window: transparent, frameless, `focusable: false`, click-through by default, hover hit-testing polled in main because `setIgnoreMouseEvents(..., { forward: true })` is unsupported on Linux. A floating voice HUD that survives app-switching reuses this shape. |
| `src/main/plugins/consent-window.ts`                            | The precedent for a dedicated auxiliary window with its OWN minimal preload and page, so a surface cannot reach the full IPC bridge.                                                                                                                                                                            |
| `src/main/web-server/routes/wsRoute.ts`                         | The authenticated WebSocket at `/$TOKEN/ws`. Clients connect with an optional `?sessionId=`, receive a `connected` frame, then an initial state sync. The phone's WebRTC signaling rides this socket, so it inherits the existing token auth instead of opening a second listener.                              |
| `src/main/web-server/services/broadcastService.ts`              | `broadcastToAll` / `broadcastToSession` over the connected client map. The fan-out shape the voice event stream copies for non-IPC clients.                                                                                                                                                                     |
| `src/shared/plugins/first-party.ts`                             | The Encore feature registry, keyed by Encore flag, carrying an honest broker-permission disclosure and any supervised background services.                                                                                                                                                                      |
| `src/renderer/components/Settings/Extensions/extensionModel.ts` | Projects first-party definitions into marketplace tiles; `beta` is a presentation concern that lives here, not in the shared registry.                                                                                                                                                                          |

## Where tab state actually lives

This is the constraint that shapes the dispatch executor, and it is easy to get wrong.

**Main has no tab authority.** Tab state lives in the renderer. Even a web or CLI request to open
a tab is forwarded to the renderer for execution: `src/main/web-server/callbacks/tabCallbacks.ts`
sends `remote:newTab`, `remote:selectTab`, `remote:renameTab`, `remote:closeTab` and, for the
create case, waits on a one-shot `remote:newTab:response:<uuid>` channel with a 5 second timeout.
`src/main/ipc/handlers/tabs.ts` exists only so the renderer can report a close back to main.

So `executeRouteDecision()` does not create tabs. It resolves a decision into the same
`remote:*` messages the web server already uses, and reads its roster from the persisted
sessions store (`sessionsStore.get<StoredSession[]>('sessions', [])`, the same source
`registerSessionCallbacks` uses). Hand-rolling a parallel tab creation path in main would produce
tabs the renderer does not know about.

The corollary for the phone: the iPhone never talks to tabs either. It sends a voice event, main
routes it, and the renderer performs it. One execution path, three possible originators.

### What the executor actually does

`src/main/acappella/dispatch/route-executor.ts` maps each `tabAction` onto one existing channel:

| Decision             | Channel(s)                                                         | Reported action |
| -------------------- | ------------------------------------------------------------------ | --------------- |
| `new` with a prompt  | `remote:newAITabWithPrompt`, then `remote:renameTab` for `tabName` | `created`       |
| `new` with no prompt | `remote:newTab`, then `remote:renameTab`                           | `created`       |
| `current`            | `remote:selectSession`, then `remote:executeCommand`               | `focused`       |
| `recall`             | `remote:selectSession`, then `remote:executeCommand`               | `recalled`      |

Creation and prompt delivery are one atomic renderer operation because a separate create-then-send
leaves an orphan tab behind whenever the send is dropped. The `dispatch` event is emitted only
after the renderer answers, so "opened a new tab named Auth Refactor on agent Backend" is a report,
not a hope.

Four rules the executor holds to, all of them about refusing to guess:

- **The roster is re-read at dispatch time**, not carried over from routing. The user can close a
  tab while a decision is in flight, and the fresh read is the authority.
- **A recalled tab that is gone is a `dispatch-failed`**, never a quiet landing in some other tab.
  Recall is a promise to return somewhere specific.
- **A `conductor` target resolves to the session's bound agent, then the agent the desktop is
  showing, then the only agent there is.** With several agents and no signal, it fails: a spoken
  instruction in the wrong repository is worse than an error.
- **A busy target is retained for retry.** `VoiceDispatchBusyError` pins the exact agent and tab;
  the session publishes `send-state`, accepts additions in that scope, and retries only when
  listening with no speech or composition in flight. Force Send bypasses other tabs' activity
  only with the global opt-in; the target tab's live process still blocks delivery. Other rejected
  receipts remain dispatch failures, never a `promptSent: false` footnote.
- **A delivery failure is true, and a slow start is not a failure.** The prompt goes through
  `requestRemoteCommandReceipt()` (`src/main/web-server/callbacks/remoteCommandReceipt.ts`): the
  renderer claims the prompt before running it, then reports the outcome. A session waits for
  that outcome for as long as a turn can honestly take to start, so a slow `git status` in the
  prompt build no longer ends the session on a prompt that then runs. A prompt no renderer
  claimed is never run, so "not delivered" cannot sit beside its own reply.

The renderer round trip sits behind a `VoiceRendererBridge` interface, for the same reason the
session service takes its providers injected: the routing rules are testable without an Electron
window, and the phone leg gets the same executor with a different bridge.

## Scopes

A session is bound to one of five things, and the binding is what decides where the next
sentence lands. `VoiceScope` is the union; `shared/acappella/document-scope.ts` and
`shared/acappella/quick-chat-scope.ts` own the rules that are not obvious from the type.

| Scope        | Bound to               | What is different                                                                                                    |
| ------------ | ---------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `conductor`  | Nothing                | The Brain picks the agent and the tab per turn. Background completions are announced by default.                     |
| `agent`      | One agent              | Routing is biased toward that agent; a named agent in the utterance still wins.                                      |
| `document`   | One agent AND one file | The target and the tab are PINNED after routing. The opening turn hands the agent the document; later turns do not.  |
| `quick-chat` | The Quick Chat chat    | No Brain runs. Quick Chat's own `send` delivers each turn, its window owns the session, and it cannot be re-bound.   |
| `group-chat` | One Group Chat room    | No Brain runs. The main-process submission queue delivers the utterance; only the moderator's final reply is spoken. |

Two rules follow from `document` being a third kind rather than an agent scope with a note on it:

- **Never test `scope.kind === 'agent'` to answer "is this bound to an agent".** Use
  `voiceScopeAgentId(scope)`. Agent and document scopes carry an agent, and the hand-written test
  reports a document conversation as an unbound Conductor session - which downgrades the HUD
  label, drops the Left Bar's talking indicator, and removes the routing bias.
- **The binding is applied AFTER the router, not before.** The Brain still reads what was said,
  which is what keeps "and check the tests while you're in there" intact; `applyDocumentScope`
  only fixes where the result lands. The pinned tab is re-checked against the roster every turn,
  so a tab the user closed reopens with the document handed over again rather than failing a
  `recall` of something that is gone.

## Provider tiers

A Cappella supports two fundamentally different pipeline shapes behind one set of interfaces.

### Cascade tier (STT then Brain then TTS)

Three independent providers, swappable individually:

- `SttProvider`: streaming `feed(pcm)` with `partial` and `final` callbacks.
- `BrainProvider`: `route(input, context)` returns a `RouteDecision`; `converse(agentText, context)`
  reshapes an agent's terminal-shaped answer into spoken-form text.
- `TtsProvider`: `speak(text)` returns an async iterable of audio chunks, plus `cancel()`.

The cascade tier is the default because each stage is independently substitutable: local Whisper
with cloud TTS, or a cloud brain with local everything else. Latency is the sum of the stages,
which is why barge-in matters so much (see below).

### Realtime tier (speech to speech)

A single provider owns microphone audio in and speaker audio out, with routing expressed as tool
calls. Latency is far lower and prosody is far better, but the stages are no longer separable and
the audio must leave the machine.

The realtime tier implements the same three interfaces as a **fused adapter**: `SttProvider`
emits transcripts the realtime session already produces, `BrainProvider.route()` maps to the
session's tool-call channel, and `TtsProvider` becomes a passthrough. The session service cannot
tell the tiers apart, which is the point.

`openai-realtime-text` is the same adapter answering in text. The pipeline then takes its
`TtsProvider` from the Text-to-Speech slot, so the realtime session hears and decides while a voice
of the user's choosing speaks. `activeVoiceProviderIds()` in the provider catalog says which provider
runs in each slot for either shape. Maestro's own detector ends every utterance; server turn
detection is off.

### Provider resolution rules

`src/main/acappella/providers/provider-registry.ts` resolves the active trio from settings, and is
the only module allowed to import a concrete provider. Two rules are non-negotiable:

1. When nothing is configured, resolve the **local** trio, so a fresh install can actually
   transcribe, speak, and route. It used to resolve to the mock trio, and the result was a feature
   that opened the microphone, drew a HUD, showed a level meter, and did nothing: `echo-stt` reports
   how long you spoke rather than what you said, so no utterance ever routed. Every part looked
   healthy and the whole was inert, which is the worst thing a default can be. The local trio is
   Whisper (`whisper-local`), the operating system's own voice (`system-tts`: `say`, System.Speech,
   or `espeak-ng`), and the built-in keyword router (`mock-brain`, labelled "Built-in"). Only the
   first needs a download - Whisper and the ONNX runtime are fetched on consent through Voice Setup,
   and until they are on disk the capability gate refuses BY NAME and points at the download, which
   is a far more useful state than a mock that silently substitutes. A default is not a substitution
   and is not reported as one. Whether a microphone is opened at all follows from
   `SttProvider.acceptsAudio` rather than from a list of provider ids, so a text-in provider never
   costs the user a permission prompt. `echo-stt` is still selectable and is still the right answer
   to "is my microphone reaching Maestro?" - it is a diagnostic, not a default.

   Kokoro (`kokoro-local`) is listed as a local voice that needs its model. It was absent from
   the catalog until its grapheme-to-phoneme front end shipped, because listing a provider that
   refuses every session reads as "voice is broken". The system voice stays the default.

   The Brain slot has a second input. A local model or an endpoint routes because it is ASSIGNED
   to the Local Models `voice-routing` task, not because a provider id was stored. When that
   assignment names a source, `readVoiceProviderSettings()` reports the assigned Brain
   (`qwen3-local` for a local model, `endpoint-brain` for an endpoint) as `brain`, and the stored
   voice-specific choice (built-in, hosted) waits behind it. Both assigned Brains are one class,
   `AssignedBrainProvider`, which runs every turn through the task router. They are described in
   `ASSIGNED_BRAIN_PROVIDERS`, outside the list a slot selector renders, because they are not
   provider choices. See `src/shared/acappella/voice-routing.ts` and
   [[local-models]] ("Voice routing").

2. **Never substitute anything for a provider that cannot be built.** Not a cloud provider, which
   would spend the user's money and send their microphone somewhere they did not choose; and not
   the mock either, because a session that transcribes nothing while looking healthy hides the
   reason. A slot whose provider is unknown or unrunnable resolves to an `Unresolved*` provider
   that refuses BY NAME the first time anything asks it to work, and the resolution carries a
   `VoiceProviderSubstitution` recording what was asked for and why it could not run. That record
   is logged and handed to the caller to put in front of the user.

There is no search over the catalog that could land on a different tier, which is what makes rule 2
structural rather than a promise. The mock tier is selected, never substituted in: it is what an
unconfigured install runs on purpose, and it is what the tests and the dev harness drive.

Phase 05 added the concrete backends behind these rules: `providers/local/` (Whisper, Kokoro,
the Local Models Brain, plus the system voice through the OS speech engine),
`providers/hosted/` (OpenAI STT, TTS, and Brain, Anthropic Brain, ElevenLabs TTS, all through one
retrying and classifying transport), and
`providers/realtime/` for the speech-to-speech tier. Which engine fills which slot, and what each
one needs and sends, is declared once in `src/shared/acappella/provider-catalog.ts`, so the
capability gate, the registry, the credential layer, and the settings panel cannot drift apart.

API keys live in the OS keychain (`providers/credentials.ts`) and never in `settings.json`. Every
turn is timed per hop in `telemetry/turn-metrics.ts`; see [[latency-baseline]].

## Client model

Both clients are peers on [[voice-session-protocol]]. Neither owns session state.

|                  | Desktop renderer                                                                                                                       | iPhone                                                                                             |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Transport        | Electron IPC (`acappella:*` plus a push `acappella:event` channel)                                                                     | Authenticated WebSocket for signaling, WebRTC for media                                            |
| Audio capture    | Local device, or none in dev-harness mode                                                                                              | Device microphone over WebRTC                                                                      |
| Responsibilities | Render HUD state, transcript, dispatch narration; send `submitUtterance` / `interrupt` / `stopWord`; execute `remote:*` tab operations | Capture and play audio, render the project wheel from `agent-roster`, send the same three commands |
| State ownership  | None. Mirrors the event stream into `voiceSessionStore`.                                                                               | None.                                                                                              |

Because clients only mirror, a client can join mid-session and catch up: it reads `get-state` and
`get-roster`, then follows `seq` for gaps. A gap means the client missed events and should
re-read state rather than guess.

Transport choice for the phone leg is argued in [[adr-001-webrtc-transport]].

The desktop transport is `src/main/ipc/handlers/acappella.ts` plus the `window.maestro.voice.*`
preload namespace. Its channel table and the four properties that binding has to hold (lazy
construction, broadcast fan-out, the `ACappellaDisabled` gate, and a null snapshot before the
first start) are in [[voice-session-protocol]].

## Session lifecycle and the state machine

States: `idle | arming | listening | transcribing | routing | dispatching | speaking | interrupted | error`.

The legal transitions live in a `VOICE_STATE_TRANSITIONS` table in
`src/shared/acappella/session-state.ts`. An illegal transition throws rather than smearing state,
because a voice UI that is silently in two states at once is unfixable in the field.

```mermaid
stateDiagram-v2
	[*] --> idle
	idle --> arming: startSession
	arming --> listening: listen-start
	listening --> transcribing: final-transcript
	transcribing --> routing: brain.route
	routing --> dispatching: route-decision
	dispatching --> speaking: agent-reply
	speaking --> interrupted: barge-in
	interrupted --> listening: floor retained
	speaking --> listening: speak-end
	speaking --> dispatching: speak-end, reply still open
	dispatching --> listening: Conductor takes the next request
	listening --> idle: stop-word / stopSession
	arming --> error: provider unavailable
	routing --> error: no agent matched
	error --> idle: stopSession
```

### Barge-in and stop are different

This distinction is load-bearing and every phase inherits it:

- **Barge-in** cancels TTS and **keeps the floor**. The session goes `speaking -> interrupted ->
listening`. You talked over the assistant; it shuts up and keeps listening.
- **Stop word** ends the session and returns to `idle`. The floor is released.

Conflating them produces the single most annoying failure mode in voice interfaces: interrupting
the assistant hangs up on it.

## Error policy

Per the repo's Sentry policy, unexpected exceptions bubble. Only known failure modes are
classified into `session-error` events:

- `provider-unavailable`: a configured provider cannot start (model missing, no API key, device
  busy).
- `no-agent-matched`: the brain could not resolve a target and the conductor fallback is disabled.
- `dispatch-failed`: the renderer did not answer a `remote:newTab` within its timeout.

Anything else is a bug and should reach Sentry with context.

Two places have no caller to bubble to, so they report explicitly instead of rethrowing: the turn
pipeline (which runs from an STT callback) and the speech run (whose only caller is the reply
seam, and from there an IPC handler). Both call `captureException` with the session context, emit
`listen-stop(error)`, and park the session in `error`. Swallowing is not the point: an escaping
rejection there would reach the process handler stripped of session context AND leave the session
holding a floor nothing will ever hand back, which reads to the user as a frozen HUD.

## What Phase 01 deliberately does not do

- No network calls, no API keys, no model downloads. The mock tier proves the pipeline end to end.
- Enabling the Encore flag opens no device and starts no service. It only makes the Voice Setup
  surface reachable.
- No WebRTC yet. The transport decision is recorded now so the protocol is designed for it, but
  the phone leg is a later phase.

## Related

- [[voice-session-protocol]] - every event, payload, and direction.
- [[model-manager]] - the local model catalog, downloads, verification, and the capability gate.
- [[local-models]] - the core service A Cappella consumes for models, runtimes, speech-to-text
  engines, and the assigned Brain.
- [[packaging-notes]] - native runtimes, asar unpacking, entitlements, notarization, and the
  microphone permission.
- [[latency-baseline]] - the per-hop latency budget for each provider configuration, and how it is
  measured.
- [[adr-001-webrtc-transport]] - why WebRTC beats WebSocket plus Opus for the phone leg.
- [[adr-002-main-process-session]] - why the session is headless in main.
