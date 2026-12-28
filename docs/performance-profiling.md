---
title: Performance Profiling
description: Capture a performance trace in Maestro and share it with us to help diagnose UI slowness.
icon: gauge-high
---

If Maestro's UI feels laggy or sluggish - typing that can't keep up, slow agent or tab switching, a panel that stutters when it opens - you can capture a performance trace and send it to us. A trace tells us exactly where the app is spending its time, which is far more actionable than a description of "it feels slow."

The fastest way is built right into the app and needs no setup. There's also an advanced React profile for when we ask for component-level render data.

## Capture a trace from the app (recommended)

The built-in profiler records what Maestro is doing while you reproduce the slowness, then saves it as a single compressed file you can send us. It works on any installed build - no developer tools, no source checkout.

### Step 1: Start profiling

Open the command palette with `Cmd+K` (`Ctrl+K` on Windows and Linux), type **profiling**, and choose **Debug: Start Performance Profiling**.

A small dialog opens first. Press `Enter` to start, or `Escape` to cancel.

- **Stop after**: `30s`, `1m`, `2m`, `5m`, or `Buffer full`. The capture ends itself when the time is up. It still ends early if the trace buffer fills first, because past that point events are dropped. The first default is `1m`; after that the dialog opens on your last choice.
- **Send the result to an agent for analysis**: pick an agent (type to filter the list). When the profile is saved, that agent gets a new tab with a prompt to analyze the file. An agent named "Maestro" is picked for you the first time, if you have one. An agent on an SSH remote is marked "file is on this Mac", because the profile is saved on this computer.

<Note>
While a trace is recording, the wand icon in the top-left corner glows red and pulses. That's your reminder that profiling is on - it keeps running until the time limit, a full trace buffer, or you stop it.
</Note>

<Note>
If Maestro says performance capture is unavailable until it restarts, the system process that records traces has stopped. Restart Maestro, then start the capture again. `maestro-cli profiling status` shows the same message.
</Note>

### Step 2: Reproduce the slowness

With recording on, do the things that feel slow:

- Typing in the prompt input
- Switching between agents in the Left Bar
- Switching tabs, or opening a file
- Opening the Right Bar, Settings, or the image editor
- Whatever feels sluggish in your normal workflow

**Keep it short and focused.** A few seconds of the actual slow behavior is far more useful to us than minutes of everything. If you're chasing one specific lag, reproduce just that, two or three times.

### Step 3: Stop profiling and save

Open the command palette again (`Cmd+K`) and choose **Debug: End Performance Profiling**. This option only appears while a recording is active.

Maestro opens a Save dialog with a default name like `maestro-profile-2026-06-28T14-30-00.zip` on your Desktop. Pick a location and save. A progress window then shows the capture being stopped and compressed - a large trace can take tens of seconds to zip, so the bar keeps you posted until the file is written.

When the time limit or a full trace buffer ends the capture, there is no Save dialog: the profile goes to your Desktop. A notification then shows the full path, with **Copy path** and **Reveal** buttons, and names the agent that got the file if you chose one. It stays until you dismiss it, and it shows even when in-app notifications are turned off, because it is the result of something you asked for.

You can do the same from a terminal. `maestro-cli profiling start --max 1m --send-to Maestro` starts a capture that ends itself after a minute and sends the result to the agent named Maestro. `maestro-cli profiling status` shows the time left and the target.

### Step 4: Send us the trace

Attach the `.zip` to one of:

- A [GitHub Issue](https://github.com/RunMaestro/Maestro/issues) describing what felt slow
- A message in our [Discord](https://runmaestro.ai/discord)

Include a quick note about what you were doing when it lagged (for example, "typing in the prompt with 30+ agents in the Left Bar"). That context helps us line the trace up with the moment of slowness.

## What's in the trace

The `.zip` contains two files:

| File            | Contents                                                                          |
| --------------- | --------------------------------------------------------------------------------- |
| `trace.json`    | The raw timeline of rendering, layout, and JavaScript activity during the capture |
| `metadata.json` | Your Maestro version, OS, CPU, memory, and how long the recording ran             |

The trace records **performance timing, not your data**. It does not include conversation content, API keys, or tokens.

<Warning>
A trace can contain file paths and script URLs from your machine. Give the file a quick look before posting it in a public GitHub issue, or send it to us privately on [Discord](https://runmaestro.ai/discord) if you'd rather not share those openly.
</Warning>

<Tip>
The most useful trace is a focused 5-10 second capture of the one action that feels slow. Start recording, reproduce it a couple of times, stop. Short and targeted beats long and broad every time.
</Tip>

## Advanced: React component profile

When we're chasing a specific re-render problem we may ask for a React profile instead. It captures component-level render timing and requires running Maestro from source. This process takes about 5 minutes and captures only React rendering metrics.

### Prerequisites

- [Node.js](https://nodejs.org/) and npm installed
- Maestro cloned from source (`git clone https://github.com/RunMaestro/Maestro.git`) with dependencies installed (`npm install`)
- **Close the production Maestro app** before starting - dev mode with production data shares the same data directory

### Step 1: Launch React Developer Tools

Maestro is an Electron app, so the browser extension won't work. Install the standalone React DevTools instead:

```bash
npx react-devtools
```

This opens React DevTools in its own window. **Leave it running** - Maestro connects to it automatically in dev mode.

### Step 2: Start Maestro with your production data

In a separate terminal, from the Maestro repo:

```bash
npm run dev:prod-data
```

This launches Maestro in development mode but uses your real data directory - same agents, sessions, groups, and configuration you use day-to-day. You should see all your existing agents populate in the Left Bar.

<Warning>
Make sure the production Maestro app is fully closed first. Running both simultaneously against the same data directory can cause conflicts.
</Warning>

Once Maestro opens, the React DevTools window should display the component tree. If it still says "Waiting for React to connect…", restart DevTools (`npx react-devtools`) and then restart Maestro (`Ctrl+C` and re-run `npm run dev:prod-data`).

### Step 3: Start profiling

1. In the React DevTools window, click the **Profiler** tab (next to "Components")
2. Click the blue **Record** button (circle icon) to start profiling
3. You should see a "Profiling..." indicator confirming it's recording

<Tip>
Before recording, open the Profiler settings (gear icon) and enable **"Record why each component rendered while profiling"**. This gives us the most useful diagnostic data.
</Tip>

### Step 4: Reproduce the slowness

With profiling active, perform the actions that trigger lag (switching agents, scrolling long conversations, opening modals, typing in the input area). Reproduce the slow behavior 2-3 times, then stop. A short, targeted profile is far more useful than a 10-minute recording of everything.

### Step 5: Stop profiling

Click the **Record** button again (it turns from red back to blue) to stop recording. The Profiler renders a flamegraph and ranked chart showing all the React commits (re-renders) it captured.

### Step 6: Export and send the profile

1. In the Profiler tab, click the **export** button (the down-arrow icon in the top-left area of the profiler panel)
2. Save the `.json` file somewhere accessible (e.g., your Desktop)
3. Attach it to a [GitHub Issue](https://github.com/RunMaestro/Maestro/issues) or a [Discord](https://runmaestro.ai/discord) message

The exported React profile contains **only React rendering metrics**:

| Included                             | Not Included                     |
| ------------------------------------ | -------------------------------- |
| Component names and render durations | Conversation content             |
| What triggered each re-render        | API keys or tokens               |
| Render counts per component          | File contents from your projects |
| Component tree structure             | Personal data                    |

The React profile is safe to share publicly.

## Advanced: main-process runtime diagnostics (macOS)

Some crashes on macOS leave no native crash report. To keep a record of the main process up to the moment it stops, turn on the opt-in runtime sampler. It is off by default and works only on macOS.

1. Quit Maestro fully.
2. Start it from a terminal with the environment variable set:

```bash
MAESTRO_MAIN_RUNTIME_DIAGNOSTICS=1 /Applications/Maestro.app/Contents/MacOS/Maestro
```

While it runs, Maestro writes a snapshot every 15 seconds to `~/Library/Application Support/maestro/main-runtime-diagnostics/current.json`. The snapshot keeps the newest 20 samples (about 5 minutes). Each sample has the time, the process uptime, the V8 heap used and its limit, the resident memory (RSS), and counts of running agent processes, Auto Runs, Cue runs, and group chats. The file also names the Maestro and Electron versions and the main-process ID.

The next time you start Maestro with the variable set, the last snapshot moves to `previous.json`, so the record of the crash is kept. Attach `previous.json` to your [GitHub Issue](https://github.com/RunMaestro/Maestro/issues).

The snapshot holds numbers only: no conversation content, file contents, or keys.
