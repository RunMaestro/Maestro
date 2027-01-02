---
title: Federation
description: Run agents on a remote machine's own Maestro, so they keep working after your laptop sleeps, and see and drive them from your Left Bar. Built in, and used wherever a remote can run it.
icon: network-wired
---

Federation lets a Maestro that runs on another machine **own** an agent. That Maestro, a headless `maestro-cli host`, runs the turns, the queue, Auto Run, and Cue. The Maestro on your laptop is a **mirror**: it shows the hosted agents you keep in your Left Bar, streams their output, and sends your input. Close the laptop and the host keeps working. Open it again and the mirror reloads the current state.

Every Maestro (or `maestro-cli`) that drives a hosted agent is a **conductor**. One agent can have several: your laptop and your desktop, or you and a teammate on the same host. They all see the same tabs, transcripts, queue, and settings, because all of it lives on the host.

Federation is built in and **opportunistic**. Every SSH remote you add is a candidate: when one runs a Maestro host, you can move agents onto it or add the agents it runs to your Left Bar; when it does not, it stays a plain SSH remote and nothing changes. One right-click (**Move to Host**) turns an SSH agent into a hosted one that keeps running while your laptop sleeps, and Maestro installs what the remote needs. The laptop reaches the host over the SSH remote you already have. Nothing new listens on the network.

## SSH remote agent or hosted agent

Maestro has two ways to use another machine. An [SSH remote agent](./ssh-remote-execution) is owned by your local Maestro, which starts the provider over SSH for each turn. A hosted agent is owned by the Maestro host on the remote, so it keeps running while your laptop sleeps. Federation is the feature that makes this work; **Hosted** is what the Left Bar calls the result.

|                                                           | SSH remote agent | Hosted agent                         |
| --------------------------------------------------------- | ---------------- | ------------------------------------ |
| Who owns the agent                                        | Local Maestro    | Remote Maestro                       |
| Turn survives the laptop closing                          | No               | Yes                                  |
| Auto Run and Cue run while the laptop is off              | No               | Yes                                  |
| Agents created on the remote Maestro can be added locally | No               | Yes                                  |
| Several clients can use the same agent                    | No               | Yes                                  |
| Needs Maestro on the other machine                        | No               | Yes, and Maestro installs it for you |

You can turn an existing SSH remote agent into a hosted one with **Move to Host**. See [Move an SSH agent to its host](#move-an-ssh-agent-to-its-host).

### Tell them apart in the Left Bar

Every agent wears a mode pill under its name in the Left Bar and beside its name in the Main Window header. Hover it to see what it means and what to do next.

| Pill     | Agent            | What the hover card says                                                                                                                                                                                                                                          |
| -------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LOCAL`  | Local agent      | Runs on this machine                                                                                                                                                                                                                                              |
| `REMOTE` | SSH remote agent | Runs over SSH and stops when this machine sleeps. Then the next step: **Move to Host** (which sets up a host on the remote first when it has none), or the setting to turn on first when hosting is off. While an automatic move waits or is blocked, it says why |
| `HOSTED` | Hosted agent     | Runs on the remote and keeps working while this machine sleeps. When the host is not connected, it says that the agent shows its last known state, and why                                                                                                        |

A hosted agent stays in its own group (or ungrouped), like any other agent, and wears `HOSTED` where it wore `REMOTE`. The `HOSTED` pill's color shows the host's connection:

| Color  | Connection                                                                     |
| ------ | ------------------------------------------------------------------------------ |
| Accent | Connected                                                                      |
| Orange | Connecting or reconnecting                                                     |
| Red    | Connection lost, no host running, Maestro not installed, or the forward failed |

Hover the badge to see why a host is out of reach. Clicking a hosted agent's row opens it on its host; while the host shows no copy of it, the row shows the local copy as it was.

## How it connects

```mermaid
sequenceDiagram
    participant L as Laptop Maestro
    participant S as SSH
    participant H as maestro-cli host (remote)
    L->>S: maestro-cli host endpoint --json
    S->>H: runs as the SSH user
    H-->>L: port, token, CLI secret (kept in memory only)
    L->>S: local forward to the host's loopback port
    L->>H: list agents, subscribe to live events, send input
```

- **SSH is the authentication.** On every connect the laptop reads the host's own port, token, and CLI secret over SSH. It keeps them in memory and never writes them to disk.
- **The host stays on loopback.** The laptop reaches it through an SSH local forward. No port is opened on the remote's network. The forward runs on its own private SSH connection and skips any `LocalForward` your ssh config sets for that host, so a tunnel you open yourself (a VNC forward, for example) keeps its port. On Windows, whose OpenSSH cannot do this, the forward also opens your config's forwards; one whose port is taken is skipped with a warning.
- **Opportunistic, with an opt-out per remote.** Maestro probes every enabled SSH remote once at startup, with one SSH call, to see whether it runs a host. A remote with no host stays a plain SSH remote and is not shown as a peer. Maestro probes it again after the laptop wakes, when you edit your SSH remotes, after **Move to Host** sets up a host, or **Start Host**, and every 15 minutes. A host that should answer and does not (it was found but did not accept the connection, the SSH forward failed, or a connected host dropped) is tried again sooner: after 30 seconds, then 1, 2, and 5 minutes. An action on an agent whose host is not connected (a send, a new tab) looks for the host at once too, at most once in 30 seconds after a try that found none. Turn **Hosted agents** off on a remote and Maestro never probes it.
- **One at a time.** Maestro connects to the remotes one after another, never at the same time, so a laptop with many remotes does not start an SSH storm.
- **The host is the only record.** Mirrored agents live in memory only. They are never written to your local agent store, so a disconnect or a removed remote cannot damage local data.

A remote with Federation on and a running host is called a **peer**. Its peer name is the remote's name, or its ID when two remotes share a name. A peer's agents are addressed as `peer:agent`, for example `build-box:docs`.

## Setup

Hosting is opt-in. Both **Run hosted agents on their host** and **Move SSH agents to their host automatically** are off by default (in **Settings > SSH Hosts > Hosted agents**), so every SSH agent stays a plain SSH agent until you turn them on. With both on, Maestro does the whole job on its own, one remote and one agent at a time:

1. It checks each SSH remote for a Maestro host.
2. Where a remote has an SSH agent but no host, it installs its own `maestro-cli` there. A `maestro-cli` too old to run a host is upgraded the same way. See [What Maestro installs on the remote](#what-maestro-installs-on-the-remote).
3. It registers the host with the remote's service manager and starts it. See [Durability](#durability).
4. It moves each SSH agent onto the host once every [sanity check](#automatic-moves-and-their-sanity-checks) passes.

When it cannot do a step on its own, it tells you what to do. See [When Maestro needs you](#when-maestro-needs-you).

To do the same steps by hand (or with automatic moves off), right-click the agent in the Left Bar and choose **Move to Host**. When the remote runs no host yet, the window first offers **Set Up Host**, which installs and starts it. If hosting is off, Set Up Host also turns on **Run hosted agents on their host** and the remote's **Hosted agents** switch (enabling the remote if it was disabled), since asking for a host is the opt-in. Once the host answers, the same window shows the plan: what moves and which env vars stay. Confirm to move the agent. From the CLI:

```bash
maestro-cli remote-host install build-box --start
maestro-cli lift docs
```

The provider CLIs your agents use (Claude Code, Codex, and so on) must already be installed on the remote and logged in as the SSH user. An SSH agent that already worked there has them.

### Automatic moves and their sanity checks

Maestro moves an SSH agent onto its host only when all of these hold:

| Check                                                                                                            | When it fails                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| The agent can be lifted at all (an SSH agent, not moved yet, its remote enabled with Federation on)              | It stays an SSH agent. It is not tried again until its record changes                                                                               |
| No turn is running                                                                                               | It waits, and moves on a later pass once it is idle                                                                                                 |
| The host can run the agent's provider (skipped when the agent names its own binary path)                         | Blocked: install the provider on the remote and log in to it as the SSH user                                                                        |
| No secret env var stays behind on this machine                                                                   | Blocked: move it with **Move to Host** and check **Send secret env vars too**, or set those variables on the remote and remove them from this agent |
| Every refusal the lift itself would make (for example a provider session folder that does not exist on the host) | Blocked, with the lift's own reason                                                                                                                 |

A blocked agent is tried again when its record or its remote changes, or after an hour. Maestro also runs a pass every five minutes, when a remote connects or drops, and when you edit an agent. **Run Now** in Settings > SSH Hosts, or `maestro-cli federation auto run`, runs one at once.

Maestro never replaces a running host on its own to upgrade it, because that would interrupt its work. A host on an older version keeps running and gets agents, and the status names the upgrade command.

An agent you moved back with **Move Back from Host** is never moved automatically again. Turn **Move SSH agents to their host automatically** off and the moves stop: **Move to Host** stays a right-click, and Maestro changes nothing on a remote by itself (a stopped host stays stopped until you use **Start Host**). With **Run hosted agents on their host** off, Maestro opens no connection to a remote for Federation at all. To keep one remote out of all of this, turn its **Hosted agents** switch off.

### When Maestro needs you

Whatever Maestro cannot do itself ends with the reason and the one thing you have to do, in four places:

- **A toast**, when an agent moves and when something new needs you.
- **The agent's badge.** The `REMOTE` pill turns red. Hover it for the reason and the fix.
- **Settings > SSH Hosts > Hosted agents**, which lists every remote and agent with its state, and **Run Now**.
- **`maestro-cli federation auto`**, the same list. It exits `1` when something needs you, so a script can check it.

The usual cases:

| Message                                       | What to do                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lingering is off for the SSH user             | Run `sudo loginctl enable-linger <user>` on the remote once, so the host survives logout and starts at boot                                                                                                                                                                                                                                          |
| A provider is not available to the host       | Install it on the remote and log in as the SSH user. If it lives outside `~/.local/bin` or a Node version manager, add `export PATH="<its folder>:$PATH"` to `~/.maestro/host.env` on the remote (Maestro never rewrites that file), then **Start Host**                                                                                             |
| Secret env vars would stay on this machine    | **Move to Host** with **Send secret env vars too**, or set them on the remote and remove them from this agent                                                                                                                                                                                                                                        |
| Could not download Node.js, or install SQLite | Let the remote reach nodejs.org and the npm registry, or install Node.js 22+ there                                                                                                                                                                                                                                                                   |
| A `maestro-cli` that Maestro did not install  | **Move to Host** offers **Install Maestro's Own Copy**                                                                                                                                                                                                                                                                                               |
| No service manager (Windows, a container)     | Shown as a note, not a blocker: Maestro starts the host again when it finds it stopped. To start it at boot yourself, run `~/.maestro/bin/maestro-host-service` from your init (Linux), or on Windows add a Task Scheduler task "At log on" that runs `"C:\Program Files\Git\bin\bash.exe" -lc "~/.maestro/bin/maestro-cli host start --foreground"` |

### What Maestro installs on the remote

Maestro installs into `~/.maestro` on the remote, as the SSH user. It never asks for sudo and runs only as the SSH user you connect as. The install writes nothing outside that folder, npm's cache included. Registering the [service](#durability) adds one file in the service manager's folder (`~/.config/systemd/user/maestro-host.service`, or `~/Library/LaunchAgents/sh.maestro.host.plist`), and may turn lingering on for that user.

| On the remote             | What Maestro uses                                                                                                                                    |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maestro-cli`             | This machine's own copy, with its prompts, so both sides run the same version                                                                        |
| Operating system          | Linux, macOS, or Windows through Git Bash or WSL (the same POSIX shell an [SSH agent needs on Windows](./ssh-remote-execution#windows-remote-hosts)) |
| CPU                       | x64 or arm64                                                                                                                                         |
| Node.js                   | The remote's own Node.js 22 or newer when it has one. Otherwise Node.js 24 from nodejs.org, checked against nodejs.org's SHA-256 list                |
| SQLite (`better-sqlite3`) | Installed with npm for that Node.js. A prebuilt binary when one exists for the platform, else built from source                                      |

The remote needs to reach nodejs.org (only when it has no Node.js 22 or newer) and the npm registry. Where no prebuilt SQLite binary exists, it also needs python3, make, and a C++ compiler.

The new install is staged beside the old one and swapped in only after SQLite loads and the CLI runs, so a failed install leaves the old one working. When something stops the install, the window says why and what to do. Two cases offer a button to continue:

| Refusal                                                                                      | Button                                                                                                           |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| A host on an older version is running                                                        | **Upgrade and Restart Host**: stops it once its work in flight finishes, upgrades, and starts it again           |
| The remote has a `maestro-cli` that Maestro did not install (Maestro.app, the server bundle) | **Install Maestro's Own Copy**: leaves the other one alone and puts a copy in `~/.maestro` that takes precedence |

A remote Mac that runs the Maestro desktop app is already a host while the app is open. Its agents show up without an install.

### Turn hosting off for one remote

Open **Settings > SSH Hosts**, edit the remote, and switch **Hosted agents** off. Maestro then never probes that remote for a host, and its agents stay SSH agents. From the CLI:

```bash
maestro-cli list ssh-remotes
maestro-cli update-ssh-remote 3f2a --federation off
```

### Check the host

```bash
maestro-cli remote-host status build-box
maestro-cli remote-host start build-box
```

`remote-host status` reports whether Maestro is installed, whether a host runs, and whether its version differs from yours. `remote-host start` starts a stopped host. Neither prints the host's token or secret. In the desktop app, open a hosted agent whose host went down and choose **Start Host** in the banner above its tabs: it installs or upgrades `maestro-cli` first when it needs to. To keep the host running across reboots, see [Durability](#durability).

### Stop the host or remove it

Open **Settings > SSH Hosts** and use the remote's **Stop Host** or **Remove Host** button. Each asks first and says what changes. From the CLI:

```bash
maestro-cli remote-host stop build-box
maestro-cli remote-host uninstall build-box
```

**Stop Host** (`remote-host stop`) disables the boot service, so the host does not come back after a reboot, and stops the host once its work in flight finishes. The install and the host's data stay. **Remove Host** (`remote-host uninstall`) also removes the service file and everything Maestro put under `~/.maestro`. It keeps `~/.maestro/host.env`, any `maestro-cli` Maestro did not install, and the host's data directory (`--purge-data` on the CLI removes it too). When the host still holds agents, both name them and ask again before they go on; going on leaves those agents behind on the remote, with their data and no host to run them. When the boot service cannot be disabled, the action fails and says the host comes back at boot. Both turn the remote's **Federation** switch off once they change something, so Maestro does not start the host there again; switch it back on to use the host again. On a remote Mac where the Maestro desktop app is the host, both say so and change nothing: quit the app there to stop it. `remote-host status` shows whether the boot service is still registered.

### See the host's agents

The Left Bar shows the agents you moved to a host, added individually, or included by linking a station.

To add one, open **New Agent** and choose the host in **Runs on** at the top right. A host with agents to add shows how many. If Maestro lost the connection to that host, New Agent connects to it again when you pick it and shows the list once the host answers. New Agent then lists the agents that host runs and your Left Bar does not show yet, with each one's provider, host group, and folder. Pick one and a group, and click **Add Agent** (or press <kbd>Enter</kbd>). To create a new agent on that host instead, choose **New agent on** followed by the host name, at the top of the list; the form then links back to the list. **Add Hosted Agent** in the command palette opens New Agent on the first host with agents to add.

The new row opens the agent on its host. It takes the host agent's name and shared settings, so the settings sync starts in step. **Remove Agent** on that row later removes only your row; the host keeps its agent.

### Link a station

Turn on **Run hosted agents on their host** in **Settings > SSH Hosts** and make sure the remote has a reachable Maestro host. Open **Link Station** from the command palette and select that host. The Left Bar adds a collapsible group with the station's connection status, even when its roster is empty. The link and collapse state are saved on this desktop. A station shows its own agents and can have its own links to other stations.

Each station includes the host's groups and subgroups, with worktree agents nested under their parent agent. Ungrouped agents appear directly under the station. Group membership follows the host's live roster. Expand or collapse the displayed groups independently on this desktop.

Select an agent in the group to use the usual chat, tabs, streaming output, and Stop control. The host owns the turns and queue. During a disconnect, the group keeps its last known rows, and work already on the host can continue there. When the connection returns, Maestro refreshes the roster and open conversation from the host. For rows added by a station, the host also owns any retry of work it already accepted. Those rows can run AI turns only on their station.

Use **Unlink Station** on the group header or in the palette to remove the link from this desktop. Rows the station added are removed locally. Agents you added individually or moved to that host return to their previous placement with their existing tabs. The host keeps its agents and continues running its work.

With the Left Bar focused, use Up and Down to reach the station header and **Unlink Station**, including on an empty station. Press Enter or Space to activate the focused button. Tab moves between panels. To link from the keyboard, open Quick Actions with Cmd+K or Ctrl+K and run **Link Station**.

Right-click a hosted row to copy its current `peer:agent` target, reconnect its host, or start a stopped host. Maestro reconnects peers automatically after the laptop wakes.

For station commands, use the SSH configuration ID shown as `remoteId` in `federation peers --json`. Use `federation station list --json` to find a linked station's ID even while Federation is off.

```bash
maestro-cli federation peers --json
maestro-cli federation station link <remote-id>
maestro-cli federation station list
maestro-cli federation station collapse <remote-id>
maestro-cli federation station expand <remote-id>
maestro-cli federation station collapse <remote-id> --group <host-group-id>
maestro-cli federation station expand <remote-id> --group <host-group-id>
maestro-cli federation station unlink <remote-id>
```

Use the group IDs from `federation station list --json` to fold or unfold a group inside a station.

Individual agent and peer commands are still available.

```bash
maestro-cli federation agents                 # every agent your hosts run, and which ones the Left Bar shows
maestro-cli federation agents --not-added     # only the ones your Left Bar does not show
maestro-cli federation add build-box:docs --group Research   # add one (agent id, id prefix, or name)
maestro-cli list agents --peer build-box      # the agents on one peer
maestro-cli list agents --all-peers           # local agents, then every peer
maestro-cli federation peers                  # what the desktop probes, with connection state
maestro-cli federation reconnect build-box
```

## Drive a hosted agent

A hosted agent is the same agent it was as an SSH agent. It opens in the same Main Window, with the same Right Bar (Files, History, Auto Run), the same header buttons, terminal mode (<kbd>Cmd</kbd>+<kbd>J</kbd>), file tabs, and browser tabs (they [load through the host](#browser-tabs-load-through-the-host)). The one mark that it is hosted is the `HOSTED` pill beside its name in the header and in the Left Bar. Hover it to see which host runs it and how the connection stands.

What changes is where its AI turns run. A message you send goes to the Maestro host on the remote instead of starting the provider over SSH from here, so the turn keeps going while your laptop sleeps:

- **Send** a message, with images (paste, drop, or **Attach Image**). While a tab is busy, the message queues on the host. It shows as a queued card, and **Remove** and **Hold** / **Resume** on it act on the host's queue.
- **Attach a document** by dropping it into the desktop chat of an SSH-linked station. Choose **Attach temporarily** to keep it in the station's system temporary directory, or **Copy to project** to keep it at the agent's project root. Maestro inserts the remote reference into the draft after uploading. From the local CLI, use `maestro-cli drafts attach <tab-id> <local-file> --agent <local-agent-id> --placement temporary|project` (choose one placement).
- **Stop** a running turn from the Thinking pill or the shortcut. The Stop reaches the host.
- **A shell command** (`!command`, or **Run** on a code block) runs on the host too. Its card streams here, **Stop** ends it there, and the command goes on when this computer sleeps or quits Maestro. See [Shell commands on a hosted agent](#shell-commands-on-a-hosted-agent).
- **New tab**, **close**, **rename**, **star**, and **pinned messages** act on the host's tabs, from the tab strip and the shortcuts, as for any agent.
- The model, effort, read-only, and save to History pills under the message box are yours: they go with each message you send and never change the tab for other conductors. See [Settings of a hosted agent](#settings-of-a-hosted-agent).

The tabs and transcripts you see are the host's, copied into this machine's record of the agent as they change, including the live output of a running turn. The copy stays here, so the agent still shows its last known state when the host is out of reach, and a later Move Back from Host keeps every conversation. Conversations this machine kept from before the move stay in the tab strip; a message sent in one of them goes on in the same tab, which Maestro then opens on the host.

The Right Bar's History shows what the host recorded together with the entries from before the move (see [History](#history)). Files, Auto Run documents, the Memory Viewer, and Agent Sessions read the remote over SSH, as they did before the move.

A send while the host is not connected is kept on this machine, as an SSH agent's message is when its link is down. Agent Resilience shows its auto-retry card on the tab and sends the message when the host is back. With Agent Resilience off, the send fails with an error toast and your draft stays in the composer. The `HOSTED` pill turns red, and its hover card says why. A turn that was running when the link to the host dropped ends here with an error, and its message is kept the same way. When the host is back, Maestro reads the host's transcript first and sends the message again only if the turn stopped with the host. See [Agent Resilience: Hosted agents](./agent-resilience#hosted-agents).

**Run** in the Auto Run panel starts the run on the host, which runs the loop over the same documents with the panel's options: loop, model, effort, prompt, task selection (one task or one document per turn), and auto-resume after an error. Its progress, Stop, Skip, and Resume work here as for a local run.

### Browser tabs load through the host

A hosted agent's dev servers run on its host, so its browser tabs load through that host: `http://localhost:3000` in the tab is port 3000 there. This is the same feature, with the same switch in **Edit Agent** and the same error and **Retry** when the host is out of reach, as for an SSH agent. See [Browser Tabs Load Through the Remote](./ssh-remote-execution#browser-tabs-load-through-the-remote).

The switch is this computer's own: another conductor of the agent keeps theirs.

- **A station linked over SSH** uses that SSH remote.
- **A station paired without SSH** uses the paired connection. The host must run a version of Maestro that has this feature; until it does, the tab says that the host needs an update. Only a computer paired for Federation can use it, only while the host's owner allows it (below), and unpairing it closes its open connections.
- **An agent the host itself runs on a third machine** still loads through the host, not through that machine.

#### Network access of a paired computer

Loading pages through a host means that the paired computer opens connections from the host's network. The host's owner decides that for each paired computer, under **Remote Desktop Access > Manage access > Paired devices > Network access**.

- **Computers paired before this switch existed have it off.** Turn it on once if you want their browser tabs to load through this computer.
- **A new pairing has it on**, because the approval screen names it.
- **Turning it off takes effect at once.** Open connections close, and the tab on the other computer says that the owner does not allow it.
- **The paired computer cannot change it.** From a shell on the host, `off` applies at once, and `on` first asks the person at the host in a dialog.
- **The host logs each connection** it opens or refuses, in the System Log: the device, the target host and port, and the result. It never logs the page address or its content.

```bash
maestro-cli federation devices                          # on the host: who is paired, and is it on
maestro-cli federation network-access <device-id> off   # stop it now
maestro-cli federation network-access <device-id> on    # asks the person at the host first
```

The switch covers browser tabs. A paired computer can still run agents on the host, and an agent can use the network itself. To end that as well, remove the device.

**Link-local and cloud metadata addresses** (`169.254.0.0/16`, `fe80::/10`, and the metadata services of the large cloud providers) never open through a paired host, also when a name resolves to one. On a cloud machine they hand out its credentials.

### Link the agents on two computers

When two computers are paired, you can let **every** agent on one consult and delegate to **every** agent on the other, in both directions, instead of adding peers one at a time. It is off until you turn it on, and a pairing from an earlier version stays off.

1. On each computer, open **Remote Desktop Access > Manage access**.
2. Find the other computer. A computer that connects to this one is under **Paired devices**. A computer that this one connects to is under **Computers this one connects to**.
3. Turn on **Link agents**. Until the other owner does the same, the row says **Waiting** and nothing is shared, not even agent names.

While it is on:

- **Every agent is included**, and so is one you add later. Each agent sees the others in its [Peer Agents](./agent-delegation#what-the-agent-sees) list, with the name of their computer.
- **Ask for one by ID or by computer:** `maestro-cli ask <agent-id> "..."` or `maestro-cli dispatch "Desk:Builder" "..."`. A dispatch opens a new background tab on the other computer.
- **The [consultation budget](./agent-delegation) still applies.** A chain that crosses computers keeps its count on each of them, so two agents cannot hand work back and forth without end.
- **Either owner can turn it off at any time.** It stops at once in both directions, and an answer still on its way is not delivered. Peers you set by hand stay as they are.

> [!WARNING]
> An agent acts with the permissions it has on its own computer. Turn this on only for a computer you trust to start work on yours. An agent there can also pass on a request from any agent it is allowed to reach.

```bash
maestro-cli federation links                            # the computers, the state, and the agents each shares
maestro-cli federation link-agents <computer-id> on     # this computer's side; asks the person here first
maestro-cli federation link-agents <computer-id> off    # stop it now
```

**Limits:** it needs paired computers, both running a Maestro with this setting, and a live connection between them: a station that you only reach over SSH is not included. It works for `ask` and `dispatch` from an agent or a script, not for an `@mention`. An agent that runs on an SSH remote can be asked, but it cannot start a call over the link itself. `--notify-on-complete`, `--tab`, `--queue`, and `--with-context` do not cross computers. An agent that is itself hosted on a third computer is not shared. A row with no access for a [hosted agent](#settings-of-a-hosted-agent) in the **Peers** tab keeps that agent out of the list.

### Shell commands on a hosted agent

[Command mode](./general-usage#command-mode-) and the **Run** button of a code block run on the agent's host, in the agent's folder there, with the environment variables of the SSH remote and of **Settings > Environment**, as they did over SSH. So does `maestro-cli dispatch --shell`.

- **The host keeps the card.** Every computer that shows the agent gets the command, its output, and its exit code. In a tab that several computers used, the card names the one it was typed on.
- **A lost link does not end the command, and never starts it twice.** When the link is back, the card catches up and shows how the command ended.
- **On another computer**, and after you reload the window, the card shows live output again. **Stop** works there too.
- **A quiet command reports less often.** Output that keeps coming shows within about a second. After a pause, or while the window is hidden, the next output can take a few seconds to show.
- **Move Back waits for the command.** While one runs, moving the agent back to this computer is refused as busy. Wait for it, or press **Stop**. A card of a running command cannot be deleted either.
- **If Maestro on the host quits**, a command it was running ends, and its card says so when the host starts again.
- **If the host cannot run it, the card says why** and nothing runs anywhere else. A host on an older version asks you to update Maestro on it.

A Cue shell command (`action: command`) of a hosted agent runs on the host in the same way. Cue gets its output, exit code, and timeout as before.

### Reopen a past conversation

Resume a conversation from History or Agent Sessions and it opens as a tab here with its transcript. The tab is made on the host too, and the host resumes the same provider session, so the agent remembers the conversation.

- **If the host cannot be told which conversation to resume**, nothing is sent and a message says why. Send again to try again.
- **If the host's provider no longer has that session**, the turn ends with an error card that says so. Use the card to go on with the transcript as context.
- **The other computers** show the tab, its name, and every message from then on. The messages from before it was reopened stay on the computer that reopened it.
- **A Grok conversation** cannot be reopened this way: its session belongs to the machine that started it.

### Close the lid, open it again

The queue and the turns belong to the host, so they keep going while your laptop sleeps. A message you queue goes to the host's queue as soon as the message ahead of it has reached the host. One exception: a message that `@mentions` another agent waits on this machine, because its consult runs here when its turn starts, and the messages behind it on that tab wait with it. When it wakes, Maestro reconnects each peer and reads its current state again: the agent list, which tabs are busy and since when, the messages still waiting in each queue, and the transcript of the tab you look at. A turn that started while you were away shows as busy with its real elapsed time, and a message the host already ran is gone from the queue and present in the transcript. The History column reads the host again too.

### Several computers on one agent

Every computer connected to a host works in the same conversations. Tabs, messages, the queue, and live output are the host's, so a tab you open or a message you send on one computer shows on the others.

- Each message carries the name of the computer it was sent from. Once a second computer has written in a conversation, every message in it shows its sender above the text. A conversation only one computer wrote in shows no names.
- A queued message shows its sender when another computer queued it.
- The name stays with the message when the agent moves to a host or back. `maestro-cli session show <tab-id>` prints it, and `--json` gives it as `sentFrom`.
- Messages sent before this release, or from an older Maestro, carry no name.
- A tab's name, star, and [pinned messages](./general-usage#pinned-messages) are the same on every computer. An older host does not keep pins: they stay on the computer you made them on, and go to the host when it is updated.
- A snooze is yours alone. The tab leaves this computer until it wakes, and stays open on the host and on the other computers. If one of them closes it meanwhile, it still comes back here. **Dismiss** in Snoozed Tabs closes the tab on the host too.
- An unsent draft, which tab each computer has open, which tabs are unread, and the order of the tabs stay on that computer.

### History

The Right Bar's History tab (<kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>H</kbd>) shows a hosted agent's History. It is the same History panel a local agent has: the activity graph, the type, host, and sender filters, search, and the detail view. Deleting an entry and marking it validated work too: the change is made on the host, and here for an entry from before the move.

The entries come from the host and from this computer. The host has the agent's own History since the move, plus the shared History of its project (`<project>/.maestro/history/`). That is the same shared History desktops already use when several people work one project over SSH, so the host's entries and theirs appear together:

- Each turn's entry names the machine it was sent from. A message you send from your laptop shows your laptop's hostname. A turn the host starts itself (Auto Run, Cue) shows the host's hostname.
- The host writes its entries to its own file, `history-<hostname>.host.jsonl`. A desktop on the same machine keeps `history-<hostname>.jsonl`, so neither hides the other.
- Sharing is opt-in, as on a desktop. The host writes the shared file for an agent when the project already has a `.maestro/history/` folder (a desktop with **Sync history** on creates it), or when the agent's record has `shareHistoryToProjectDir` on. Otherwise the host keeps the entries in its own History only, and the mirror still shows them.
- Entries from before the move stay on the computer the agent moved from, and only that computer shows them.
- **Move Back from Host** brings the host's entries home, each one once, however often the agent moves.
- Director's Notes and `maestro-cli director-notes history` include what the host recorded. A host that does not answer holds them up for a few seconds at most: Director's Notes then shows the last entries it read, and the CLI names the host it could not read.
- The Usage Dashboard counts a turn on the computer it was sent from. A turn the host started itself is not in its activity counts.

The same actions work from the CLI with a `peer:agent` target, through the same code the desktop uses:

```bash
maestro-cli send build-box:docs "Summarize the open PRs"
maestro-cli interrupt build-box:docs
maestro-cli tab new --agent build-box:docs
maestro-cli tab star active --agent build-box:docs
maestro-cli tab delete-message active <message-id> --agent build-box:docs
```

`maestro-cli show agent` and `list sessions` read the host for an agent in your Left Bar too. When the host does not answer they say so and show what this computer has.

`show agent`, `ask`, and `dispatch` also take a `peer:agent` target. [Agents on a Peer](./cli#agents-on-a-peer) lists every verb and the options a peer refuses.

## Settings of a hosted agent

A hosted agent's settings belong to its host, and every conductor that drives it follows them. When Maestro connects to a peer it loads the host's settings. While it stays connected, the host sends every change as it happens, so when one conductor changes the agent's default model, everyone else sees it.

Change the shared settings with the agent's own **Edit Agent**, as for any agent: its changes and `maestro-cli update-agent` go to the host. From the CLI, `maestro-cli update-agent <peer:agent> --model ...` changes the host directly.

- **Shared (on the host):** name, provider, working directory, model, effort, context window, custom path and arguments, nudge message, new session message, bookmark, token source (maestro-p mode), Codex transport, harness control mode, the Auto Run folder (only inside the working directory, as in a lift), custom env vars, the Peers tab (peer rows, group and worktree grants, and how peers see this agent), Additional Directories, the Agent Resilience retry switches, Codex automatic reset, the agent's Codex Cyber Access program, and each tab's name, star, and pinned messages.
- **Yours only:** a tab's model, effort, Codex Daybreak switch, read-only, and save to History, set with the chips in the hosted agent's composer. They go with each message you send from that tab and are never saved on the host, so another conductor on the same tab keeps theirs. `maestro-cli send <peer:agent>` takes the same choices with `--model`, `--effort`, `--cyber-access-program`, `--read-only`, and `--no-history`. Thinking display and Enter to send also stay with you. So does [Auto Drive](./general-usage#auto-drive): your Maestro reads the reply when a turn ends on the host and answers for you.
- **Additional Directories** are paths on the host. One that does not exist there is left out when a turn starts, and stays in the setting.
- **Never sent:** the Left Bar group, the SSH settings, the maestro-p binary path, and what belongs to this machine's Maestro: the Local Models gateway and model source, the Maestro token proxy and its background requests, the System One switch, provider options shared by every agent of a provider, and the voice wake phrase. A secret env var syncs only when the host already holds it (you sent it with `--with-env`). A host env var you never set on this agent is never changed or copied back.
- **Peer rows name agents by id, and ids differ per machine.** A row for another agent you lifted to the same host is sent with that agent's id on the host, and a row for an agent the host already holds is sent as is. A row for an agent anywhere else (this laptop, another host) is not sent: the host holds no agent by that id. It stays on this machine, and the Peers tab marks it **Not honored by** _host name_. Lift that agent to the same host and the row is sent on the next sync. In Edit Agent of a mirrored agent, the Peers picker lists the host's agents.
- **A hosted agent consults and delegates from its host.** Its turns run there, with the host's `maestro-cli`, so `ask` and `dispatch` from such a turn reach the agents on that host, and `peer:agent` on any Federation peer set up on that host. Your own machine is one of them only when the host has an SSH remote for it and a Maestro host runs on it. A target the host cannot reach is refused by name (`TARGET_OFF_HOST`), and a peer that is set up but down is reported as that. This is the same whether the host is `maestro-cli host` or a full Maestro desktop.
- **Consults and dispatches between machines share one budget chain.** Each machine counts the chain against its own [consultation budget](./agent-delegation#the-consultation-budget), so two hosts that hand work back and forth stop at that limit. Every machine in the loop needs a version that carries the chain. A dispatch to a peer still cannot take `--notify-on-complete`: a callback wakes only an agent on the machine that sent it.
- **Env vars when the host is a Maestro desktop:** the host tells this machine the names of its secret env vars, never their values, so a secret one is neither compared nor sent. Change it on the host, or from the CLI with `maestro-cli update-agent <peer:agent> --env`, which replaces all of the agent's env vars with the ones you list. When you change another env var here, the host keeps its secret ones. A desktop host on an older version reports no env vars at all: your env changes wait until it is updated.
- **When the peer is down:** your change waits, marked pending, and goes out when the peer reconnects.
- **When the host changed the same setting since:** nothing moves until you choose. A toast names the settings; click it, or open **Review Federation Settings Conflicts** from the command palette. For each setting, take the host's value, keep yours, or, for the nudge message, new session message, and custom arguments, ask the agent to **Merge** the two. A merge is a proposal you can edit, and it is used only when you click **Use this**. From the CLI: `maestro-cli federation conflicts`, then `maestro-cli federation resolve <agent> <field> --take host|local` or `--value <merged text>`.
- **The first sync of an agent:** any setting that differs between this machine and the host shows as a conflict, with the host's value as the suggested choice. A lift sends every setting, so a newly moved agent starts with none.
- **When the host refuses a change:** for example, a new working directory while a turn runs. A toast says why, and the host's value stays.

### Where each setting lives

When **Edit Agent** shows a hosted agent (a lifted agent's own row, or a mirrored agent), every field carries a small badge:

| Badge                      | Meaning                                                                                                        |
| -------------------------- | -------------------------------------------------------------------------------------------------------------- |
| **From host**              | The value is the host's. A change goes to every conductor.                                                     |
| **Yours only**             | Your own choice. It is never sent to the host.                                                                 |
| **This machine**           | It means something only on this machine, so it is never sent.                                                  |
| **Not synced yet**         | The host should hold it but cannot yet, so a hosted agent runs without it. Hover for the reason.               |
| **Pending on** _host name_ | You changed it here and the host has not taken it yet (the peer is down, or the change is on its way).         |
| **Conflict**               | You and the host both changed it. Click it to open **Federation Settings Conflicts** and choose which to keep. |

An ordinary local agent shows no badges.

Read the same facts with `maestro-cli show agent <peer:agent> --json` (or the id of a lifted agent): the `federation` block names the host agent and gives each field its `scope`, its badge `label`, the reason (`why`), and whether it is `pending` or in `conflict`. Without the desktop app running, every scope is still there and `stateKnown` is `false`. The host's copy of the settings is in the same output.

### More than one conductor

Any number of conductors can drive one hosted agent at the same time.

- **Messages** from every conductor wait in the host's one queue for that tab, in the order the host received them. Each History entry names the machine the message came from.
- **Shared settings** changed by one conductor reach the others within moments, while they are connected, and on their next connect otherwise.
- **Your own tab choices** (model, effort, read-only, save to History) never reach anyone else. Two conductors on the same tab can send with different models.
- **Stop** stops the turn for everyone: the turn runs on the host, not on your machine.
- **Delete** on a message you sent removes it and its reply for everyone, and from the agent's context on the host. A host that runs without the Maestro desktop can delete only in Claude Code agents.
- Anyone who can drive an agent can make it do anything its permissions allow on the host. Drive only agents on machines you trust, with people you trust. See [Known limits](#known-limits).

## Move an SSH agent to its host

An SSH remote agent already runs its provider on the remote as the SSH user, so its provider session files are already there. A **lift** moves the agent onto the host on that remote:

- The host gets an agent with the same remote working directory, provider, model, effort, and arguments.
- Every visible tab moves with its transcript and its provider session ID, so the next turn resumes the same conversation. Queued messages move too. A message the host does not take stays in the queue on this computer, held.
- Non-secret custom env vars move. Secret ones stay on your laptop unless you choose to send them. The variable that selects the provider's config or session directory (such as `CLAUDE_CONFIG_DIR` or `CODEX_HOME`) always moves.
- Your local agent keeps its tabs and transcripts but becomes a pointer. Its Left Bar row stays in its group with a `HOSTED` pill, and clicking it opens the agent on its host, with the tabs it kept here listed after the host's. Sends to the local copy are refused. Its settings follow the host from then on (see [Settings of a hosted agent](#settings-of-a-hosted-agent)).
- Additional Directories, the Agent Resilience retry switches, Codex automatic reset, and the agent's Codex Cyber Access program move. What cannot move is named in the plan: env vars you parked with the eye button (by name, never by value), any of these settings when the host runs an older Maestro, and Codex automatic reset when the host is headless.
- Settings the import cannot carry (bookmark, token source, Codex transport, harness control mode) are sent right after it, so the hosted agent starts with all of them.
- A Claude Code agent with no token source chosen keeps the one it ran with: the Claude TUI over SSH, or the API when the remote has no maestro-p. The lift writes that choice on both copies, because an unset token source means the API on the host. Moving the agent back takes it off again, unless you changed it since.

From the desktop, right-click the agent in the Left Bar and choose **Move to Host**, or run it from the command palette. The **Hosted agent** switch in **Edit Agent > SSH** does the same: it first checks that the remote runs Maestro 1.1.1-RC or later (`maestro-cli remote-host status` reports this as `hostedAgents`), offers **Install Host** or **Upgrade Host** when it does not, then opens **Move to Host**. Switching it off opens **Move Back from Host**. When the remote runs no host yet, it sets one up first and then continues. Either way it shows the plan (what moves and which env vars stay) before anything moves.

When the move is done, the window says what moved and what hosting gives the agent. It also asks the remote whether the host stays up after you disconnect, and shows the command to run there when it does not. From the CLI:

```bash
maestro-cli lift docs --dry-run    # the same plan, nothing moves
maestro-cli lift docs              # move it
maestro-cli lift docs --with-env   # also send secret env vars
```

A lift refuses, and moves nothing, while a tab is running a turn, when no host runs on the remote, or when the agent is not an SSH remote agent. The host's copy is made first, and a host accepts it only once it is saved on the host's disk; a host that cannot save it refuses, and nothing moves. A host that runs an older Maestro desktop app cannot promise that, so a move to it is refused until you update it. If the local agent cannot then be marked as moved, the host's copy is removed again, so the agent never runs in two places. To undo a lift, see [Move a hosted agent back](#move-a-hosted-agent-back). [Lift an SSH Agent Onto Its Host](./cli#lift-an-ssh-agent-onto-its-host) lists every refusal code.

## Switch hosting off

Hosting is off by default. Turn off **Run hosted agents on their host** in **Settings > SSH Hosts**, or run **Turn Hosted Agents Off** from the command palette. Agents you moved to a host can resume plain SSH execution. An agent you only added from a host's list, or one another computer moved there, becomes an SSH agent here with its conversations, and the host keeps running its copy for the other computers. Rows added by a station stay visible with **Federation off** on the group and require hosting to be turned back on before they can run. From the CLI:

```bash
maestro-cli settings set federationHostedAgents false   # hosting off (the default)
maestro-cli settings set federationHostedAgents true    # hosting on
```

While hosting is off, drive a moved agent from one machine at a time. Both machines can resume the same provider conversation.

## Move a hosted agent back

**Move Back from Host** is for agents you moved to a host. To remove rows added by a linked station, use **Unlink Station**. A computer that only added an agent another computer moved there is warned first: moving it back takes the agent from the others.

Right-click a hosted agent and choose **Move Back from Host**, or run it from the command palette. The agent becomes an SSH agent again, with everything an SSH agent has (terminal mode, browser tabs, the full Main Window):

- The host's tabs come back with their transcripts and provider session IDs. A tab that moved lands on its own tab here, and a tab started on the host arrives as a new tab. The next turn over SSH resumes the same conversation. No tab is dropped.
- The agent's History entries from the host come back too. If they cannot be read or saved here, a message says so. An older host that cannot send them keeps them.
- The host's copy is removed, so the agent has one owner again.
- Automatic moves leave the agent an SSH agent from then on. **Move to Host** hosts it again.

It refuses while a turn runs on the host or messages wait in its queue there, and names the busy tab and how long its turn has run. When the host cannot be reached, when it reports a turn running (a host that needs a restart can keep reporting a turn that ended), or when it cannot hand its tabs over, it offers to move the agent back with only this machine's copy; conversations started on the host then stay there, and its copy there is not removed. From the CLI: `maestro-cli unlift <agent>` (see [Move a Hosted Agent Back](./cli#move-a-hosted-agent-back)).

## Durability

A host is only useful while it keeps running.

- **macOS sleep.** While the host has work in flight (a turn, an Auto Run, a group chat round, a consult, or a Cue run), it holds `caffeinate -i` so the Mac does not sleep mid-turn, and releases it when idle. `host start --no-prevent-sleep` turns this off. `host status --json` reports `preventingSleep`.
- **Reboots and crashes.** Maestro registers the host with the remote's service manager when it sets the host up (Move to Host, Start Host, automatic setup, or `remote-host install`), and once per app run for a host it is already connected to:

  | Remote                                   | Service                                                                                                                                                                                                    |
  | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | Linux with a systemd user session        | `~/.config/systemd/user/maestro-host.service`, enabled and started. It restarts on a crash                                                                                                                 |
  | macOS without Maestro.app                | `~/Library/LaunchAgents/sh.maestro.host.plist`. It starts at login, so a headless Mac needs automatic login                                                                                                |
  | macOS with Maestro.app                   | None: the app is the host while it runs. Keep it open (add it to Login Items)                                                                                                                              |
  | Windows, or Linux without a user session | None. On Linux run `~/.maestro/bin/maestro-host-service` from your own init; on Windows add a Task Scheduler task that runs `bash.exe -lc "~/.maestro/bin/maestro-cli host start --foreground"` (Git Bash) |

  Both service files run `~/.maestro/bin/maestro-host-service`, which sets up the same PATH an SSH agent gets, so the host finds the same provider CLIs. Maestro rewrites that wrapper on every setup; put your own settings, such as an extra PATH entry, in `~/.maestro/host.env`, which the wrapper reads first and Maestro never touches. A host that already runs another way is left running; the service takes over at the next boot. `remote-host install --no-service` skips the service.

- **Linux logout.** systemd stops a user's services when their last session ends unless lingering is on. Maestro turns lingering on itself where the system lets a user do that. Where it needs sudo, Maestro tells you to run `sudo loginctl enable-linger <user>` on the remote once. `host start`, `host status`, and `remote-host status` warn while it is off.
- **A stopped host.** When a remote's `maestro-cli` is installed but its host is not running, Maestro starts it on its own (through the service when there is one). **Start Host** on the peer, or `maestro-cli remote-host start`, does it at once.

<Warning>
Run the host as the same user your SSH agents run as. The host then reads the same provider logins and session files. A host that runs as another user cannot resume the sessions of a lifted agent.
</Warning>

## Troubleshooting

| What you see                                                       | Why, and what to do                                                                                                                                                                                                                               |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A remote's agents do not show in the Left Bar                      | No host runs there, or its **Hosted agents** switch is off. Check with `maestro-cli remote-host status <remote>`; **Move to Host** sets a host up                                                                                                 |
| The peer's dot is red                                              | The host stopped, or the SSH forward failed. Right-click the peer and choose **Start Host** or **Reconnect**. Its agents stay in the list, dimmed, until it is back                                                                               |
| A send fails with "Not connected to peer"                          | The peer is down. Nothing was sent, and your draft is still in the message box. Send again once the dot is green                                                                                                                                  |
| A setting you changed did not reach the host                       | The peer was down, so the change is pending. It goes out when the peer reconnects                                                                                                                                                                 |
| A toast says the settings differ from the host                     | You and the host (or another conductor) changed the same setting. Click the toast, or open **Federation Settings Conflicts**, and choose. `maestro-cli federation conflicts` lists the same choices                                               |
| A toast says the host kept its settings                            | The host refused your change, for example a new working directory while a turn runs. The agent shows the host's value again. Change it again when the host can take it                                                                            |
| A lifted agent's row shows the old local copy                      | Its peer is not connected, so the row cannot open the hosted agent. Reconnect the peer                                                                                                                                                            |
| A hosted agent starts a fresh provider session instead of resuming | The host runs as a different user, or the session directory variable (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`) names a folder that does not exist on the remote. Run the host as the SSH user (see [Durability](#durability))                           |
| Move to Host says the remote can't accept this agent yet           | The remote's Maestro is an older build (`LIFT_HOST_TOO_OLD`). Nothing moved. Update Maestro.app on the remote, relaunch it, and click **Retry Move**. With no desktop app there, run `maestro-cli remote-host install <remote> --restart --force` |

## Known limits

- **Driving an agent means running commands as the host user.** Anyone who can send to a hosted agent can make it do anything that agent's permissions allow, on the host, as the SSH user. There are no per-person permissions: everyone who can reach the host over SSH as that user can drive, and change the settings of, every agent on it. Share a host only with people you would give that SSH login to.
- **SSH is the only transport.** A peer must be an SSH remote you can already reach. There is no bundled tunnel, no pairing with a short code, and no offline invite link.
- **No re-export.** A host does not offer agents that it mirrors from a third Maestro.
- **Host setup is desktop only.** In the web interface and on a phone, hosted and mirrored agents work as they do in the desktop app: send, queue, stop, tabs, History, and Auto Run. Moving an agent to a host, back home, and starting or stopping a host need the desktop app or the CLI.
- **No worktrees for host-owned agents.** You cannot create or scan worktrees for a mirrored agent.
- **`@mention` of a hosted agent is a consult on its host.** The host runs the consult in a hidden tab and records it in its History. The answer comes back into your tab, as for a local agent. From a script, use `maestro-cli ask peer:agent`.
- **Work this desktop starts for a hosted agent runs on the host.** A Cue prompt configured here, a group chat turn, a plugin's turn, and an Auto Run into a new worktree (the worktree agent moves to the host first) all run there, so closing the laptop does not end them. If the host cannot be reached, or its Maestro is too old, the run fails and says so. The answer to a Cue prompt or a group chat turn arrives whole at its end, without live output. A host that runs the Maestro desktop app refuses a Cue prompt with `standard` permission (the default for GitHub and other outside triggers): give the subscription `readonly` or `full`, or use a headless host. A Cue shell command (`action: command`) runs there as well; its output arrives at the end, its time limit is at most 480 minutes, and a Windows host needs `bash`.
- **The inline wizard's turns, and the summaries behind Summarize & Continue, Merge Into and Send to Agent, run on the host too.** The wizard's conversation is kept in the window that opened it. Close the lid in the middle of a wizard turn and the host finishes it; the answer appears when this computer is back. Quit Maestro and the wizard ends, as it does for any agent, but documents it already wrote stay in the agent's Auto Run folder. A wizard answer arrives whole, without live thinking text. These turns use the hosted agent's own provider, so a utility agent chosen in Settings does not apply. Images in a wizard message need a host with this version or newer: an older one refuses the message and asks to be updated. Tab names, AI command suggestions, side questions and Quick Chat's routing take a few seconds and still run over SSH.
- **No automatic pull request.** An Auto Run on a host does not open a pull request at its end. Maestro tells you when a run asked for one.
- **`playbook`, `run-doc`, and a headless `goal-run` do not run a hosted agent.** They run in your terminal, so they stop with the command to use instead: `maestro-cli auto-run ... --launch` or `goal-run --visible`.
- **A shell command needs the host itself.** If the host reaches the agent's folder over SSH from yet another machine, a Cue shell command, and any `!command` on a headless host, is refused with that reason. A headless host runs commands without a terminal, so a program that colors its output only in a terminal prints plain text. If the host stops in the middle of a command, the card says so, and output that was not saved yet is lost.
- **Cue status is not mirrored.** Subscriptions configured on the host run on the host. Check them there with `maestro-cli` over SSH. A hosted agent's Auto Run is shown here (progress, Stop, Skip, Resume).
- **History from an older host refreshes later.** A current host says when it writes History, and an open History panel reads it again at once. A host on an older version does not say it, so its entries (Auto Run and Cue runs included) show up when a chat turn ends, the peer reconnects, or the laptop wakes.
- **Queue actions act on the host's queue.** On a hosted agent's queued cards you can remove, hold, resume, merge, reorder, edit, steer, and Force Send a message. A card cannot move between the messages still kept on this machine and the ones already on the host. Steer works as it does on a local agent, because the host runs the turn on its own machine. A headless host steers a Claude Code turn that runs through maestro-p and a Codex turn on `codex app-server`; for any other turn it refuses with the reason, and the message stays queued. An edit keeps the images the message already has on the host; the card does not show them yet.
- **A restart of a headless host keeps the waiting messages, not the running turn.** The messages still waiting are saved on the host's disk and go on when the host is back. A turn that was running is recorded as interrupted and never runs again by itself. A message that was just being sent when the host died is held in the queue for you to resume, because the provider may have it already. A message with an image the host could not store is kept in memory only, and so is what goes past 16 MB of waiting text. A Maestro desktop app opened on the same data directory does not show these messages; they wait for the headless host. Run the host as a service (see [Durability](#durability)).
- **A headless host retries a provider error by itself.** After an overload or a spent quota the host waits and sends the message again, on the same schedule as [Agent Resilience](./agent-resilience#hosted-agents), and the messages behind it wait too. The card in the tab names the time of the next attempt. It has no countdown and no **Retry now** button here: Force Send the waiting message instead. Stop ends the wait and holds the message. A turn refused because the conversation is too long is not compacted by a headless host, and an Auto Run on a headless host does not wait out a provider error.
- **A few agent settings do not reach every host.** Env vars you parked with the eye button and the tier targets stay on this machine, and Edit Agent marks them **Not synced yet**. A headless host stores Codex automatic reset but does not act on it. A host on an older version takes none of Additional Directories, the retry switches, Codex automatic reset, and the agent's Cyber Access program: your values stay here and sync once it is updated.
- **Cue's `agent.completed` fires on one computer.** For a hosted agent's chat turn it fires on the computer that sent the message, so two computers with the same subscription do not both run it. See [agent.completed](./maestro-cue-events#agentcompleted).
- **Snoozing a tab on the host itself closes it for the others.** When the host is a Maestro desktop and you snooze a tab there, the tab closes on every connected computer. <kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>T</kbd> brings it back there.
- **The model list in a hosted agent's message box** is the one this machine finds. **Edit Agent** shows the host's list.
- **The installer needs a POSIX shell.** A Windows remote must answer SSH with Git Bash or WSL, as an SSH agent there already must. The host's sleep prevention and lingering check cover macOS and Linux only.
