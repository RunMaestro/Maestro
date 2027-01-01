---
title: A Cappella (Voice Mode)
description: Talk to Maestro. Speak a request, have it routed to the right agent and tab, and hear the reply read back.
icon: microphone
---

A Cappella is Maestro's voice interface. You say something, Maestro works out which agent and which tab you meant, sends it there, and reads the reply back to you. You can drive it with a wake word, with a global hotkey from inside another application, or from a paired phone across the room.

It is a **front end for the agents you already have**, not a second assistant. It does not think about your code, it does not answer questions itself, and it never invents an agent to talk to. Every utterance ends up in an ordinary Maestro tab that you can scroll back through afterwards.

<Note>
	A Cappella is an **Encore Feature** and it is in **Beta**. It is off by default. While it is off, no
	microphone is opened, no model is downloaded, no hotkey is registered, no Bonjour advert is
	published, and no voice UI renders anywhere in the app.
</Note>

## Turning it on

1. Open **Settings** (`Cmd+,` / `Ctrl+,`) and go to the **Plugins** tab.
2. Find the **A Cappella** card and enable it. A confirmation sheet lists what the feature reads before anything is switched on. When you confirm, the **Set up voice** dialog opens (see [Downloading the models](#downloading-the-models)).
3. Select the card to open its detail pane. It has three sub-tabs: **Help**, **Settings**, and **Permissions**. The **Settings** sub-tab holds, in order, **Microphone**, **Voice setup**, **Voice Controls**, **Voice and Speed**, **Voice session**, **Captions**, **Idle timeout**, **Paired Devices**, **Voice diagnostics**, **Voice self-test**, and **Turn latency**. Manage voice model files in **Settings -> Models -> Library -> Speech**.

From the command line: `maestro-cli encore enable aCappella` (or `disable`). The aliases `a-cappella`, `acappella`, `voice`, and `voice-mode` also work.

Enabling the feature only makes those panels reachable. **Nothing is downloaded and no device is opened until you ask for it**: models arrive when you press Download, and the microphone opens at your first real session.

Turning A Cappella off ends the session, releases both hotkeys, and stops the wake word. Paired devices disconnect but stay paired. Downloaded models stay until you remove them.

While it is off, the `voice` command does not appear in `maestro-cli --help`, and its verbs refuse with: _A Cappella is switched off. Turn it on with "maestro-cli encore enable aCappella", or in Settings > Plugins._ Only the verbs that end or remove something still work: `voice stop`, `voice credentials list` and `clear`, `voice devices list`, `revoke`, `revoke-all`, `forget`, `disconnect`, `discovery`, and `turn-credential status` and `clear`, and `voice wake list`, `stop`, and `remove`.

<Note>
	**The session always runs on the desktop.** In the [web interface](./remote-control), the
	microphone button makes the browser the desktop's microphone and speaker: you talk into the
	browser and hear the reply there, while speech to text, routing, and the voice stay on the
	desktop. See [Voice in the web interface](#voice-in-the-web-interface). A Cappella cannot be
	switched on from a browser.
</Note>

![A Cappella settings and Voice Setup](./screenshots/acappella-voice-setup.png)

## Where your audio goes

The privacy statement in **Voice setup** is computed from the active providers and updates when you change them. It reads one of: _Audio stays on this machine._, _Audio is sent to OpenAI._, or _Audio stays on this machine. Text is sent to ..._ naming each destination. It also notes that your agents use the providers configured for each agent. It does not name your own computers: a Brain on a local model can run on one you added to the [Maestro Pool](./local-models#maestro-pool), and then the text goes there. **Voice and Speed** also shows where reply text goes for the active speech engine, including OpenAI Realtime when Cloud is selected.

Choose a preset in **Voice setup**:

| Preset                                                    | Providers                                                                                                        |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **On this Mac** (**On this computer** on other platforms) | Local Parakeet transcription, built-in routing, and the system voice. Clears the Voice routing model assignment. |
| **Cloud**                                                 | OpenAI Realtime hears you and answers, in an OpenAI voice or in your own. Microphone audio goes to OpenAI.       |
| **Custom**                                                | Pick Transcription, Brain, and Voice independently, including ElevenLabs and VoiceStudio.                        |

Cloud preserves your custom provider choices so you can return to them with Custom. Existing mixed configurations open as Custom without rewriting settings. The local preset restores the default providers; it keeps voice speed, volume, and unrelated model assignments.

There are three independent slots plus one alternative pipeline shape. **Custom** shows them as **Transcription**, **Brain**, and **Voice**:

| Slot (Custom label)                | What it does                                              | Default                    |
| ---------------------------------- | --------------------------------------------------------- | -------------------------- |
| Speech-to-Text (**Transcription**) | Turns what you said into words                            | Parakeet (local)           |
| Conductor Brain (**Brain**)        | Decides which agent and tab you meant, and shapes replies | Built-in (keyword routing) |
| Text-to-Speech (**Voice**)         | Turns the reply into sound                                | System voice (built in)    |

From the command line, `maestro-cli voice providers list` shows what each slot runs and what it could run. `maestro-cli voice providers set <slot> <provider-id>` picks one: the slot is `stt`, `tts`, `brain`, or `realtime`, or use `pipeline` with `cascade` or `realtime`.

![Voice Providers panel with the audio destination statement](./screenshots/acappella-voice-providers.png)

Each slot is configured and validated on its own. A missing speech model does not stop you using a hosted Brain, and **no path anywhere silently substitutes one provider for another**. If a slot cannot run, the session refuses with a specific reason instead of quietly routing your microphone somewhere you did not choose.

### The providers, and what leaves your machine

| Provider                                | Id                     | Slot            | Leaves this machine                    |
| --------------------------------------- | ---------------------- | --------------- | -------------------------------------- |
| Parakeet (local)                        | `parakeet-local`       | Speech-to-Text  | Nothing                                |
| Whisper (local)                         | `whisper-local`        | Speech-to-Text  | Nothing                                |
| Local Models Dictation                  | `dictation-local`      | Speech-to-Text  | Nothing (the local Dictation model)    |
| OpenAI (hosted)                         | `openai-stt`           | Speech-to-Text  | **Your audio**, to OpenAI              |
| Microphone check (no transcription)     | `echo-stt`             | Speech-to-Text  | Nothing                                |
| System voice (built in)                 | `system-tts`           | Text-to-Speech  | Nothing                                |
| Kokoro (local neural voice)             | `kokoro-local`         | Text-to-Speech  | Nothing                                |
| VoiceStudio (local voices)              | `voicestudio-tts`      | Text-to-Speech  | Nothing                                |
| OpenAI (hosted)                         | `openai-tts`           | Text-to-Speech  | The reply text, to OpenAI              |
| ElevenLabs (hosted)                     | `elevenlabs-tts`       | Text-to-Speech  | The reply text, to ElevenLabs          |
| Built-in (keyword routing)              | `mock-brain`           | Conductor Brain | Nothing                                |
| Local model                             | `qwen3-local`          | Conductor Brain | Nothing                                |
| Model endpoint                          | `endpoint-brain`       | Conductor Brain | Your transcripts, to your model server |
| OpenAI (hosted)                         | `openai-brain`         | Conductor Brain | Your transcripts, to OpenAI            |
| Anthropic (hosted)                      | `anthropic-brain`      | Conductor Brain | Your transcripts, to Anthropic         |
| Mock (typed input), Mock (silent)       | `mock-stt`, `mock-tts` | Any             | Nothing (no microphone, no model)      |
| **OpenAI Realtime** (speech-to-speech)  | `openai-realtime`      | All three       | **Your audio**, to OpenAI              |
| **OpenAI Realtime with your own voice** | `openai-realtime-text` | All but Voice   | **Your audio**, to OpenAI              |

The **Local model** and **Model endpoint** Brains are not picked by id: they follow the model assigned to the **Voice routing** task (`maestro-cli models assign voice-routing <source>`).

**The defaults need one download and no key.** Speech recognition is Parakeet on this machine: fast, English-only, and it gets names, casing, and punctuation right. Whisper stays in the list as a smaller, less accurate alternative. Replies are spoken by the voice already built into your computer (`say` on macOS, the Windows speech API, `espeak-ng` on Linux). Routing is the built-in keyword router: it sends an utterance to the agent you named, or to the agent you are talking to, and reads the first sentences of the reply back as written. Switch the Brain to a hosted model when you want it to understand a request rather than match a name.

**One OpenAI key runs the Cloud preset.** To combine hosted transcription or routing with ElevenLabs, VoiceStudio, or another voice, choose Custom.

**Realtime is a pipeline shape, not a fourth slot.** Choosing it replaces the slots with one OpenAI session, in exchange for your audio going to OpenAI. In **Cloud**, choose who speaks: **OpenAI voice** has the same service speak the reply, and **My own voice** has OpenAI write the reply while the Text-to-Speech provider you pick (ElevenLabs, for example) speaks it. From the command line, set `realtime` to `openai-realtime` or `openai-realtime-text`. Only audio from when you start to speak until you stop is sent; a quiet room stays on this machine.

Hosted providers need an API key, entered in **Voice setup** beside the provider that needs it, with **Save**, **Test**, **Remove**, and a **Get a key** link. Keys are stored per service in the operating system keychain only, never in a settings file, and **Test** asks the service whether the key works. From the command line, `maestro-cli voice credentials` manages the same keys for `openai`, `elevenlabs`, and `anthropic`: `list` (never prints a key), `set <service>` (reads the key from standard input, so it stays out of shell history), `test <service>` (add `--stdin` to test a key before storing it), and `clear <service>`.

### Choosing a voice

The **Voice** list in **Voice and Speed** shows the voices offered by the selected speech engine. When metadata is available, filter by **Gender**, **Language**, or **Region**. Missing metadata appears as **Unknown**. Filtering leaves your current voice selected, even when it is hidden from the list. **Clear filters** restores the full list. Each voice has a **Preview** button that speaks one fixed line, so two voices can be compared on the same words.

OpenAI closes its speech service on January 6, 2027, so **OpenAI (hosted)** now speaks through OpenAI's Realtime API with your same key. Two voices are new, **Cedar** and **Marin**. **Fable**, **Nova**, and **Onyx** do not exist there: if you used one, voice speaks as **Alloy** until you pick another. The fastest speed is 1.5.

From the command line: `maestro-cli voice voices list`, `maestro-cli voice voices studio` (does the local VoiceStudio answer), `maestro-cli voice voices set <voice-id>`, and `maestro-cli voice voices preview [voice-id] [--text <text>]`. A preview is refused while a session is live.

### VoiceStudio voices

Configure VoiceStudio under **Settings -> Models -> Sources -> VoiceStudio**. Set the **Local service URL**, **Speech engine** (default `voxcpm2`), and **Sampling seed** (default 11), then use **Check connection** and **Save source**. The default URL is `http://127.0.0.1:3900`; only loopback addresses are accepted. Maestro connects to an existing VoiceStudio service and does not start it.

Choose **Custom** in **Voice setup**, select **VoiceStudio** for Voice (`maestro-cli voice providers set tts voicestudio-tts`), then select a profile in the **Voice** list of **Voice and Speed** (`maestro-cli voice voices set <name>`). **Refresh voices** reloads the profiles. A profile name must be unique; Maestro stores the name so it survives profile exports and imports. If the service or selected profile is unavailable, the session reports the problem instead of switching voices. Source changes made during a voice session apply after it ends.

### Recognition vocabulary

The current agent, agent names, tab titles, and the word "Maestro" provide recognition hints automatically, up to 128 terms. Custom terms have no field in Settings; add them from the command line, for example `maestro-cli settings set acappella.providers.vocabulary '["Kubernetes","Postgres"]'`. Recognizers that support vocabulary prompts (OpenAI hosted transcription) receive these terms; this does not change where recognition runs. The optional **Dictation vocabulary correction** assignment under **Settings -> Models -> System One** (`maestro-cli models assign dictation-cleanup local:<model-id>`) also checks finalized voice transcripts. It is off by default and preserves the original text when correction fails or is ambiguous.

<Note>
	The **wake word is always local and never optional**. While only the wake detector is running, no
	audio frame reaches a hosted provider, whichever speech-to-text engine you picked. That is enforced
	in the type system and re-checked at runtime, not left to discipline.
</Note>

<Note>
	The Conductor Brain can also be a model on one of your own model servers (Ollama, LM Studio, any
	OpenAI-compatible endpoint). Add the server in **Settings > Models > Sources**, and its models appear
	in the **Conductor Brain** picker. Picking one assigns it to the Local Models **Voice routing**
	task, so the picker and that task always show the same choice. Your transcripts are then sent to
	that server, and the privacy statement in Voice setup names it. See
	[Voice routing](./local-models#voice-routing).
</Note>

<Note>
	**Kokoro**, a neural voice that runs on this machine, is a Text-to-Speech choice once you download
	it (326 MB, from [Local Models](./local-models#the-neural-voice)). The system voice stays the
	default because it needs no download. A **local model** can be the Conductor Brain: download
	**Qwen3.5 4B** in [Local Models](./local-models#the-small-text-models) and pick it under Conductor
	Brain. It sends a request to the agent you name in about a second, and nothing leaves this
	machine. The smaller Qwen3 1.7B is not offered there, because it does not.
</Note>

### Live mode (early version)

**Live mode** in **Voice setup** is off by default. With it on, what you say in Conductor or Agent mode goes to one ongoing OpenAI conversation, which remembers what you said before. The voice panel shows **Live** beside its state while live mode answers.

Your voice goes only to the Speech-to-Text engine you chose, as it does without live mode. OpenAI receives your words as text, the names of your agents and tabs, and the text of a tab only when you ask about that tab. The privacy statement names OpenAI. The connection opens when the voice session starts, and carries nothing of yours until you speak.

- **Conductor mode:** it answers you, hands work to any agent, reads a tab you ask about, and runs a Maestro command when you ask for one.
- **Agent mode:** it only picks the tab. Your agent gets your words and answers.
- **Tab mode:** your words go to the tab as you said them. No live model is asked.
- A paired phone does not use live mode yet. What it hears runs as a command.
- Maestro itself tells you who has your work, after it is delivered. The model is not allowed to say so: a sentence that claims it is replaced with what Maestro knows. It converses in English only: a line in another language, or in doubt, is handled as a command instead.
- **Model:** `gpt-realtime-2.1`, or `gpt-realtime-2.1-mini`, which costs less but does not know what you heard after an interruption.
- **Talk over it** and it stops, knows which words you heard, and goes on from there. If Maestro hears its own voice from the speaker, it does not take it for you: it says the rest of its answer, and tells you on screen. Where the microphone hears the speaker, speak clearly louder than it to stop an answer. Headphones or a lower volume help. Say only **"Stop"** and it is silent, with no reply. If the connection to OpenAI drops, it opens another and keeps the thread.
- **Limit per session:** $20 unless you change it. At the limit Maestro says so and goes back to commands. `maestro-cli voice status` shows what the session has spent.

The setting keys are `acappella.controls.liveMode`, `liveModel` and `liveLimitUsd`.

## Downloading the models

Every time you switch A Cappella on, Maestro offers to set it up: the **Set up voice** dialog lists
what voice needs, what each piece costs, and a single **Download** button that shows the size. That
one button fetches both the models and the engine that reads them, because a model without its
engine does nothing. Nothing is fetched until you press it, and **Later** is a real answer - voice
stays enabled and unconfigured, and every refusal afterwards names the missing piece rather than
saying "voice unavailable". **More options** shows the pieces one by one. When everything is in
place, the dialog says _Voice is ready. Open it from the microphone in the composer, or say your
wake word._

To reopen the dialog at any point, run **Set Up Voice Models** from the command palette, or
`maestro-cli open voice-setup`. To see and fetch the same set from the command line, run
`maestro-cli voice setup` (it downloads nothing) and `maestro-cli voice setup --download`.

If a session starts before the models are in place, the HUD shows **Voice setup needed** with a
**Set up voice** button that downloads what is missing.

The system voice and the built-in router download nothing. To manage these models alongside the
embedding, classifier, and text models other features use, open **Settings -> Models -> Library ->
Speech** (the **Manage voice models** button on the **Microphone** card goes there), or see
[Local Models](./local-models).

<Warning>
	**The engine is downloaded, not bundled.** Speech recognition and the wake word run on ONNX
	Runtime, which does not ship inside the installer: it is about 100 MB that nobody who leaves voice
	switched off should have to carry. The Set up voice dialog fetches it from a pinned release checked
	against a hash recorded in the app, and it is listed alongside the models so the size on the button
	is the size you actually download.
</Warning>

| Model                       | Role           | Size     | License         |
| --------------------------- | -------------- | -------- | --------------- |
| Parakeet TDT 0.6B (English) | Speech-to-Text | 661.3 MB | CC-BY-4.0       |
| openWakeWord Base           | Wake word      | 2.4 MB   | Apache-2.0      |
| Hey Jarvis                  | Wake word      | 1.3 MB   | CC-BY-NC-SA-4.0 |

The dialog offers them as one bundle, **Local speech**, and the button always shows the total of what is still **missing** rather than the size of the whole set. The models come to about 634 MB and the ONNX Runtime engine to about 108 MB, so the first download is roughly 740 MB. Whisper Base (English) (208.5 MB, Apache-2.0) is offered in **Settings -> Models -> Library -> Speech** if you pick it as your recogniser, and Kokoro (326 MB) if you pick it as your voice.

Every file is downloaded from a pinned revision and checked against a SHA-256 recorded in the app, so a model that was tampered with in transit fails to install rather than quietly running.

### Disk usage and getting the space back

Models install under `models` inside Maestro's user data directory. The voice models are listed in **Settings -> Models -> Library**, with every other model Maestro can run, and that is where you remove them. It is the same install: a model downloaded from either place shows in both, and the Library shows which voice slot or task uses each one. See [Local Models](./local-models).

Your own wake phrase recordings are kept separately, under `acappella/wake-phrases` in the user data directory, and paired devices under `acappella/devices.json`.

## Wake word and stop word

Both live in **Voice Controls**.

### Wake word

- The **Wake word** switch is **off** by default. The wake word always runs on this machine, even when speech-to-text is hosted, and no audio leaves your computer until the phrase actually fires.
- **Phrase**: default **"Hey Jarvis"**, the phrase a trained detector ships for. **Reset** restores it after an edit. Say it and a Conductor session opens without stealing focus from whatever you are working in. It is not listened for while a session is live. From the command line: `maestro-cli settings set acappella.controls.wakePhrase "hey scout"`.
- **Detection** picks how the phrase is heard. **Trained model** (the default) is tiny and nearly free on the CPU, but it only knows phrases it has a model for: "hey jarvis" out of the box, plus any phrase you [train from your own voice](#training-your-own-wake-phrase). **Transcription** works for any phrase you type with no training: the local speech model transcribes each burst of speech and matches the phrase in the text, at the cost of keeping that model loaded (about 1 GB) while hands-free is on.
- **Sensitivity** is a single slider from 0 to 1, default 0.5. Higher fires more easily.
- **Test** runs the detector with no session behind it, so you can tune the sensitivity by saying the phrase instead of guessing, restarting, and guessing again. A test run closes the microphone on its own after 15 seconds. From the command line: `maestro-cli voice wake test [phrase] [--seconds <1-60>] [--sensitivity <0-1>]` (10 seconds by default; the sensitivity is tried, not saved).
- **Per-agent phrases.** Use **Add agent** to choose an agent and give it a phrase, or set it in the agent's **Edit Agent** dialog under **Voice Wake Phrase**. **Remove phrase** clears it. From the command line: `maestro-cli voice wake-phrase list`, `set <agent> <phrase>`, and `clear <agent>`.

<Warning>
	**Per-agent phrases are saved but not yet listened for.** In this build the detector hears only
	the main **Phrase**, and a wake always opens a Conductor session. To reach one agent by voice, say
	the main phrase and name the agent, or use the **Talk to Current Agent** hotkey.
</Warning>

The trained-model engine needs the openWakeWord front end (2.4 MB) plus the phrase's own detector: the 1.3 MB download for "hey jarvis", or the one you trained. If either is missing, or the phrase has no detector, **Test** says exactly which instead of listening to nothing.

![Wake word settings, with a slot reporting exactly which model it is missing](./screenshots/acappella-wake-word.png)

### Training your own wake phrase

Any phrase can be a wake phrase if you teach it to Maestro. Type the phrase, press **Train** under it, and work down the dialog:

1. **Say the phrase.** Press **Record** and say the phrase, wait a second, and say it again. Every time you say it becomes one recording; there is no button per take. About 20 is the target, 8 is the minimum, and 60 is the most kept. **Stop** ends the recording, **Record more** adds to it, and **Remove last** drops a take that was a cough. A take shorter than a quarter second or longer than 2.5 seconds is refused (_Too short to be the phrase. Say it again._), and a recording left idle closes after 45 seconds.
2. **Read this aloud.** About 30 seconds of ordinary speech (12 is the minimum). This is how Maestro learns what is NOT the phrase. The passage uses each word of your phrase separately, never the whole phrase, so "hey, how is it going" does not wake it. Do not say the whole phrase in this step. **Start over** discards the passage.
3. **Train.** It takes a few seconds. Nothing is downloaded or uploaded. **Train again** retrains after you add recordings.

The result is one of three verdicts, with the numbers behind it:

| Verdict                              | What it means                                                                                                       |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Stands well apart from other speech  | Every recording sounds more like the other recordings than anything in the passage does, with room to spare.        |
| Usable. Expect to adjust sensitivity | They are apart, but not by much. Use **Test** and the sensitivity slider.                                           |
| Too close to other speech            | Something in the passage sounds as much like the phrase as the phrase does. Record more, or choose a longer phrase. |

Press **Test** in the dialog to try it straight away, and **Improve** later to add recordings and train again. Training always uses every recording you have made.

Things worth knowing:

- **It learns your voice.** It compares what the microphone hears with your own recordings, so it mostly responds to you and may not respond to someone else saying the same words. A downloaded phrase like "hey jarvis" was trained on thousands of voices and works for anyone.
- **Longer phrases work better.** Two or three words with distinct sounds ("hey maestro", "okay scout") stand apart from ordinary speech far more than one short word does.
- **Your recordings stay on this machine.** They are kept, so that adding more next week retrains from all of them, and they are never sent anywhere. **Delete recordings and model** in the dialog removes them, and works even with voice switched off.
- **Detection must be set to Trained model.** Transcription matches the phrase in text and does not use what you trained.
- **A trained phrase outranks a downloaded one.** If you train "hey jarvis" yourself, your recordings are what is used.

From the command line, `maestro-cli voice wake` does the same things. `record [phrase]` and `stop` use the microphone (add `--other-speech` to record the passage instead), `add <phrase> <files...>` takes WAV files instead (up to 32 MB each; `--other-speech` marks them as the passage), `undo` drops the newest take, `clear-background` drops the passage, and `train`, `status`, `list`, and `remove <phrase>` do what their names say. See the [CLI guide](./cli#voice).

### Stop word

The stop word is a separate control in its own card, because it is a different action from interrupting.

|             | Barge-in (just start talking)   | Stop word     |
| ----------- | ------------------------------- | ------------- |
| Means       | "stop talking, I am still here" | "we are done" |
| Speech      | Cancelled                       | Cancelled     |
| Microphone  | Stays open                      | Closes        |
| The session | Keeps going                     | Ends          |

- The **Stop word** switch is on by default, with **Stop phrase** **"maestro stop"**.
- **"nevermind" is always armed and cannot be edited.** A stop word you have to remember is not a stop word, so this one is the same in every install.

<Warning>
	**The spoken stop word is not heard from the desktop microphone in this build.** The settings are
	saved, but only a [paired device's](#pairing-a-phone) stop control ends a session this way today.
	On the desktop, end the session with `Esc`, the second press of a voice hotkey, or
	`maestro-cli voice stop`.
</Warning>

Wake phrases are only listened for while the session is cold, so saying the wake word mid-answer can never stack a second session on top of the first.

### Interrupting a reply (barge-in)

Start talking over a reply, press the HUD's stop square, press a voice hotkey while it speaks, or run `maestro-cli voice stop-reply`. Speech stops and the session keeps going. A sound in the first quarter second of a reply is ignored, so the reply's own start does not cut itself off. So is a sound in the first second after the microphone opens. Talking over the end of a reply that is still playing silences it too.

### Speaking to several agents without waiting

In **Conductor** mode Maestro says who has your request, and in which tab, as soon as it is delivered: "Backend is on it, in Auth." If that agent is busy it says so instead, and sends the request when the agent is free. The agent then does not hold the conversation while it works. If an answer has not started after 8 seconds, or the agent goes quiet partway through one, Maestro flashes _Backend is on it. You will hear its answer when it is done._ and listens for your next request. When the agent finishes, its answer is read out at the next quiet moment, starting with its name: "From Backend: all tests pass." After that, "tell me more" is about that answer. If the agent hit an error, you hear the error in its own words. If the voice session itself fails, this computer says why aloud. **Background completions** set to **Never** turns this off, and the session waits for each answer.

In **Agent** and **Tab** mode the session waits for the agent. After 20 quiet seconds it says _It is still working on that one._ and keeps waiting. If you switch to another agent meanwhile, a spinner keeps naming the agent that has your request: in the captions, in the voice panel and HUD, and on that agent's row in the Left Bar.

### Follow-ups

With [System One](./local-models#voice-routing) as the router, you do not have to name the agent again. "Great, push it", "why did it break?" or "now add a test" goes to the tab whose answer you just heard. Naming another agent, or asking for a new tab, goes there instead.

### Talk in the room

With **Hands free** listening and System One as the router, Maestro checks whether speech was meant for it before it sends anything to an agent. Talk between people in the room is not sent. The HUD flashes _Not sent: it sounded like room talk. Say it again to send it._ Say the same thing again within 30 seconds and it goes through. If the check gives no answer, the words are sent. Another router makes no such check: use **Wake word** mode or shut the microphone when other people are talking.

## Who you are talking to

A session is in one of three modes, shown as **Tab / Agent / Conductor** under the HUD's header. Click one to switch, or press `Tab` while the HUD is up to step to the next one (`Shift+Tab` steps back); the session keeps running and the new mode applies from the next thing you say. A completion popup, a shell line, and an editor that indents with `Tab` all keep the key. From the command line: `maestro-cli voice scope <conductor|agent|tab> [--agent <id>] [--tab <id>]` (the active agent and selected tab by default).

Tab and Agent need an agent to talk to. With none open, the switch flashes _Open an agent first_. If the tab a Tab session is talking to is closed, the session says: _The tab this voice session is talking to no longer exists. Switch to Agent mode or pick another tab._

| Mode          | Where your words go                                                                                                                                                                                    | Who decides                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| **Tab**       | One tab, word for word. Naming another agent is just part of the message. A whole interface command ("next tab") moves the window instead: see [Commands in every mode](#commands-in-every-mode).      | Nobody: the Conductor is skipped entirely, which also makes it the fastest    |
| **Agent**     | One agent. The current tab, a new tab ("open a new tab about the auth bug"), or a tab you name ("back to the migration tab"). Never another agent. A whole interface command moves the window instead. | The Conductor picks the tab, never the agent, and never answers for the agent |
| **Conductor** | Any agent and any tab. "Ask the backend agent to run the tests" goes to the backend agent. It also drives Maestro itself: see [Driving Maestro by voice](#driving-maestro-by-voice).                   | The Conductor picks both, and asks when it is unsure                          |

Switching binds to what is on screen: **Agent** means the agent you are looking at, and **Tab** means the tab in front of it. Clicking the mode that is already on does the same thing, which is how you point a session at what you are looking at when it was opened somewhere else. The header always names where the next sentence will land.

**Tab** and **Agent** then follow you. Click another agent and Agent mode talks to that one; click another tab, or another agent, and Tab mode talks to the tab now in front. Looking at a file, terminal, or browser tab does not move anything: the conversation behind it is still the one you are talking to. **Conductor** mode is bound to nothing, and a conversation about a document stays with its document, so neither moves.

#### Going through your tabs in Tab mode

Open an unread tab, say its next step, and move on at once. You do not have to wait for anything:

- **A sentence belongs to the tab where you started to say it.** Change tabs while you are still talking and the sentence finishes for the first tab. The header names that tab until the sentence is done.
- **Moving on sends it.** The send wait is for staying on a tab. Two tabs never share one message.
- **One breath can do both.** End the sentence with a move and it is sent first: "Tell it to run the tests, next unread" sends _Tell it to run the tests_, then opens the next unread tab. The moves are "next unread" and "previous unread" (with or without "tab" or "agent"), "next tab", "previous tab", "next agent", and "previous agent". Say one last, after a short pause or a comma. Anything else ("explain what the button does for next unread") is sent whole and you stay where you are. If the message cannot be sent, you also stay. This needs **Commands in every mode**, like a move said on its own.
- **You can speak again straight away.** A sentence said while the last one is being sent waits its turn, with its own tab.
- **Answers stay in their tabs.** The answer from a tab you left is not read out. The tab is marked unread.
- **A busy tab holds its own message.** It goes when that tab is free, and other tabs do not wait for it. **Hold while busy** does not shut the microphone on a tab you have just opened.

Each send shows a check mark with the tab's name for two seconds, with a quiet tick and no spoken reply. If a send fails, voice names the tab and the session goes on.

A session started from the [Quick Chat](./quick-chat#talking-to-it) window's microphone is outside these three modes. It is locked to that chat: every sentence is sent to it word for word, the switch does not apply, and it ends when the Quick Chat window is put away. Tap the microphone to start or end it, or hold it to talk. From the command line: `maestro-cli voice start --quick-chat` (pick its agent with `maestro-cli quick-chat agent <id>`); `voice scope` is refused for it. If Quick Chat is switched off, the microphone says _Quick Chat is turned off. Turn it on in Settings > Plugins to talk to it._

The **Talk to group chat** button in a Group Chat binds voice to that room's moderator. Spoken requests use the same queue and read-only choice as typed messages. Only the moderator's final reply is spoken; participant replies remain in the chat. The HUD shows **Group Chat** and names the room, and keeps that destination fixed. If the room cannot take the request you hear why: _This group chat no longer exists._, _The group chat queue is paused. Resume it in Group Chat._, or, after 30 minutes, _The group chat is still working. Its reply remains in the chat._

How a session starts decides its first mode: the **A Cappella** microphone in the Left Bar footer, the **Talk to Maestro** hotkey, the wake word, and the HUD's **Talk** button on a fresh start open in **Conductor** mode; the **Talk to Current Agent** hotkey and the Left Bar right-click menu open in **Agent** mode. The agent composer microphone always opens in **Tab** mode, on the tab you are looking at. After that, the HUD's talk button reopens in whatever mode you last used.

From the command line, `maestro-cli voice start` opens a session on the Conductor by default. Add `--agent <id>` for an agent, `--tab <id>` for one tab (`active` for the selected tab), `--conductor`, `--document <path> --agent <id>` for a document, or `--quick-chat`. Add `--paused` to open with the microphone shut, as push-to-talk does.

### Driving Maestro by voice

In **Conductor** mode A Cappella is also an operator for Maestro itself (and in Tab and Agent mode for the commands it is sure of: see [Commands in every mode](#commands-in-every-mode)). Say what you want the window to do and it does it, the way a click, a shortcut, or `maestro-cli` would. Nothing is sent to any agent. It can run everything the command palette lists, open every dashboard and modal, move between agents and tabs, fold the side panels, open files, and drive a browser tab.

You do not need the exact words. "Collapse the left panel", "hide the sidebar", and "close the agent list" are the same command. The table shows examples, not a fixed list.

| Say                                                                                                                  | What happens                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "go to the backend agent", "switch to frontend", "take me to sketch book"                                            | Selects that agent and its current tab. A name the recogniser got nearly right still works                                                                                                                                                                                                                                                          |
| "go to the auth bug tab"                                                                                             | Selects the tab with that name, on whichever agent has it                                                                                                                                                                                                                                                                                           |
| "next unread", "show me the next unread message", "what's next"                                                      | The **Next Unread Tab** / **Previous Unread Tab** shortcut. Says where it landed, or _Nothing unread._                                                                                                                                                                                                                                              |
| "next agent", "agent up", "next tab", "go back a tab", "one tab to the right", "next"                                | The **Next Agent** / **Previous Agent** and **Next Tab** / **Previous Tab** shortcuts                                                                                                                                                                                                                                                               |
| "agent three", "third agent", "last agent", "tab two", "second tab", "first tab"                                     | Lands on the agent or tab at that place. Agents count the rows **Next Agent** walks, so the Left Bar's filters apply; tabs count the tab strip as drawn, as Cmd+1 to Cmd+9 do. Past the end it says how many there are: _There are only 4 agents._                                                                                                  |
| "next tab twice", "next agent two times", "previous tab three times", "next unread twice"                            | Walks that many times, up to five. A count fits only a walk: "close this tab twice" is not a command                                                                                                                                                                                                                                                |
| "again", "do that again", "once more", "same again", "one more time"                                                 | Runs the last command again, when it was a walk, a place, or a panel toggle. After anything else (closing a tab, opening something) it is not a command and goes on as speech. Forgotten when the session ends, when you switch mode, or once you send an agent a request                                                                           |
| "collapse the left panel", "open the right panel", "hide both panels", "collapse the panels", "zen mode"             | Opens or closes the Left Bar and the Right Bar                                                                                                                                                                                                                                                                                                      |
| "show history", "show me the files", "go to the auto run tab"                                                        | Opens the Right Bar on that tab                                                                                                                                                                                                                                                                                                                     |
| "show running agents", "switch agents"                                                                               | Opens the agent switcher                                                                                                                                                                                                                                                                                                                            |
| "show the session log", "go to the memory view", "open the usage dashboard", "pull up Maestro Cue"                   | Opens that dashboard or modal, by the same names `maestro-cli open` takes. A switched-off feature is refused by name                                                                                                                                                                                                                                |
| "go to graph view", "show me the git diff", "star this tab", "restore the tab", "open a file"                        | Runs that command palette entry. Anything the palette lists can be said                                                                                                                                                                                                                                                                             |
| "open the file read me dot md", "open package.json", "open the readme"                                               | Opens the best match in the agent's files, as Fuzzy File Search would                                                                                                                                                                                                                                                                               |
| "new tab", "fresh tab", "new terminal", "open a browser", "open github dot com"                                      | Opens a chat tab, a terminal tab, or a browser tab (at that address, or your browser home page) on the agent in front                                                                                                                                                                                                                               |
| "go to github dot com", "navigate that browser tab to docs dot runmaestro dot ai", "google rust lifetimes"           | Points the browser tab in front at that address or search. Opens a browser tab when none is in front                                                                                                                                                                                                                                                |
| "close this tab", "kill this tab"                                                                                    | Closes the chat or browser tab in front                                                                                                                                                                                                                                                                                                             |
| "close that", "dismiss", "escape", "never mind", "cancel that"                                                       | Closes the modal or dashboard on top, like the Escape key. It never closes the Voice HUD                                                                                                                                                                                                                                                            |
| "run npm test", "type git status"                                                                                    | Types the command into the terminal in front (or a new one). "Type" leaves it for you to check. "Run" presses Enter in Push-to-talk; in Open mic and Wake word it types the command and asks first: say "yes" to run it, "no" to leave it typed, or press Enter yourself                                                                            |
| "dictate see you at three", "type auth bug here", "type auth bug in the box", "... into the field"                   | Types the words into the box that has focus (a search field, a rename box, a commit message), or the chat composer of the tab in front when no box has focus. Nothing is sent. The words keep the punctuation the recogniser wrote. A bare "type check the repo" or "write a test" is a request for an agent, not this. A paired device cannot type |
| "dictate looks good to me and send it"                                                                               | Types the words the same way, then submits the box (or sends the composer's message)                                                                                                                                                                                                                                                                |
| "start dictating", "dictation mode", "dictate" (alone)                                                               | Turns on [dictation mode](#dictation-mode): every sentence after it is typed into the box that has focus until you say "stop dictating"                                                                                                                                                                                                             |
| "send it", "scratch that", "hold on" (alone, while words are waiting)                                                | Sends the waiting words now, drops them, or keeps them open longer. See [The adaptive send wait](#the-adaptive-send-wait)                                                                                                                                                                                                                           |
| "literally next tab", "verbatim ...", "say exactly ..."                                                              | The escape word: the rest of the sentence is sent as words, never run as a command. See [Commands in every mode](#commands-in-every-mode)                                                                                                                                                                                                           |
| "unread only", "show unread agents", "unread tabs", "show everything"                                                | Turns the Left Bar and tab-strip unread filters on or off                                                                                                                                                                                                                                                                                           |
| "where am I", "what's running", "who is working"                                                                     | Says the agent and tab in front, or names every agent that is working right now                                                                                                                                                                                                                                                                     |
| "how many unread tabs do I have", "which agents are idle", "do I have any drafts", "how many tabs does backend have" | Answers out loud from what Maestro shows now. See **Questions about Maestro** below                                                                                                                                                                                                                                                                 |
| "ask every idle agent to run the tests", "go to every agent that has worktrees and ask it to clean up"               | Names the agents and asks for a _yes_, then sends each one the request. See **One request for many agents** below                                                                                                                                                                                                                                   |
| "back to the conversation about the migration", "new tab on backend"                                                 | The Conductor finds the tab (or opens a new one) and lands you on it without sending anything                                                                                                                                                                                                                                                       |

**Several commands in one breath.** Join up to four with "and" or "then", or say them one after another: "collapse the left panel and open the right panel", "go to backend and open a new terminal", "next tab, next tab". They run in order and stop at the first one that fails. If any part is a request for an agent ("go to backend and tell it to run the tests"), the whole sentence is a request and is sent to that agent.

**Questions about Maestro.** In Conductor mode, ask how many, which, or whether there are any, about your agents, tabs, chats, terminals, browser tabs, groups, group chats, drafts, and queued messages. Add a state (unread, working, idle, error, starred, bookmarked, snoozed, on Auto Run, with worktrees) or an agent ("on backend", "on this agent"). Maestro reads the answer from the window and says the number, then a few names. No model is needed. In Tab and Agent mode the question goes to the agent as words. A question Maestro cannot read this way goes to the Conductor. `maestro-cli nav overview` prints the same facts.

**One request for many agents.** In Conductor mode, say who and what: "ask every idle agent to run the tests", "tell all agents in the Clients group to commit", "go to every agent that has worktrees and ask it to clean up the finished ones". The agents can be all of them, a group, or a state (idle, working, with an error, with unread tabs, with drafts, with queued messages, bookmarked, on Auto Run, with worktrees). Maestro counts and names them, and sends nothing until you say "yes". Each agent then gets your words in a new background tab, and your view does not move. Agents in a hidden group are left out unless you name that group. One request reaches at most 25 agents. If you narrow the agents in a way Maestro cannot read ("all agents except Backend"), it does not guess: the sentence goes to the Conductor. From a command line, `maestro-cli voice say "<sentence>"` does the same: add `--dry-run` to see the plan, or `--yes` to confirm it.

**Anything else about Maestro.** A request no command covers ("make a group for the client agents and move them there", "rename this tab and star it") is handed to an agent, which carries it out with `maestro-cli` and tells you what it did. The agent is the default voice agent, or your Primary Agent (**Settings -> General**) when you have not chosen one. It works in a tab named _Voice Request_, and is told which tab is in front of you and what you said just before. A request within 30 minutes of the last one goes to the same tab when that tab is free, so "now do the same for the others" works. With neither chosen, Maestro says so and sends nothing. The Conductor has to recognise that the request is about Maestro, so this needs a routing model: a Brain other than the built-in keyword one, or [System One](./local-models#voice-routing). To change what the agent is told, edit **acappella-handoff** in **Settings -> Maestro Prompts**.

**It answers on screen, not out loud, when the screen already shows the result.** A panel that folds, a modal that opens, or a new tab gets a short flash in the middle of the window and no speech, so you can give the next command at once. It speaks when the answer is information (where you landed, what is unread, who is working) and when something failed.

**A tick says a silent command ran.** When a command lands with only that flash, Maestro plays a short, soft tick through the voice output at the voice volume, so you know it ran without looking. It plays nothing while the session is muted, and never for a command that failed, a question (_Say yes to confirm._), a refusal, a paired device's request, or `maestro-cli voice say`. The tick is shorter than the microphone needs to hear speech, so it cannot start a request. To turn it off, switch off **Play a sound when a command runs** in **Settings -> Plugins -> A Cappella -> Voice Controls**, or run `maestro-cli settings set acappella.controls.commandSounds false`.

**It asks before it removes something.** A command that closes several tabs, removes an agent, deletes, clears, or quits is repeated back with _Say yes to confirm._ Only "yes" confirms it. Any other answer drops it.

**It asks before a guess reaches past the interface.** When Maestro has to work out what you meant, a palette row, a web address, or a file is repeated back for a _yes_ first, and several such steps in one guess are refused so each can be confirmed alone. A paired device cannot run those actions at all, and cannot type into a terminal or a box on this computer: it gets _Only this computer can do that._

**When two things fit, it asks.** If two agents or two commands fit what you said equally well, it names both: _API Server, or API Client?_ Answer with the name, "the first one", or "the second one".

When it lands you on a tab that already has a conversation, it reads the tab first and says, after where you landed, what the agent last answered there (and _Still working._ when it is). The tab stays read for the turns after: ask "what's going on here", "is it done", or "what does it need" and the Conductor answers from that tab's messages instead of sending your question to its agent. It never sends a request you already made in that tab a second time.

A sentence is run as a command only when a control explains every word that carries meaning in it. "Show me the git diff" is a command. "Show me the failing tests in the auth module" is not: it goes to the Conductor, which decides whether you meant "take me there", "do this in the window", or "send this". "Open settings" means the Settings modal even when an agent is called Settings; "go to settings" means the agent.

A command line does the same moves: `maestro-cli nav where`, `nav agent next`, `nav tab previous`, `nav agent 3`, `nav tab last`, `nav unread next`, `nav unread-filter <agents|tabs|both> <on|off|toggle>`, `nav panel <left|right> [open|close|toggle] [--tab <files|history|autorun>]`, `nav commands` (list the command palette), `nav run <command-id>`, `nav file <query>`, `nav browse <address>`, `nav dismiss`, and `nav type <text> [--submit]` (type into the box that has focus, or the composer of the tab in front). Tabs, terminals, and browsers open with `maestro-cli tab new`, `open-terminal`, and `open-browser`.

#### Scrolling and pressing by voice

Say it the way you would point at it:

| Say                                                                    | What happens                                                            |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| "scroll down", "page up", "scroll up a bit", "scroll down half a page" | Scrolls the modal on top, or the main window when none is open          |
| "scroll history down ten", "scroll the tabs right three"               | Moves that list by exactly that many entries. A shut panel opens first  |
| "go to the bottom", "top of the chat", "bottom of history"             | Goes to that end                                                        |
| "show me the Anthropic usage", "open the tokens tab"                   | Switches to that tab when the modal on top has one by that name         |
| "press refresh", "click share", "tap the third entry"                  | Presses what is on screen by the name it shows                          |
| "focus the search box", then "type release notes"                      | Puts the caret in that field, then types                                |
| "what dashboard is open", "what am I looking at"                       | Says which modal is on top and its tab, then the agent and tab in front |
| "close the usage dashboard"                                            | Closes the modal on top when that is its name                           |
| "open the third entry in history", "expand the src folder"             | Opens an entry by its place, or unfolds a row                           |

A scroll that had nowhere to go says so on screen (_History did not move, at the bottom_). A button that stops, deletes, sends, or publishes something is never pressed on the first ask: Maestro says its name and _Say yes to confirm._ Only what is on screen can be pressed, so scroll to it first. Inside a modal there is no need: Maestro scrolls to what you name.

In Tab and Agent mode a scroll runs, and so does a tab the open modal has. "Press the login button" goes to the agent there, because it is as likely to be work.

The same gestures from a command line are `maestro-cli nav scroll history down 10`, `nav press "Anthropic Usage" --in modal`, `nav press Search --focus`, and `nav look`. `nav where --json` says which modal is on top, the tab it is on, the tabs it offers, and what is under it, or `null` when none is open. For gestures that follow each other fast, `maestro-cli nav stream` holds one connection open: write `scroll history down 10` on a line of its standard input and read one line of JSON back.

#### Commands in every mode

In **Tab** and **Agent** mode a sentence that is a whole interface command runs too: say "next tab", "next unread", or "collapse the left panel" while you talk to one tab and the window moves, with nothing sent to the agent. Only a command Maestro is sure of runs there. A sentence it is not sure of ("fix the next tab bug", "collapse the foo panel") goes to the agent word for word, and in these modes Maestro never asks which command you meant and never says it has no control for something. A command that removes something still asks _Say yes to confirm._ first.

Commands that type stay with Conductor mode. "Run npm test", "run git status in the terminal" and "type auth bug here" are what you would say to an agent, so in Tab and Agent mode the agent gets them. The one exception is a sentence that starts with "dictate": "dictate looks good to me" types into the box that has focus in every mode.

A conversation about a document, a [Quick Chat](./quick-chat#talking-to-it) session, and a Group Chat never run commands: everything said there is for the conversation.

**The escape word.** Start a sentence with "literally", "verbatim", or "say exactly" to send it as words in any mode, Conductor included. "Literally next tab" sends the words "next tab". The word is taken off the front, and the rest is never read as a command, an answer to a question, or a correction.

To keep Tab and Agent mode word for word, turn off **Interface commands work in every voice mode** in **Settings -> Plugins -> A Cappella -> Voice Controls**, or run `maestro-cli settings set acappella.controls.commandsInEveryMode false`. Conductor mode always runs commands.

### Things you can say

There is no fixed command list: the Conductor reads what you said. Some phrasings have a fixed meaning:

| Say                                                                                              | What happens                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "no the other one", "not that one", "wrong tab", "wrong agent", "wrong one" (the whole sentence) | Moves the last request: to another agent in Conductor mode, to another open tab of the same agent in Agent mode. With several to choose from it asks, for example _Backend, or Docs?_ Not in Tab mode, Quick Chat, or Group Chat |
| "say that again", "repeat that"                                                                  | Speaks the last reply again                                                                                                                                                                                                      |
| "tell me more", "go on", "more"                                                                  | Speaks the next part of the last reply, or _That's everything it said._                                                                                                                                                          |
| "what was the file"                                                                              | Names the file the last reply was about, or says _It did not name a file._                                                                                                                                                       |
| "show me that", "open it", "pull up the diff"                                                    | Brings the tab the last reply came from on screen                                                                                                                                                                                |

When the Conductor is unsure it asks, for example _Which agent or tab should take that?_ or names two choices. If you name a tab you closed, it asks whether to reopen it. The prompt the Conductor follows can be edited in **Settings -> Maestro Prompts**.

### The default agent

In Conductor mode, a request that names no agent ("check the build", "what's on my plate") has to land somewhere. Without a default it goes to the agent on screen, and if no agent is on screen and several are open, the Conductor asks _Which agent or tab should take that?_

Pick a **Default agent** in **Settings -> Plugins -> A Cappella -> Voice Controls** to send those requests to one agent instead, whatever is on screen. The Conductor then stops asking which agent. It still asks when it has two real candidates in mind (_Backend or Docs?_), and Agent mode, Tab mode, and a document conversation keep their own agent. If the default agent is deleted, the setting is ignored and the agent on screen takes those requests again.

From the command line: `maestro-cli voice default-agent set <agent>`, `voice default-agent show`, and `voice default-agent clear`.

## The two hotkeys

Both are system-wide, both ship bound, and both only register while A Cappella is on.

| Hotkey                    | Default                   | What it does                                                                                  |
| ------------------------- | ------------------------- | --------------------------------------------------------------------------------------------- |
| **Talk to Maestro**       | `Opt+Cmd+V` / `Win+Alt+V` | Opens a Conductor session **without stealing focus**, so you can talk while working elsewhere |
| **Talk to Current Agent** | `Opt+Cmd+A` / `Win+Alt+A` | Brings Maestro forward and opens a session bound to the agent you are looking at              |

On Windows and Linux the defaults use the **Win** key; the **Shortcuts** tab writes it as `Ctrl`, but **Win** is the key the OS registers.

Press a hotkey once to open a session, and press it again to close the microphone and end the session. Pressed while a reply is being spoken, it stops the reply and listens instead.

Rebind either one under **Hotkeys** in **Voice Controls** or in the **Shortcuts** tab; they are two views of the same binding, not two settings. Voice Controls also shows each hotkey's **real registration state**, which matters because a combination another application already owns is the commonest way a global shortcut silently does nothing. The state reads **Registered as** the chord, **Not set**, _... is already used by another Maestro hotkey_, _... is already taken by another app. Pick a different combo._, or _... could not be registered._

**Tap vs hold** under **Timing** sets how long a press on the document chat and Quick Chat microphones must last to count as a hold (300 ms by default, 100 to 2000 ms).

<Note>
	**The hotkeys are tap-to-toggle on every platform today.** Press once to open the floor, press again
	to close it. Electron reports key presses but not key releases, so true press-and-hold on a global
	hotkey would need a native module Maestro does not ship. Rather than fake it, Voice Controls says
	which behaviour you are getting. The HUD's talk button and a paired phone's button do have a real
	release event, so press-and-hold works there: switch the HUD to push-to-talk with its mode button, or say "push to talk".
</Note>

![Stop word, hotkeys, and the tap-versus-hold threshold](./screenshots/acappella-stop-word-hotkeys.png)

You can also start a session from:

- The **A Cappella** microphone in the Left Bar footer, beside **New Agent** (hover it to see its name). One click starts a Conductor session and the same click ends it. On the collapsed sidebar it is a round microphone button above the expand button.
- The microphone under the **Send** button in the composer (**Talk to this tab**). It always talks to the AI tab you are looking at, and it lights only while that tab holds the voice session. If a Conductor, agent, or other-tab session is running, one click moves voice to this tab. While this tab holds the session, a click brings the HUD back and does not end it. With A Cappella off there is no microphone under **Send**; [Dictation](./local-models#dictation) has its own microphone in the composer toolbar once you assign it a model.
- The **command palette** (`Cmd+K` / `Ctrl+K`): **Talk to** the agent you are looking at (its subtext names your wake phrase), or **Talk to the Conductor**.
- Right-clicking an agent in the **Left Bar**: **Talk to this agent**, or **End voice session** while one is bound to it.
- The command line: `maestro-cli voice start` (see [Who you are talking to](#who-you-are-talking-to)).

The palette also has **Show Voice HUD** (while it is minimized), **End Voice Session** (while a session is bound to the agent you are looking at), and **Set Up Voice Models**.

If a session cannot start, a **Voice session could not start** notice says why.

## Talking to a document

Point a session at one file and the conversation is about that file. Three ways in, all doing the same thing:

- The **microphone in the document chat**, opened from the bottom-left chat button in the preview. Tap it to start or stop, or hold it to speak and release to send.
- **Talk with Document** in the **Files panel** right-click menu.
- **File: Talk with Document** in the command palette, while a file preview is the active tab.

Starting a document session opens the file preview and its chat panel before recording begins. Closing the panel or leaving the preview ends its document voice session. Releasing a microphone hold sends the utterance and keeps the session.

The conversation is held with the agent whose workspace the file is in. Spoken turns use the same document conversation as the preview's chat panel, creating one (a tab named after the file) when needed. The document is handed over as the core context. The agent reads whatever else it needs and uses its tools normally.

The panel names the **file** and owns its microphone and transcript. Document sessions do not show a separate voice HUD. If the session fails, the panel shows the error in red. With no agent to talk to, a **No agent to talk to** notice says _Open an agent before talking about_ the file.

From the command line: `maestro-cli voice start --document <path> --agent <id>`. A document session takes no `--tab`.

A document conversation is an ordinary AI tab, tagged with the file it is about, and it is the **same conversation the chat bubble types into** - see [Chatting with a document](./general-usage#chatting-with-a-document). So you can ask something out loud, type the follow-up, and read both in either place. It also survives a restart: come back to the file tomorrow and the conversation is still there.

<Note>
	Talk with Document is offered only when A Cappella is on and the file has text to read.
	With A Cappella off, the chat microphone dictates with the browser's speech recognizer, when the build has one. Images (SVG included),
	audio and video, Parquet tables, archives, and compiled binaries do not offer document chat.
	A Cappella stays in the desktop app, so the [web interface](./remote-control#what-stays-in-the-desktop-app) has no document voice sessions.
</Note>

## While a session is running

A session starts **docked**: the footer microphone lights up, and a small voice panel opens above the footer. Nothing else covers your work. The panel is built around one centred microphone:

- **The microphone** shows the live state. While it is listening, rings around it swell and settle with your voice, like a level meter: that is how you can tell you are being heard. Click it to shut the microphone without ending the session, and again to reopen it.
- **The state line** under it says what is happening and where your next sentence goes (for example _Listening · Conductor_).
- **Tab / Agent / Conductor** switches who you are talking to, the same switch as the HUD's.
- **The gear** (top left) opens the A Cappella settings.
- **Expand** (top right) brings up the full voice HUD, with its transcript and every control; click it again to dock the HUD.

With the panel minimized, hover the footer microphone to see the live state, the mode (Tab, Agent, or Conductor, and what it is bound to), and how it is listening (Open mic, Wake word, or Push-to-talk).

The panel goes away when the session ends. The HUD also opens on its own when something needs your attention, such as a microphone problem or a session error.

Spoken commands the Operator knows (going to an agent, the next unread tab, switching the listen mode) run the moment they are recognised, without waiting out the send pause, so you can give them back to back.

The voice HUD appears without taking focus. It is its own window, floating over other apps on every desktop, even while Maestro is minimized. It appears over a full-screen app only when it is shown while that app is in front, and it never follows you into a full-screen app you switch to later. Drag its title strip to move it; resize its edges to change its size. The controls stay pinned to the bottom, so a taller window shows more of the transcript. Both position and size are remembered, and **Reset HUD position** on the **Voice session** card puts it back at the bottom right. The header names where the next sentence goes (the agent and tab, the file, **Quick Chat**, the group chat, or **Conductor**) and, while a long reply is spoken, how far through it is.

`maestro-cli voice status` reports whether A Cappella is on, the live session's state and where it is talking to, whether the microphone is open, the send wait, and whether each slot is ready.

Opening a blocking dialog temporarily hides the HUD without ending the session or closing the microphone. The HUD returns when the last blocking dialog closes.

A filled microphone marks where your next sentence goes: the pinned tab and its agent in **Tab** mode, the agent in **Agent** mode, or the **A Cappella** microphone in the Left Bar footer in **Conductor** mode. A separate marker shows the tab where the last voice prompt landed.

The indicator has six states, told apart by shape and motion as well as colour: **idle**, **paused** (the session is open and the microphone is closed), **listening** (with a live input level), **thinking**, **speaking**, and **error**. Under `prefers-reduced-motion` all of it goes static.

### The control row

| Control         | What it does                                                                                                                                                                                                                                                                                | Command line                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| **Talk button** | Open mic and Wake word (**Listening** / **Not listening**, or **On hold** while the agent works): click to open the microphone, click again to shut it. Push-to-talk (**Hold to talk**): hold while you speak, release to send. `Enter` and `Space` also hold it. It never ends the session | `voice listen on`, `voice listen off [--send]`        |
| **Mode**        | Cycles **Open mic**, **Wake word** and **Push-to-talk**. You can also say the switch (see [Listen modes](#listen-modes)). The choice is remembered                                                                                                                                          | `voice listen-mode <open\|wake-word\|push-to-talk>`   |
| **Timer chip**  | Shows the send wait and opens the send panel: a slider for the wait and a field for the send phrase. Hands-free only                                                                                                                                                                        | `voice wait <ms>` (0 to 120000), `voice wait default` |
| **Stop square** | Cuts off a reply that is being spoken and keeps the session. Available only while the assistant is speaking                                                                                                                                                                                 | `voice stop-reply`                                    |
| **Speaker**     | Mutes spoken replies for this session. They still appear in the transcript. Not saved across restarts                                                                                                                                                                                       | `voice mute`, `voice unmute`                          |
| **Microphone**  | Picks the input device (**System default** or a named microphone)                                                                                                                                                                                                                           | `voice input list`, `voice input set <id>`            |

Every command in the table is a `maestro-cli` verb. `maestro-cli voice volume <0.1-1>` sets the reply volume, and `maestro-cli voice send` sends what you said now, as the **Send now** button does.

**Open mic** keeps the microphone open. A request is sent when you end it with a send phrase ("go maestro" by default) or when you pause for the **send wait**. The wait's default comes from **Voice Controls** (the settle window, or the long backstop when requests are held for a send phrase). The timer chip opens a slider that changes it for the conversation you are in without touching that default: drag from 1s to 2m, and drag back onto the default stop, or click **Default**, to return to it. The wait you picked is dropped when you close the HUD. While a request is held you see _Say "go maestro" to send, or it sends in_ a countdown, and a **Send now** button (`maestro-cli voice send`). A sentence that is a whole command by itself skips the wait and runs as soon as it is heard: an Operator command ("next unread", "open settings", "collapse the left panel", "go to backend") in Conductor mode, or in Tab and Agent mode while [commands run in every mode](#commands-in-every-mode), and a spoken listen-mode switch ("wake word mode"). A sentence that opens with the escape word ("literally") always waits.

The settings under **Timing** in **Voice Controls** shape when a request is sent:

- **Wait for me to say send** (off by default) holds every request until you say a send phrase. **Send after** (30 seconds, 5 to 120) is the backstop that sends it anyway.
- **Finish my thought** (900 ms, 0 to 3000, 0 is off) waits that much longer after you stop talking, so a short pause mid-thought does not send half a sentence. By default a request goes about 1.6 seconds after you stop.
- **Wait longer when a sentence is unfinished** (on by default) moves that wait with your words. See [The adaptive send wait](#the-adaptive-send-wait).
- **Talk it through first** (off by default) makes the Conductor answer you instead of sending every sentence to an agent, and hand work over only once you have described something doable. Off, each sentence is a command.
- **Run commands the moment they end** (on by default) lets a short command run at a brief pause. See [How fast a command runs](#how-fast-a-command-runs).
- **Interface commands work in every voice mode** (on by default) runs a whole interface command in Tab and Agent mode too. See [Commands in every mode](#commands-in-every-mode).
- **Play a sound when a command runs** (on by default) plays a short tick when a command lands without a spoken reply.

Each of these is also a setting key under `acappella.controls`: `holdUntilSend`, `sendHoldMs`, `turnSettleMs`, `adaptiveSendWait`, `conversationalMode`, `earlyCommands`, `commandsInEveryMode` and `commandSounds` (for example `maestro-cli settings set acappella.controls.adaptiveSendWait false`).

### The adaptive send wait

With **Wait longer when a sentence is unfinished** on (the default), the send wait follows your words:

- A sentence that ends on a word like "and", "to", "the" or "um", or that the recogniser ends with a comma, waits 2.5 times as long (at least 600 ms more, at most 4 seconds).
- A sentence you close with "that's it", "thanks" or "please" waits 0.4 times as long (at least 250 ms). It still waits: it never sends by itself.
- When **Voice routing** runs on System One, that same engine is also asked, for a sentence of four or more words that the words alone do not settle, whether it is a complete request. A confident yes shortens the wait and a confident no stretches it; an answer slower than 600 ms, or none, changes nothing. No other engine is ever asked.

It does not apply while **Wait for me to say send** is on, since then only the send phrase or the backstop sends. In [dictation mode](#dictation-mode) only the shorter wait applies, since nothing is sent. Turn it off with `maestro-cli settings set acappella.controls.adaptiveSendWait false`.

**Steer a request before it sends.** While words are waiting to be sent, say one of these on its own, after a pause:

| Say                                         | What happens                                                                                 |
| ------------------------------------------- | -------------------------------------------------------------------------------------------- |
| "send it", "send that", "that's it"         | Sends the waiting words now                                                                  |
| "scratch that", "never mind", "cancel that" | Drops them, sends nothing, and flashes "Dropped"                                             |
| "hold on", "hang on", "wait a second"       | Keeps the request open at the longer unfinished-sentence wait, counted from when you said it |

Said at the end of a longer sentence ("write the email and send it"), or with nothing waiting, they are ordinary words. So is "send it" after words that leave a sentence hanging ("after you write the email,"): there it finishes the sentence.

### Talking in a noisy room

Maestro listens for your voice over the room, not for silence. While you talk, it treats these as background, so the sentence still ends when you stop:

- A steady noise, such as a fan or an air conditioner, even one that starts while you are talking.
- Sound well below your own voice, such as a television or someone else across the room.
- Any other sound that goes on with no new words in it, such as typing or dishes. With a transcription model on this computer, the sentence ends within about 5 seconds of your last word.

A voice nearly as loud as yours is still heard as speech. Move closer to the microphone, use a headset, or switch to **Push-to-talk**, where letting go of the button ends the sentence whatever the room is doing.

### How fast a command runs

Normally Maestro decides you have finished speaking after 0.7 seconds of silence, then reads the whole sentence. With **Run commands the moment they end** on, it takes an early look after a 0.25 second pause: if the words so far are a complete Operator command that is safe to run at once and cannot turn into a longer one, the sentence ends there and the command runs. You do not say "go" or wait out the silence.

These run at the pause on this computer's microphone, in Conductor mode, and in Tab and Agent mode while [commands run in every mode](#commands-in-every-mode):

- Moving between agents and tabs: "next tab", "previous tab", "tab two", "next agent", "next unread", "unread tabs", "go to backend" (when no other agent's name starts with those words).
- Showing and hiding panels: "collapse the left panel".
- "Where am I", "who is working", and "never mind".

Everything else waits for the normal silence:

- Anything that could still grow. "Next" could become "next tab", "go to backend" could become "go to backend API", and "open settings" could become "open settings shortcuts".
- Anything that changes your work or sends words somewhere: running a command, opening or closing a tab, typing into a composer or a terminal, and every request that goes to an agent.
- A command the session would ask you to confirm.
- Speech while a fragment is already waiting to be joined, while push-to-talk is held, from a paired phone, or before the wake phrase in **Wake word** mode.

The cost is that a pause of about a quarter second right after a command runs that command: "next tab ... is slow to render" switches tabs, then sends "is slow to render" as its own request. Turn the setting off if you pause like that often (`maestro-cli settings set acappella.controls.earlyCommands false`). A count said after the pause still counts: "next tab ... twice" moves one more tab when "twice" comes within 3 seconds.

`maestro-cli voice latency` and **Turn latency** show how the last turn's sentence ended (**at a pause**, **on silence**, or **over background noise**) and how long the early look took to read it.

The same panel has the **send phrase** field. "go maestro" is the only phrase that ships, because it is not something you say by accident; everyday phrases such as "send it" or "go ahead" end ordinary sentences and would send a request early. Type your own phrase, or several separated by commas, and press `Enter`. Unlike the wait this is the stored setting, the same list as **Send phrases** in **Voice Controls**, so it stays after the HUD closes. A phrase is heard only at the end of a sentence and is removed before the request is sent. Empty the field to send on the pause alone.

**Push-to-talk** opens the microphone only while the talk button is held. A pause in the middle of the sentence sends nothing; letting go sends all of it. A session started some other way in this mode (the composer microphone, the palette) opens with the microphone closed and waits for the first hold.

### Listen modes

The session listens in one of three modes:

| Mode             | What it hears                                                                                                         |
| ---------------- | --------------------------------------------------------------------------------------------------------------------- |
| **Open mic**     | Everything you say is a request. The default                                                                          |
| **Wake word**    | The microphone stays open, but only a sentence that starts with the wake phrase ("Hey Jarvis" by default) is acted on |
| **Push-to-talk** | Only what you say while the talk button is held                                                                       |

In **Wake word** mode, start a request with the phrase: "Hey Jarvis, open settings". The phrase is removed before the request is sent. Say the phrase alone and the session wakes for one request: speak it within 10 seconds of silence. Each request puts the session back to sleep. A button press, a session start and a question the Conductor asks you wake it too. While it sleeps the HUD shows _Say "Hey Jarvis"_, other speech is ignored, and talking over a reply does not interrupt it. The phrase is the one set under **Wake word** in **Voice Controls**; the always-on wake word does not have to be switched on.

Switch modes by voice in any of them. Say "wake word mode", "switch to open mic", "open talking", "push to talk" or "toggle wake word". In **Wake word** mode, start the switch with the phrase: "Hey Jarvis, open mic". The session confirms the switch out loud. From a script, `maestro-cli voice listen-mode <open|wake-word|push-to-talk>` does the same, with or without a session running.

**Hold while busy** pauses microphone input while the conversation is working and resumes it when the destination is free. It is on by default and applies to agent conversations and Group Chat. Change it with the toggle in the HUD or on the **Voice session** card. While it holds, voice shows **Thinking** and the talk button reads **On hold**. Your own microphone switch does not move: it changes only when you click it (or say or script the change). A microphone you muted stays muted when the agent finishes and when you switch to another agent, and a push-to-talk microphone stays closed after release.

With **Hold while busy** off, the HUD can keep a request pending for the exact destination tab while you speak additions in the same scope. Maestro retries when the destination is free. Group Chat accepts another spoken message into its submission queue. The HUD names the tabs it waits for. **Force Send** allows delivery beside other working tabs when **forced parallel execution** is enabled in Settings. It still waits if the destination tab itself is busy. The toggle resets when the voice session ends.

- **Close ends the session in the browser, and returns to the dock on desktop.** In the browser, press `Esc` or the HUD's ESC pill (**End voice session (Esc)**). On the desktop widget, the same control (**Return to voice dock (Esc)**) hands the session back to the Left Bar dock and keeps it running. Run `maestro-cli voice stop` to end a session anywhere. Shutting the microphone with the talk button keeps the session, its transcript, and its mode. A session that ends on its own (the idle timeout) leaves the HUD where it was, showing a closed microphone one click from open.
- **Minimize hides the HUD and leaves the session running**, microphone included. The voice panel above the Left Bar footer holds it; its **Minimize** control tucks it into the active footer icon. The panel's **Expand** control, the composer microphone, or **Show Voice HUD** in the palette bring the HUD back, and none of them ends the session. The footer icon is different: while the HUD is open or the panel is tucked away, one click brings the panel back; while the panel is showing, the same click ends the session. It shows live activity and a hover card only when neither is on screen. **Minimize the HUD** on the **Voice session** card picks when it minimizes: **Only when I ask** (the default) or **When the turn ends**.
- The **transcript** is always on screen in the HUD. It shows what was heard, what was sent, and which agent and tab each turn landed in, with each line marked **You**, **Agent**, or **Maestro**. Route chips (**new tab**, **back to tab**, **current tab**) jump you straight to that tab, reopening it if you had closed or snoozed it. It follows the newest line; scroll up to read back and it stays where you put it, and scrolling to the bottom follows again.
- A session that hears nothing goes cold on its own. **Idle timeout** defaults to **60 seconds** and goes from 5 seconds to 30 minutes (`maestro-cli settings set acappella.controls.idleTimeoutMs 120000`).

### Dictation mode

Say "start dictating", "dictation mode", or "dictate" alone to type by voice. While dictating, the HUD shows **Dictating** and every sentence is typed into the box that has focus (or the composer of the tab in front when no box has focus), followed by one space. Nothing goes to an agent, and each sentence is typed after a short pause, since nothing is being sent. Only these words are commands while dictating:

| Say                                                  | What happens                                                                                      |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| "new line" / "new paragraph"                         | Types a line break, or a blank line                                                               |
| "scratch that"                                       | Removes the last sentence typed, one at a time, only if the box still ends with exactly that text |
| "send it"                                            | Presses the box's Enter (the composer's Send) and keeps dictating                                 |
| "stop dictating" / "dictation off" / "end dictation" | Stops dictating                                                                                   |

Every other Operator command is typed as words, so you can dictate "next tab". Start a sentence with the escape word to type a command word itself: "literally stop dictating". Dictation stops when the session ends or you switch between Conductor, Agent and Tab. In **Wake word** mode the session stays awake while you dictate and goes back to sleep when you stop. A paired phone cannot dictate. From a script, `maestro-cli voice dictate on|off` does the same, and `maestro-cli voice status` says when a session is dictating.

### Live captions

While a session runs, what A Cappella says back floats over Maestro in large type, sentence by sentence as it is spoken, so you can read along without opening the HUD. What you say is not captioned unless you turn on **Show what I say**: the moving rings around the microphone already show you are being heard. With it on, your words show while they are recognised and while the request is handled. A caption stays for a moment after the speech ends, then fades. While an agent works on your request, a spinner shows with its name (_Backend is thinking_). Captions never take a click: everything under them keeps working.

The **Captions** card sets how they look:

| Setting             | Choices                                    | Default   | Command line                                        |
| ------------------- | ------------------------------------------ | --------- | --------------------------------------------------- |
| **Live captions**   | On / Off                                   | On        | `settings set acappella.ui.captionsEnabled false`   |
| **Show what I say** | On / Off                                   | Off       | `settings set acappella.ui.captionsShowYou true`    |
| **Position**        | **Top**, **Center**, **Bottom**            | Center    | `settings set acappella.ui.captionsPosition bottom` |
| **Size**            | **Small**, **Medium**, **Large**, **Huge** | Large     | `settings set acappella.ui.captionsSize huge`       |
| **Font**            | **Interface**, **Serif**, **Mono**         | Interface | `settings set acappella.ui.captionsFont serif`      |
| **Backdrop**        | 0% (words only) to 100% (solid panel)      | 70%       | `settings set acappella.ui.captionsOpacity 0.4`     |

Captions appear only in the window that owns the session, and only while A Cappella is on.

**Voice and Speed** controls what the assistant sounds like: **Voice**, **Speed** (1.00x, from 0.7x to 1.4x), and **Volume** (100%, down to 10%), separate from the system volume (`maestro-cli voice volume <0.1-1>`). Every one of them applies to the **next spoken sentence**, so you can audition a change without restarting a conversation.

**Background completions** (**Auto**, **Always**, or **Never**) decide whether an agent finishing in the background gets spoken about. The default is **Auto**: yes in a Conductor session, where you are supervising a fleet and a finished agent is the news you are waiting for; no inside a session bound to one agent or one document, where another agent talking over your conversation is an interruption you did not ask for.

## Microphone permission

Maestro asks for the microphone at your **first real session**, never at launch and never when you switch the Encore Feature on.

| Platform | Behaviour                                                                                                                            |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| macOS    | A real permission prompt. Once denied, the recovery is System Settings, and the HUD's **Open Privacy Settings** button goes there.   |
| Windows  | Maestro can read the permission state but cannot prompt. The OS privacy setting is the only recovery (**Open Microphone Settings**). |
| Linux    | No permission system to query. A failure is reported when the capture attempt fails.                                                 |

A denied microphone is reported as a denied microphone, with its own reason and its own fix. It is never collapsed into a generic "voice unavailable" next to perfectly good models. The HUD says one of: _Maestro does not have microphone access yet._, _No microphone was found._, _The microphone was disconnected._, or _Audio capture is unavailable on this system._

## Voice in the web interface

With A Cappella on and set up on the desktop, the microphone button in the [web interface](./remote-control) works the way it does in the app. The browser becomes the desktop's microphone and speaker: it asks for microphone permission, sends what you say to the desktop, and plays the reply. The session, speech to text, routing, and voice all run on the desktop, exactly as for a [paired phone](#pairing-a-phone).

There is no pairing code to enter. The first press registers the browser as a paired device named after it, for example _Web interface (Safari on iPad)_, and it appears in **Paired Devices**. The browser already holds the owner's access to the web interface, so there is no one to approve it. Revoking it ends its connection; it registers again at its next press. To cut a browser off for good, end its access to the web interface instead (Web Login or a new server token).

Two things the browser needs:

- **A secure page.** Browsers only open the microphone on HTTPS or `localhost`. The Remote Control link (the Cloudflare tunnel) is HTTPS; a plain `http://` network address is not, and the button says so.
- **A direct path for the audio.** The tunnel carries the web interface and the connection setup, but not the audio, which flows directly between the browser and the desktop. The same network or an overlay such as Tailscale works with no setup; a phone on cellular needs a TURN server. See [Whether it will actually connect](#whether-it-will-actually-connect). When no path opens, the press fails with that explanation rather than listening to nothing.

The controls of a live session work from the browser as they do in the app: the **Tab / Agent / Conductor** switch, the listen mode, **Send now**, the send wait, **Force Send**, mute, stop, and talking over the reply. If another device takes the microphone, a control says so instead of changing that device's session.

You can also pick models, providers, and voices, and download models. These stay in the desktop app: switching A Cappella on, voice **Preview** (it plays on the desktop), API keys, wake word training, the desktop's own microphone, and pairing or removing devices.

### On an iPad or iPhone (Safari)

1. On the desktop, turn on **Remote Control** and open its HTTPS link in Safari. Safari will not open the microphone on a plain `http://` address.
2. Make sure the iPad can reach the Mac directly: the same Wi-Fi, or Tailscale on both. On cellular, set up a TURN server first.
3. Tap the microphone button and allow microphone access when Safari asks.
4. Talk. Safari shows its recording indicator only while the microphone is yours; it turns off when you let go or the session ends.

Safari only plays sound that follows a tap. If a reply starts but you hear nothing, tap anywhere on the page once and it plays.

## Pairing a phone

A paired device becomes a remote microphone and speaker for this computer. It is not a second brain: the session, the routing, and the agents all stay on the desktop.

<Note>
	The iOS app is specified but not yet built. What ships today is the **browser reference client**, a
	small dependency-free page that speaks the identical protocol. See
	[the client specification](https://github.com/RunMaestro/Maestro/tree/main/docs/ios-client) for the
	native app design.
</Note>

### The flow

1. In **Paired Devices**, press **Show pairing code**. Maestro displays a QR code, a 6-character pairing code, a fingerprint, and the addresses and port the device can reach. The code is good for **two minutes**, spent by the first device that claims it, and only one device can wait for approval at a time.
2. Scan it from the device. For the browser reference client, open `http://<desktop-host>:<port>/<token>/acappella` and paste the JSON behind the QR code into the payload box.
3. **Approve the request on the desktop.** Knowing the code is not enough. It buys the device a prompt (_NAME wants to pair_) with **Approve** and **Deny**, and nothing else. The prompt waits 60 seconds. There is no command-line approval, by design: pairing needs a person at the desktop.
4. Compare the fingerprint (two groups of four characters) shown on both screens. Matching fingerprints mean nothing got in between.

A device that fails to pair hears why: the code does not match, has already been used, or has expired; another device is already waiting; or the device is not paired with this computer, or its pairing was revoked. Five failed attempts on one connection close it with _Too many failed attempts._ The browser reference client has no wake word.

A paired device can hold this computer's microphone, hear replies in your configured voice, and dispatch spoken prompts to your agents. It cannot read your files or change your settings. The device's token is stored as a salted hash, never in plain text.

The **Devices** list shows each paired device, whether it is connected, how it connected, and which one is holding the microphone. **Rename** changes its name. **Revoke** is per-device and takes effect on a live connection immediately, tearing down the audio and closing the voice session rather than waiting for the next connect. **Forget** deletes a revoked device's record. **Disconnect all** drops every live connection and keeps the pairings; **Revoke all** ends every pairing.

From the command line: `maestro-cli voice devices list`, `rename <device> <name>`, `revoke <device>`, `forget <device>`, `revoke-all`, and `disconnect`. `revoke`, `forget`, and `revoke-all` ask first unless you pass `--yes`.

![Paired Devices, discovery, and the connection settings](./screenshots/acappella-paired-devices.png)

### Discovery

Maestro can advertise itself over Bonjour so a device on the same network finds it without anyone typing an address. It is a convenience and never the connection itself: the QR code carries the addresses directly, and manual host entry always works. The advert carries the app version, protocol version, machine name, and pairing fingerprint, and never a token or a pairing code. **Advertise on the local network** is **off** by default; switching it off does not stop pairing. From the command line: `maestro-cli voice devices discovery on` (or `off`).

### Whether it will actually connect

Each connected device shows the connection path it actually won, in plain words.

| Path                    | Needs                                | Works                                               |
| ----------------------- | ------------------------------------ | --------------------------------------------------- |
| Direct (LAN or overlay) | Nothing                              | Same WiFi or wire, or over Tailscale-style overlays |
| Direct (through NAT)    | A STUN server                        | Most home networks                                  |
| Relayed (TURN)          | **A TURN server you run or pay for** | Cellular, hotel WiFi, corporate networks            |

The connection settings under **Paired Devices** hold **STUN servers, one per line**, and a **TURN relay** switch (off by default) with the TURN server URL, username, and credential (stored in the operating system keychain, never in `settings.json`; from the command line, `maestro-cli voice devices turn-credential status|set|clear`, reading from standard input on `set`). The TURN credential is kept in this machine's OS keychain, like the hosted voice keys, so it does not travel with synced settings (custom Storage Location) and must be entered on each machine. **Test connection** (`maestro-cli voice devices test-connection`) checks which paths this computer can offer.

If you already run an overlay network such as Tailscale, that is the whole answer: both machines have a routable address for each other and the connection is direct from anywhere. The pairing QR carries every local address the desktop has, overlay addresses included.

<Warning>
	**A phone on a mobile network needs a TURN server.** Carrier-grade NAT does not support the
	hole punching that STUN relies on, so no amount of STUN gets through it. And **the Cloudflare quick
	tunnel that serves Maestro's browser interface cannot carry this audio**: it is an HTTPS reverse
	proxy, while the media leg is a direct UDP association between the two devices. Signaling goes
	through the tunnel fine, which is why "the tunnel is up" tells you nothing about whether audio will
	flow.
</Warning>

## Settings at a glance

All of these are in **Settings -> Plugins -> A Cappella -> Settings**. Any of them can also be read and written with `maestro-cli settings get` / `settings set acappella.<path>` (see the [CLI guide](./cli#voice)).

| Card                | Setting                                                                | Default                          |
| ------------------- | ---------------------------------------------------------------------- | -------------------------------- |
| **Microphone**      | **Microphone**                                                         | System default                   |
| **Voice setup**     | Preset (**On this Mac** / **On this computer**, **Cloud**, **Custom**) | On this Mac / On this computer   |
| **Voice Controls**  | **Wake word**                                                          | Off                              |
| **Voice Controls**  | **Phrase**                                                             | Hey Jarvis                       |
| **Voice Controls**  | **Detection**                                                          | Trained model                    |
| **Voice Controls**  | **Sensitivity**                                                        | 0.5                              |
| **Voice Controls**  | **Stop word** / **Stop phrase**                                        | On / maestro stop                |
| **Voice Controls**  | **Talk to Maestro** / **Talk to Current Agent** hotkeys                | `Opt+Cmd+V` / `Opt+Cmd+A`        |
| **Voice Controls**  | **Tap vs hold**                                                        | 300 ms                           |
| **Voice Controls**  | **Run commands the moment they end**                                   | On                               |
| **Voice setup**     | **Live mode (early version)**                                          | Off                              |
| **Voice Controls**  | **Interface commands work in every voice mode**                        | On                               |
| **Voice Controls**  | **Play a sound when a command runs**                                   | On                               |
| **Voice Controls**  | **Talk it through first**                                              | Off                              |
| **Voice Controls**  | **Wait for me to say send** / **Send after**                           | Off / 30 s                       |
| **Voice Controls**  | **Send phrases**                                                       | go maestro                       |
| **Voice Controls**  | **Finish my thought**                                                  | 900 ms                           |
| **Voice Controls**  | **Wait longer when a sentence is unfinished**                          | On                               |
| **Voice and Speed** | **Voice**                                                              | The engine's default voice       |
| **Voice and Speed** | **Speed** / **Volume**                                                 | 1.00x / 100%                     |
| **Voice and Speed** | **Background completions**                                             | Auto                             |
| **Voice session**   | **Hold while busy**                                                    | On                               |
| **Voice session**   | **Listening mode** (Open mic, Wake word, Push-to-talk)                 | Open mic                         |
| **Voice session**   | **Minimize the HUD**                                                   | Only when I ask                  |
| **Captions**        | **Live captions**                                                      | On                               |
| **Captions**        | **Show what I say**                                                    | Off                              |
| **Captions**        | **Position** / **Size** / **Font** / **Backdrop**                      | Center / Large / Interface / 70% |
| **Idle timeout**    | **Idle timeout**                                                       | 60 s                             |
| **Paired Devices**  | **Advertise on the local network**                                     | Off                              |
| **Paired Devices**  | **TURN relay**                                                         | Off                              |

## Troubleshooting

| Symptom                                              | Likely cause                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The hotkey does nothing                              | Another application owns the combination. Voice Controls shows the real registration state and names the conflict.                                                                                                                                                                 |
| The wake word never fires                            | **Wake word** is off, the openWakeWord model is not installed, or the sensitivity is too low. Use **Test** to tune it by voice.                                                                                                                                                    |
| A phrase you trained fires too easily, or not enough | Move the sensitivity slider and use **Test**. If it still misfires, press **Improve** and add recordings in the conditions where it goes wrong.                                                                                                                                    |
| A session refuses to start                           | Open **Voice setup**, or run `maestro-cli voice status`. Each slot reports its own specific reason, for example _Transcription: Parakeet TDT 0.6B (English) is not installed._ with _Download it in Settings > Models > Library > Speech._, a missing key, or a denied microphone. |
| The HUD says "Heard you" and no words appear         | Your speech was heard and is still being transcribed. Local transcription runs on the CPU, so a computer with many builds or agents running can take seconds instead of a fraction of one. Leave the session open until the words arrive; ending it drops them.                    |
| Speech works but replies are silent                  | Check **Volume** in Voice and Speed, and the HUD's speaker (mute). The volume is separate from the system volume and has its own floor.                                                                                                                                            |
| A phone pairs but no audio arrives                   | The media path is separate from signaling. Check the connection path shown on the device row; cellular needs TURN.                                                                                                                                                                 |
| Voice was disabled but disk is still in use          | Downloaded models stay when the feature is off. Remove them in **Settings -> Models -> Library**.                                                                                                                                                                                  |

Four cards at the end of the A Cappella settings are worth reaching for before filing a bug, and all are safe to run at any time:

- **Voice diagnostics** lists recent voice events. **Copy diagnostics** copies them, **Show all** expands the list, and **Clear** empties it.
- **Run voice self-test** (on **Voice self-test**) loads each speech runtime and runs a trivial operation against it, reporting PASS, FAIL, or MISSING for each. No model is loaded and no microphone is opened. **Copy result** copies it, and `maestro-cli voice self-test` runs the same check, even with voice switched off. Include the result when you report a voice problem.
- **Read last turn** (on **Turn latency**) shows where the last spoken turn actually spent its time, from the moment the detector heard you stop talking. **Copy timings** copies it, and `maestro-cli voice latency` prints the same. Include this when you report that voice feels slow.

## Related

- [Encore Features](./encore-features) - how optional features are gated
- [Keyboard Shortcuts](./keyboard-shortcuts) - the full shortcut and global hotkey list
- [Remote Control](./remote-control) - the browser interface and the Cloudflare tunnel
- [Configuration](./configuration) - where Maestro stores its data
- [Local Models](./local-models) - the speech models, the neural voice, and the Voice routing task
- [Dictation](./local-models#dictation) - speech into any text box without a voice session, on the same microphone
- [Quick Chat](./quick-chat) - the Quick Chat window and its microphone
- [Chatting with a document](./general-usage#chatting-with-a-document) - the file preview's chat panel, the same conversation a document voice session talks into
- [CLI guide](./cli#voice) - every `maestro-cli voice` verb
