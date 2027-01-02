---
type: specification
title: Device Speech
created: 2026-12-31
tags:
  - ios
  - voice
  - acappella
related:
  - '[[overview]]'
  - '[[connection-and-pairing]]'
  - '[[../architecture/acappella/transport-and-pairing]]'
---

# Device Speech

Send the desktop audio and get words back. Send it words and get audio back. The engines are the
ones the user picked for A Cappella on the desktop: a local model, OpenAI, ElevenLabs, or the system
voice. The app ships no recogniser and no voice, asks for no provider key, and does the same thing
whichever engine is behind it.

It runs on the WebSocket the app already has (`/<token>/ws`, the web interface's QR code), so it
works wherever that socket works, a Cloudflare quick tunnel included.

The types are in `src/shared/acappella/device-speech.ts`. The desktop half is
`src/main/acappella/device-speech.ts`.

## Device speech or a paired device

|                       | Device speech                          | [[connection-and-pairing\|Paired device]]     |
| --------------------- | -------------------------------------- | --------------------------------------------- |
| What it is            | Speech to text and text to speech      | The whole A Cappella session                  |
| Who decides what next | The app                                | The Conductor on the desktop                  |
| Audio                 | PCM in JSON, on the existing socket    | Opus over WebRTC                              |
| Quick tunnel          | Works                                  | Signaling only. Audio needs LAN, STUN or TURN |
| Second credential     | None                                   | A device token                                |
| Best at               | One utterance, or one reply, at a time | Hands-free talk, barge-in, a lossy network    |

An app with its own conversation screen wants the first. The WebSocket is not a call: it has no loss
concealment and a dropped socket ends the request in it.

## Is it there

Send `host_capabilities`. If `messages` in the reply lists `device_speech`, the desktop has it. A
desktop without it answers any `device_speech` frame with `echo`.

Then ask what it would use:

```json
{ "type": "device_speech", "payload": { "op": "status", "id": "q1" } }
```

```json
{
	"type": "device_speech",
	"payload": {
		"op": "status",
		"id": "q1",
		"enabled": true,
		"hearing": {
			"providerId": "parakeet-local",
			"label": "Parakeet (local)",
			"tier": "local",
			"ready": true
		},
		"speaking": {
			"providerId": "elevenlabs-tts",
			"label": "ElevenLabs (hosted)",
			"tier": "cloud",
			"ready": false,
			"reason": "Text-to-Speech: ...",
			"action": "..."
		}
	}
}
```

- `enabled: false` means A Cappella is off on the desktop. `hearing` and `speaking` are absent.
- When a direction is not `ready`, show its `reason` and `action`. Both are written for the user.
- `tier: "cloud"` means the user's voice, or the agent's words, go to that provider. Say so.
- Ask again when the app comes to the front. The user may have changed engines.

## Speaking

```json
{ "op": "speak", "id": "s1", "text": "The build passed." }
```

Answered with `audio` frames, then one `spoken`:

```json
{ "op": "audio", "id": "s1", "seq": 0, "sampleRate": 24000, "audio": "<base64>", "text": "The build passed." }
{ "op": "spoken", "id": "s1", "audioMs": 1240 }
```

- Audio is always 16-bit little-endian mono PCM at 24 kHz, whatever engine made it. Play frames in
  the order they arrive.
- A frame holds up to one second. `text` is on the first frame of each sentence.
- `voiceId` and `rate` are optional and default to the desktop's settings. `{ "op": "voices" }`
  lists the voices. An app that changes speed in its own player sends `"rate": 1`, or the speed is
  applied twice.
- Markdown is cleaned up on the desktop. Send the reply as it is, or send `"literal": true` when the
  app has done that already or the user asked to hear the exact text.
- 8,000 characters at most. Split a longer reply at paragraphs, and ask for the next part while the
  current one plays.

## Hearing

```json
{ "op": "listen", "id": "l1", "sampleRate": 48000, "agentId": "<the agent on screen>" }
{ "op": "hear", "id": "l1", "audio": "<base64>" }
{ "op": "finish", "id": "l1" }
```

Answered with `listening`, any number of `partial`, then one `heard`:

```json
{ "op": "partial", "id": "l1", "text": "fix the" }
{ "op": "heard", "id": "l1", "text": "Fix the failing test." }
```

- Audio is 16-bit little-endian mono PCM at the `sampleRate` you named, 8 to 48 kHz. 16 kHz is what
  the recognisers use, so it is the cheapest to send.
- Send `hear` as the microphone delivers it, about 100 ms at a time. Do not wait for `listening`:
  what arrives while a model loads is kept.
- `partial` is everything heard so far, not a delta. OpenAI sends partials only near the end.
- `agentId` is optional. Agent and tab names are given to the recogniser as hints, that agent's
  first.
- **The app decides when the user is done.** Send `finish` on release, or on silence.
- `heard` can be empty. Nobody spoke, and that is not an error.
- One `listen` at a time per socket, five minutes at most. One with no audio for 30 seconds is
  closed.

## Stopping

`{ "op": "cancel", "id": "s1" }` cuts off a `speak`, which answers with `spoken` and
`"cancelled": true`, or drops a `listen`, which answers with nothing. Drop frames that carry the id
of a request the app has cancelled: some are already on the way.

A closed socket cancels everything that was asked on it. After a reconnect, ask again.

## Errors

```json
{ "op": "error", "id": "s1", "code": "auth", "message": "...", "recoverable": true }
```

An `error` ends the request it names. Show `message`. `recoverable` says whether trying again can
help.

| `code`                                    | Meaning                                                            |
| ----------------------------------------- | ------------------------------------------------------------------ |
| `disabled`                                | A Cappella is off on the desktop                                   |
| `unavailable`                             | The engine cannot run: a model is not downloaded, a key is missing |
| `auth`, `quota`                           | The provider refused the desktop's key, or it is out of credit     |
| `network`, `timeout`, `server`, `request` | The provider could not answer                                      |
| `busy`                                    | This socket has a `listen` open, or eight `speak` requests         |
| `too-long`, `idle`                        | The `listen` limits above                                          |
| `bad-request`                             | The frame is malformed or over a limit                             |
| `failed`                                  | A fault on the desktop, which has reported it                      |

**Do not fall back to a provider of the app's own without asking.** The user chose where their voice
goes, and the desktop never swaps a local engine for a hosted one for that reason.

## Realtime

When the desktop is set to OpenAI Realtime, device speech uses OpenAI's Speech-to-Text and
Text-to-Speech on the same key. A realtime session is a conversation and cannot take one utterance.

## A client, whole

```ts
import type { DeviceSpeechReply } from 'src/shared/acappella/device-speech';

type On = (reply: DeviceSpeechReply) => void;

export function createDeviceSpeech(ws: { send(message: object): void }) {
	const open = new Map<string, On>();
	let next = 0;

	const send = (payload: object) => ws.send({ type: 'device_speech', payload });
	function start(payload: object, on: On): string {
		const id = `speech-${++next}`;
		open.set(id, on);
		send({ ...payload, id });
		return id;
	}

	return {
		/** Call for every `device_speech` frame. */
		receive(reply: DeviceSpeechReply) {
			open.get(reply.id)?.(reply);
			if (['spoken', 'heard', 'error', 'status', 'voices'].includes(reply.op))
				open.delete(reply.id);
		},
		speak: (text: string, on: On) => start({ op: 'speak', text }, on),
		listen: (sampleRate: number, on: On) => start({ op: 'listen', sampleRate }, on),
		hear: (id: string, audio: string) => send({ op: 'hear', id, audio }),
		finish: (id: string) => send({ op: 'finish', id }),
		cancel(id: string) {
			open.delete(id);
			send({ op: 'cancel', id });
		},
	};
}
```
