---
title: SSH Remote Execution
description: Run AI agents on remote hosts via SSH for access to powerful machines or specialized tools.
icon: server
---

Run AI agents on remote machines via SSH instead of locally. This enables you to leverage powerful remote servers, access tools not installed on your local machine, or work with projects that must run in specific environments.

## Overview

SSH Remote Execution wraps agent commands in SSH, executing them on a configured remote host while streaming output back to Maestro. Your local Maestro instance remains the control center, but the AI agent runs remotely.

**Use cases:**

- Run agents on a powerful cloud VM with more CPU/RAM
- Access tools or SDKs installed only on specific servers
- Work with codebases that require particular OS or architecture
- Execute agents in secure/isolated environments
- Coordinate multiple agents across different machines in [Group Chat](/group-chat)
- Run Auto Run playbooks on remote projects

## Configuring SSH Remotes

### Adding a Remote Host

1. Open **Settings** (`Cmd+,` / `Ctrl+,`)
2. Navigate to the **SSH Hosts** tab
3. Click **Add SSH Remote**
4. Configure the connection:

![SSH Remote Hosts Settings](./screenshots/ssh-agents-servers.png)

| Field                        | Description                                                               |
| ---------------------------- | ------------------------------------------------------------------------- |
| **Name**                     | Display name for this remote (e.g., "Dev Server", "GPU Box")              |
| **Host**                     | Hostname or IP address (or SSH config Host pattern when using SSH config) |
| **Port**                     | SSH port (default: 22)                                                    |
| **Username**                 | SSH username for authentication (optional when using SSH config)          |
| **Private Key Path**         | Path to your SSH private key (optional when using SSH config)             |
| **Remote Working Directory** | Optional default working directory on the remote host                     |
| **Environment Variables**    | Optional key-value pairs to set on the remote                             |
| **Enabled**                  | Toggle to temporarily disable without deleting                            |

5. Click **Test Connection** to verify connectivity
6. Click **Save** to store the configuration

### Using SSH Config File

Maestro can import connection settings from your `~/.ssh/config` file, making setup faster and more consistent with your existing SSH workflow.

#### Importing from SSH Config

When adding a new remote, Maestro automatically detects hosts defined in your SSH config:

1. Click **Add SSH Remote**
2. If SSH config hosts are detected, you'll see an **Import from SSH Config** dropdown
3. Select a host to auto-fill settings from your config
4. The form shows "Using SSH Config" indicator when importing

#### How It Works

When using SSH config mode:

- **Host** becomes the SSH config Host pattern (e.g., `dev-server` instead of `192.168.1.100`)
- **Username** and **Private Key Path** become optional - SSH inherits them from your config
- **Port** defaults to your config's value (only sent to SSH if overriding a non-default port)
- You can still override any field to customize the connection

Example `~/.ssh/config`:

```
Host dev-server
    HostName 192.168.1.100
    User developer
    IdentityFile ~/.ssh/dev_key
    Port 2222

Host gpu-box
    HostName gpu.example.com
    User admin
    IdentityFile ~/.ssh/gpu_key
    ProxyJump bastion
```

With the above config, you can:

1. Select "dev-server" from the dropdown
2. Leave username/key fields empty (inherited from config)
3. Optionally override specific settings
4. Benefit from advanced features like `ProxyJump` for bastion hosts

#### Field Labels

When using SSH config mode, field labels indicate which values are optional:

- **Username (optional)** - leave empty to use SSH config's `User`
- **Private Key Path (optional)** - leave empty to use SSH config's `IdentityFile`

#### Clearing SSH Config Mode

To switch back to manual configuration:

1. Click the **×** button next to "Using SSH Config" indicator
2. Fill in all required fields manually

### SSH Options (Advanced)

The **SSH Options** section in the remote's dialog holds extra `ssh -o KEY=VALUE`
pairs. Each one is passed straight to the `ssh` command Maestro runs, on top of
its own defaults.

Reach for it when the host is not reachable by a plain `ssh user@host`:

| Option           | Use                                                                     |
| ---------------- | ----------------------------------------------------------------------- |
| `ProxyCommand`   | Route the connection through a tunnel (tailcat, cloudflared, Teleport)  |
| `ProxyJump`      | Reach the host through a bastion                                        |
| `ConnectTimeout` | Give a slow tunnel longer than the default 10 seconds to finish dialing |
| `IdentityAgent`  | Point at a specific `ssh-agent` socket                                  |

A command-line `-o` outranks `~/.ssh/config`, so this section is also the only
place Maestro's own defaults can be changed. If a remote works from your
terminal but fails in Maestro, a default is usually why - `ConnectTimeout=10`
in particular is short for a tunnel that has to bootstrap a relay before it can
connect.

A terminal tab adds three defaults of its own. Set any of them here to change it:

| Option                | Terminal default | Why                                                           |
| --------------------- | ---------------- | ------------------------------------------------------------- |
| `ServerAliveInterval` | `15`             | Keeps an idle terminal's connection open                      |
| `ServerAliveCountMax` | `8`              | Ends a terminal after about two minutes with no answer        |
| `ConnectionAttempts`  | `2`              | Dials once more when a sleeping host misses the first attempt |

The second attempt happens before `ssh` signs in, so it never starts a second
shell. It does not cover a `ProxyCommand` or a host name that does not resolve.

`RequestTTY` is reserved and cannot be set here. Maestro derives it per command
from whether the agent speaks stream-json, and a forced TTY injects terminal
control sequences that corrupt that stream.

#### Switching an entry off

The eye button beside a row switches that option (or environment variable) off
without deleting it. The value stays in the dialog, struck through and dimmed,
and comes back the moment you switch it on again - so testing whether a
`ProxyCommand` is the reason a host stopped answering does not mean pasting the
string into a scratch file first.

A switched-off entry is never passed to `ssh`. It is kept in a separate list
that nothing but this dialog reads, which is also why a broken entry can be
parked and saved: only live entries are validated, so an option you cannot get
working today does not block the rest of the remote.

<Warning>
A `ProxyCommand` is an arbitrary program run on your machine, with your
credentials, every time an agent connects. Treat one the same way you would
treat a line in your own `~/.ssh/config`.
</Warning>

The same options are reachable from the CLI, which is how an agent can set up a
remote for you:

```bash
maestro-cli create-ssh-remote "Tunnelled box" \
  --host tailcat-devbox \
  --ssh-option "ProxyCommand=/opt/homebrew/bin/tailcat tcXXXX 22" \
  --ssh-option HostKeyAlias=tailcat-devbox \
  --ssh-option ConnectTimeout=45

# Adjust one option later without disturbing the rest
maestro-cli update-ssh-remote tunnelled --ssh-option ConnectTimeout=60

# Switch one off, keeping its value, then switch it back on
maestro-cli update-ssh-remote tunnelled --disable-ssh-option ProxyCommand
maestro-cli update-ssh-remote tunnelled --enable-ssh-option ProxyCommand

# See the full option set ssh will actually receive
maestro-cli list ssh-remotes --json
```

#### Example: a tailcat tunnel

The `create-ssh-remote` call above is a working tailcat
setup. Two of its options are there on purpose:

- **`HostKeyAlias`**. With a `ProxyCommand`, `ssh` files the host key in
  `known_hosts` under whatever `--host` says. If that is the machine's LAN name
  or address, the tunnelled entry collides with the direct one and `ssh`
  refuses the connection as a changed host key. A stable alias gives the tunnel
  its own entry.
- **`ConnectTimeout=45`**. tailcat has to bootstrap a relay before it can
  connect, which regularly takes longer than Maestro's default 10 seconds.

On the server, generate a key once, then keep `tailcat serve` running under
launchd or systemd with `KeepAlive` (or `Restart=always`). It proxies into the
real `sshd`, so `authorized_keys` still does the authentication:

```bash
# Once: create the key and print the tcXXXX address
tailcat genkey --key=devbox --embed-derp-map

# Always running (launchd KeepAlive / systemd Restart=always)
tailcat serve --key=devbox 22
```

<Warning>
Since tailcat v0.6 the `tcXXXX` address includes a WireGuard pre-shared key by
default, so treat it as a secret, not a hostname. Maestro stores it in plaintext
in its settings as part of the `ProxyCommand`. Never publish it in a DNS TXT
record (or anywhere else public) for a server that relies on the PSK.
</Warning>

### Connection Testing

Before saving, you can test your SSH configuration:

- **Basic test**: Verifies SSH connectivity and authentication
- **Agent test**: Checks if the AI agent command is available on the remote host

A successful test shows the remote hostname. Failed tests display specific error messages to help diagnose issues.

When the cause is something you can fix with one command, the test says so and
offers the command to copy. The most common case is a Windows host answering
SSH with PowerShell or cmd.exe - see [Windows Remote Hosts](#windows-remote-hosts).

### Setting a Global Default

Click the checkmark icon next to any remote to set it as the **global default**. When set:

- The "Default" badge appears next to the remote name
- The default remote is highlighted in selection dropdowns
- New sessions still require explicit selection - the default serves as a visual indicator of your preferred remote

Click the checkmark again to clear the default.

<Note>
The global default is a convenience marker, not an automatic setting. Each session must explicitly select an SSH remote via the "SSH Remote Execution" dropdown in the New Agent dialog or session configuration.
</Note>

## Per-Session Configuration

Each session can have its own SSH remote setting configured when creating the session or editing its configuration.

### Configuring a Session

1. When creating a new agent session (via New Agent dialog or the wizard), find the **SSH Remote Execution** dropdown
2. Select an option:

![SSH Agent Mapping](./screenshots/ssh-agents-mapping.png)

| Option              | Behavior                                        |
| ------------------- | ----------------------------------------------- |
| **Local Execution** | Runs the agent on your local machine (default)  |
| **[Remote Name]**   | Runs the agent on the specified SSH remote host |

### How It Works

SSH remote execution is configured at the **session level**:

- When you create a new session, you choose whether it runs locally or on a specific remote
- The configuration is saved with the session and persists across restarts
- Each session maintains its own SSH setting independently
- Changing a session's SSH remote requires editing the session configuration

## Browser Tabs Load Through the Remote

An agent on an SSH remote starts its dev servers there, so its [browser tabs](./browser-design-mode) load through that remote too. `http://localhost:3000` in the tab is the remote's port 3000, even when the server listens on the remote's loopback address only. You do not forward any port yourself.

- **All traffic of the agent's tabs takes this route**, not only `localhost`. Public pages see the remote's network address, and names are looked up on the remote.
- **The toolbar names the machine** the tab loads through. A tab of a local agent shows no name, because nothing changes for local agents.
- **When the tunnel is down, the tab says so** and offers **Retry**. It never loads the page from your own computer instead. Maestro also reconnects on its own and reloads the tab.
- **Logins stay separate per agent**, as before. Cached files and service workers are dropped when an agent's tabs move to another machine; cookies and logins are kept.

<Note>
This is on by default, also for remote agents you created before this version. If a page only your own computer can reach (a VPN, a server on your laptop) stops loading in a remote agent's browser tab, switch the tunnel off for that agent.
</Note>

To switch it off, open **Edit Agent** and clear **Load browser tabs through the remote machine**. It applies to that agent only, and open tabs move at once. A new or duplicated agent starts with it on.

```bash
maestro-cli update-agent <agent-id> --browser-tunnel false   # load from this computer
maestro-cli browser-tunnel --agent <agent-id>                # which machine, and is it connected
maestro-cli browser-tunnel --agent <agent-id> --retry        # the tab's Retry button
```

Maestro opens one SSH connection per remote for this (`ssh -D`, with the remote's own SSH options), when the first browser tab needs it. It closes when no agent uses it any more, when no tab has used it for ten minutes, and when Maestro quits. The proxy listens on `127.0.0.1` only. As with any `ssh -D`, other programs on your computer can use that port while it is open. The remote's sshd must allow TCP forwarding (`AllowTcpForwarding`, on by default).

<Warning>

**On a cloud machine, protect the metadata service.** Maestro refuses a page on a link-local or metadata address, such as `http://169.254.169.254`. It cannot refuse a name that the remote resolves to such an address, because sshd does the lookup and the connection. A hostile page in the tab could use that to read the machine's cloud credentials. Turn the metadata service off if you do not use it, block it for your login user in the remote's firewall, or switch the tunnel off for that agent. A station [paired without SSH](./federation#network-access-of-a-paired-computer) does not have this gap.

</Warning>

## Status Visibility

When a session is running via SSH remote, you can easily identify it:

![SSH Agent Status](./screenshots/ssh-agents-status.png)

- **REMOTE pill** - Under the agent's name in the Left Bar and next to it in the Main Panel header. A local agent shows `LOCAL` there and a hosted agent shows `HOSTED`; it is the only mark that differs between the three. Hover it for the remote's name, how an SSH agent differs from a hosted one, and how to move it to its host
- Connection state reflects SSH connectivity
- Errors are detected and displayed with SSH-specific context

### When a Remote Stops Answering

If a remote host goes down, or the tunnel to it breaks, Maestro tracks the outage for that remote. It shows a **Can't reach "&lt;remote&gt;" over SSH** dialog only when the outage affects your work:

- You open an agent that runs on that remote.
- A turn that is running on one of its agents loses the connection.

Remotes that are down while you work elsewhere stay quiet. Background work on them, such as git status, the file tree, or Cue runs, records the outage without interrupting you. The dialog shows ssh's own error and lists the agents on that remote.

Maestro tests the connection twice, a few seconds apart, before it records an outage, so one dropped connection or a short network blip does not count. While the remote is down, Maestro checks it every 30 seconds. When the remote answers, the dialog closes. The recovery is written to the System Log, not raised as a toast. **Check Now** runs the check at once. **Dismiss** hides the dialog until the next outage.

From the CLI, `maestro-cli ssh-remote-status` lists the remotes that are down. `maestro-cli ssh-remote-status --check <remote-id>` does the same as **Check Now**.

### Keep Turns Running When the Connection Drops

By default, an SSH turn ends when its connection ends: the agent's output travels on the ssh channel, so a lost link (a Wi-Fi drop, the laptop going to sleep, a broken tunnel) stops the turn, and Maestro stops the agent on the remote so it does not keep writing to a conversation nobody reads.

Switch **Keep turns running when the connection drops** on for a remote (in its editor under **Settings > SSH Hosts**) and a lost link no longer ends the turn:

- The agent keeps running on the remote.
- The tab stays busy. The usual **Can't reach "&lt;remote&gt;" over SSH** dialog appears if the outage lasts.
- When the remote answers again, Maestro picks the output up from the exact byte where it stopped. Nothing is shown twice and nothing is lost, and the reply lands in the tab as if the link never dropped. ssh's own messages about the drop ("Broken pipe", a login shell's warnings on each reconnect) are kept out of the agent's output, so a turn that recovers shows no error. They are shown only if Maestro gives up.
- **Stop** works while Maestro is reconnecting. If the remote cannot be reached, Maestro keeps trying to stop the agent until it can.
- Messages you send in the meantime wait in the queue, as they do for any busy tab.
- Quitting or restarting Maestro during a turn does not stop it either. The turn keeps running on the remote, and Maestro picks it up again at the next launch, once its window has opened: the tab is busy from the start, and the whole reply lands in it, including the part that arrived before the restart. A turn that ended while Maestro was closed is read to the end and lands the same way. Stop and closing the tab work on such a turn before Maestro has reconnected to it.

The switch is off by default. With it off, Maestro sends the same commands and writes the same files on the remote as before.

**What it does on the remote.** Nothing is installed. The turn runs in a private folder, `/tmp/maestro-turn-<id>`, that only your remote user can read. It holds the turn's output and its exit code. The turn's input (its command, environment, and prompt) is written there only until the agent starts, then removed. A supervisor process (`bash`, which every SSH agent already needs, and standard tools) runs the agent, so the agent no longer depends on the ssh connection. Maestro removes the folder once the turn has ended and the whole reply has arrived. If a folder is left behind (the remote rebooted, or Maestro never came back), the next turn on that remote removes finished folders older than one week (as long as Maestro keeps a turn to pick up again). It removes only folders that your remote user owns and that carry the exact name Maestro gives them.

**When Maestro gives up.** A turn ends only when the agent ends, when you press **Stop**, when the remote shows that the agent is gone, or when the remote has not answered for about 25 minutes. The agent is gone when its process and its supervisor ended without an exit code (the remote ran out of memory or rebooted): the turn then fails with that reason, even while the connection stays up. After 25 minutes without an answer, the turn ends as a lost connection, as it would with the switch off.

Maestro removes a turn's folder only once it has proof that the agent stopped. If it has none (the agent's records are gone, or the agent has not stopped yet), the folder stays and Maestro tries again; the week-old sweep removes what is left after the agent ends. While an earlier turn's agent on a tab is still running and cannot be stopped, a new turn on that tab does not start beside it: the send fails with "An earlier turn of this tab is still running on the remote", and you can send again once Maestro has stopped it. Quitting Maestro right after a **Stop** does not keep that turn for the next launch.

**Not covered yet:**

- Codex turns, and agents that keep talking to the provider on stdin during a turn (Codex app-server, ACP agents such as Grok or an [ACP Agent](./acp-agents), SDK-based agents, and turns with tool permission prompts). These keep the default behavior.
- Terminal tabs, and agents Maestro runs in a terminal on this computer. A Claude turn that runs through Maestro's own wrapper on the remote (Claude's interactive mode) is covered: its prompt rides the turn's input, and steering it travels on its own connection to the remote, which reconnects like any other.
- Windows remotes.
- A crash of Maestro (as opposed to quitting it). The turn is still picked up at the next launch, from where it stood a few seconds before the crash. The tab can show those last few seconds of the reply twice, or miss the last lines that reached the window but were not yet saved. The whole reply stays in the agent's own conversation on the remote.
- Stopping a turn while the remote cannot be reached, and then quitting Maestro before it can. Maestro keeps the remote clean-up only while it runs, so the stopped agent can keep running on the remote. Stop it again once the remote answers, or end it on the remote.

From the CLI, `maestro-cli update-ssh-remote <remote-id> --keep-turns on` (or `off`) changes the switch, and `create-ssh-remote --keep-turns on` sets it on a new remote. `maestro-cli list ssh-remotes --json` reports it as `keepTurnsOnDisconnect`.

## Keep Working With the Laptop Closed (Federation)

An SSH agent is owned by your local Maestro, so its turns stop when your laptop sleeps or loses the connection. [Federation](./federation) moves the agent onto a Maestro host on the remote instead, and the work keeps going there. It is built in and opportunistic: Maestro checks each SSH remote for a host, one at a time, and mirrors the agents of the ones that run one. A remote without a host stays an ordinary SSH remote.

Hosting is off by default. With **Run hosted agents on their host** and **Move SSH agents to their host automatically** turned on under **Settings > SSH Hosts > Hosted agents**, Maestro does this for you: it installs its own `maestro-cli` on a remote that has SSH agents (Linux, macOS, or Windows through Git Bash or WSL), registers the host as a service so it survives reboots where the remote has a service manager (a systemd user session on Linux; on macOS a launch agent, which starts at login; Windows and Linux without systemd have none, and Maestro says how to start the host there), and moves each SSH agent onto it once every sanity check passes. When it cannot, the agent's `REMOTE` pill turns red and its hover card says what to do; **Settings > SSH Hosts > Hosted agents** lists everything that needs you. To do it by hand, right-click an agent and choose **Move to Host**. To keep a remote out of hosting, switch **Hosted agents** off for it under **Settings > SSH Hosts**; to stop the automatic moves everywhere, turn **Move SSH agents to their host automatically** off again.

Once an agent is hosted, its settings live on the host and every Maestro that drives it follows them, while each person's own tab choices (model, effort, read-only, save to History) stay their own. See [Settings of a hosted agent](./federation#settings-of-a-hosted-agent).

## Full Remote Capabilities

Remote agents support all the features you'd expect from local agents:

### Remote File System Access

The File Explorer works seamlessly with remote agents:

- Browse files and directories on the remote host
- Open and edit files directly
- Use `@` file mentions to reference remote files in prompts
- Compress a folder into a `.zip` on the remote host (requires `zip` there)
- **Open in Default App** and **Reveal** hand your computer's app a copy of the remote file. A change you save in that app goes back to the remote file while Maestro runs. If the remote file changed since you opened it, Maestro does not overwrite it: it keeps your version beside the copy and tells you where.

### Remote Auto Run

Run Auto Run playbooks on remote projects:

- Auto Run documents can reference files on the remote host
- Task execution happens on the remote machine
- Progress and results stream back to Maestro in real-time

### Remote Git Worktrees

Create and manage git worktrees on remote repositories:

- Worktree sub-agents run on the same remote host
- Branch isolation works just like local worktrees
- PR creation connects to the remote repository

### Remote Command Terminal

The Command Terminal executes commands on the remote host:

- Full PTY support for interactive commands
- Tab completion works with remote file paths
- Command history is preserved per-session

### Claude TUI Wrapper on Remote Hosts

The TUI Wrapper and Dynamic [token sources](/provider-notes#token-source) rely on the **maestro-p** helper. It ships bundled with the desktop app for local agents, but over SSH the Claude TUI runs on the remote machine, so maestro-p must be on the **remote host's** PATH. If it is missing, Maestro disables those options for that agent and falls back to `claude -p`.

To enable the TUI Wrapper on a remote host, install maestro-p from the [maestro-p install page](https://runmaestro.ai/maestro-p/) on that host, then click **Re-check** in the agent's Claude Token Source panel.

### Group Chat with Remote Agents

Remote agents can participate in Group Chat alongside local agents. This enables powerful cross-machine collaboration:

![Group Chat with SSH Agents](./screenshots/group-chat-over-ssh.png)

- Mix local and remote agents in the same conversation
- The moderator can be local or remote
- Each agent works in their own environment (local or remote)
- Synthesize information across different machines and codebases

This is especially useful for:

- Comparing implementations across different environments
- Coordinating changes that span multiple servers
- Getting perspectives from agents with access to different resources

## Windows Remote Hosts

Maestro drives a remote agent by piping a POSIX shell script into `/bin/bash`
on the remote: a PATH bootstrap, `export VAR=...`, then `cd <dir> && exec
<agent>`. That means **the remote's default SSH shell must be a POSIX shell**.
It does not have to be a Linux or macOS host; a Windows machine works fine once
it answers SSH with bash instead of PowerShell or cmd.exe.

Out of the box it does not. Windows OpenSSH ships with `cmd.exe` as its
`DefaultShell`, and most setup guides switch it to Windows PowerShell. Neither
can run the script Maestro sends, so every turn fails:

| Remote default shell   | What you see                                                                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Windows PowerShell 5.1 | `The token '&&' is not a valid statement separator in this version.` PowerShell 5.1 has no `&&` operator; it arrived in PowerShell 7 |
| cmd.exe                | `'/bin/bash' is not recognized as an internal or external command`                                                                   |

Maestro recognizes both. **Test Connection** reports `Remote SSH shell is
Windows PowerShell` (or `cmd.exe`) with the fix command attached, rather than a
raw parser dump, and a turn that hits this fails with the same guidance instead
of a generic crash.

<Note>
Being able to `ssh` into the host by hand does not mean Maestro can use it. An
interactive login and a piped non-interactive command are two different paths;
`DefaultShell` governs both, but only the second one needs POSIX.
</Note>

### Pointing OpenSSH at a POSIX shell

Install [Git for Windows](https://gitforwindows.org/) (which brings Git Bash),
then run this in an **elevated PowerShell on the remote**:

```powershell
New-ItemProperty -Path "HKLM:\SOFTWARE\OpenSSH" -Name DefaultShell -Value "C:\Program Files\Git\bin\bash.exe" -PropertyType String -Force
```

To use a WSL distribution instead, point at `bash.exe` in System32:

```powershell
New-ItemProperty -Path "HKLM:\SOFTWARE\OpenSSH" -Name DefaultShell -Value "C:\Windows\System32\bash.exe" -PropertyType String -Force
```

`bash.exe` opens the **default** WSL distribution. `DefaultShell` cannot carry
arguments, so a value like `wsl.exe -d Ubuntu` does not work. To use a
specific distribution, make it the default instead:

```powershell
wsl --set-default Ubuntu
```

WSL distributions are registered per Windows account. Install the distribution
and run `wsl --set-default` while signed in as the user Maestro connects as,
not as a different admin account. The agent runs as that distribution's
default Linux user. To change that user, set `default=<name>` under `[user]`
in the distribution's `/etc/wsl.conf`, then run `wsl --terminate Ubuntu`.

<Warning>
Do not launch WSL through `ForceCommand` in `sshd_config` (for example, a
`Match User` block that runs a `.bat` file calling `wsl.exe -d Ubuntu`). This
gives you a per-user shell, but it replaces every command Maestro sends.
Starting an agent still works because that script arrives on stdin. The file
tree, git status, and **Test Connection** send their commands as arguments, so
they get an empty shell and come back with nothing. `DefaultShell` is a
machine-wide registry value and cannot be set in `sshd_config` or inside a
`Match` block, so use `wsl --set-default` to choose the distribution.
</Warning>

Restart the SSH service so new connections pick up the change:

```powershell
Restart-Service sshd
```

Verify from your Mac or Linux box before returning to Maestro:

```bash
ssh windows-host 'echo "SSH_OK" && uname -s'
```

Git Bash answers `SSH_OK` then `MINGW64_NT-10.0`; WSL answers `SSH_OK` then
`Linux`. Either is good. A PowerShell parser error means the registry change
did not take effect - check that you ran it elevated and restarted `sshd`.

### Git Bash or WSL?

|                                                           | Git Bash                                 | WSL                                                                                      |
| --------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------- |
| Filesystem the agent sees                                 | The real Windows drives (`/c/Users/...`) | The distro's Linux filesystem, with Windows drives under `/mnt/c` (slow for large repos) |
| Windows tooling (MSBuild, Visual Studio, `.exe` binaries) | Available                                | Needs interop, often awkward                                                             |
| Node and agent CLIs                                       | Install the Windows builds               | Install the Linux builds inside the distro                                               |
| Working directory you configure in Maestro                | `/c/Users/you/project`                   | `/home/you/project`                                                                      |

Pick Git Bash when the project is a Windows project. Pick WSL when the project
is a Linux project that happens to live on a Windows machine. Do not mix: the
agent's working directory must be reachable from whichever shell `DefaultShell`
names.

### After the shell is fixed

The rest of the setup is the same as any other remote:

- Install the agent CLI so it is on the PATH of the shell you chose. Maestro
  probes the usual Node version-manager locations (nvm, fnm, volta, mise, asdf,
  n) but cannot find a binary that is only on the PowerShell PATH.
- Use forward-slash paths for the working directory (`/c/Users/you/project`,
  not `C:\Users\you\project`).
- Run **Test Connection** with the agent command filled in - it reports whether
  the agent binary was found, not just whether SSH works.

## Collaborating over SSH

When multiple people (or the same person from multiple machines) work on a shared project via SSH, Maestro can synchronize history entries across all participants. This gives everyone visibility into what work has been done - regardless of which machine initiated it.

### How Shared History Works

Each Maestro instance writes a per-hostname history file to the project's `.maestro/history/` directory on the remote host:

```
project/
  .maestro/
    history/
      history-pedbook.jsonl       # entries from pedbook
      history-pedopswat.jsonl     # entries from pedopswat
      history-stephan.jsonl       # entries from stephan
```

- Each machine writes **only its own file** - no conflicts between writers
- When loading history, Maestro merges entries from all other hosts' files
- Entries are deduplicated by ID and sorted by timestamp
- Remote entries appear with a **☁ Remote** pill and the originating **hostname** in the History panel

### Enabling Shared History

Shared history is enabled per agent with the **Share history in the project folder** toggle, which appears under SSH Remote Execution for every agent, local or remote:

1. Create or edit an agent
2. Pick Local Execution or an SSH remote from the dropdown
3. Turn on **Share history in the project folder** below the status indicator (off by default)
4. When enabled, every history entry is written to both your local Maestro store and `.maestro/history/` in the project folder where the agent runs: on the remote for an SSH agent, on this machine for a local agent

### Use Case: Same User, Multiple Machines

You have Maestro on your laptop (`pedbook`) and desktop (`pedopswat`). Both machines have an agent pointed at the same project on `pedopswat`:

- **pedopswat** runs the agent locally - history writes to its local store and `.maestro/history/history-pedopswat.jsonl`
- **pedbook** runs the agent via SSH to pedopswat - history writes to its local store and `.maestro/history/history-pedbook.jsonl` on pedopswat
- Both machines see each other's entries when loading the History panel

### Use Case: Team Collaboration on a Shared Server

Multiple team members (`pedbook`, `stephan`, `mattj`) each have Maestro installed locally and SSH into a shared VPS where the project lives. No Maestro is installed on the VPS - just the agent CLI:

- Each person's Maestro writes to their own `history-<hostname>.jsonl` on the VPS
- Each person sees entries from all other team members
- Entries display the originating hostname so you can tell who did what

### Entry Limits

Shared history files respect the **Maximum Log Buffer** setting (Settings → Display). Each hostname's file retains up to this many entries (default: 10,000). When reading another host's file, Maestro reads only the most recent entries up to your own buffer limit.

### Notes

- Shared history files use JSONL format (one JSON object per line) for safe concurrent appending
- Malformed lines are skipped gracefully - a partial write won't corrupt the file
- If the SSH connection is unavailable when reading, local history is shown without remote entries (no error displayed)
- The `.maestro/history/` directory is created automatically on first write
- Consider adding `.maestro/history/` to your `.gitignore` - history is operational data, not source code

## Troubleshooting

### Authentication Errors

| Error                           | Solution                                                                          |
| ------------------------------- | --------------------------------------------------------------------------------- |
| "Permission denied (publickey)" | Ensure your SSH key is added to the remote's `~/.ssh/authorized_keys`             |
| "Host key verification failed"  | Add the host to known_hosts: `ssh-keyscan hostname >> ~/.ssh/known_hosts`         |
| "Enter passphrase for key"      | Use a key without a passphrase, or add it to ssh-agent: `ssh-add ~/.ssh/your_key` |

### Connection Errors

| Error                        | Solution                                        |
| ---------------------------- | ----------------------------------------------- |
| "Connection refused"         | Verify SSH server is running on the remote host |
| "Connection timed out"       | Check network connectivity and firewall rules   |
| "Could not resolve hostname" | Verify the hostname/IP is correct               |
| "No route to host"           | Check network path to the remote host           |

### Remote Shell Errors

| Error                                                      | Solution                                                                                                                                      |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| "Remote SSH shell is Windows PowerShell" / "...is cmd.exe" | The host answers SSH with a Windows shell, which cannot run the POSIX script Maestro sends. See [Windows Remote Hosts](#windows-remote-hosts) |
| "The token '&&' is not a valid statement separator"        | Same cause, seen raw: PowerShell 5.1 has no `&&`. Repoint `DefaultShell` at Git Bash or WSL bash                                              |
| "'/bin/bash' is not recognized"                            | Same cause, from cmd.exe or PowerShell during a turn rather than a test                                                                       |
| "Shell profile syntax error on remote host"                | A `.bashrc` or `.zshrc` on the remote has a syntax error. Fix it there; Maestro sources login profiles to find the agent binary               |

### Agent Errors

| Error                                         | Solution                                                                                                                                                                                             |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Command not found"                           | Install the AI agent on the remote host                                                                                                                                                              |
| "Agent binary not found"                      | Ensure the agent is in the remote's PATH                                                                                                                                                             |
| "the configured remote could not be resolved" | The agent has SSH switched on but points at a remote that no longer exists or is disabled. Re-pick the remote in Edit Agent. Maestro stops rather than quietly running the turn on your own machine. |

### Tips

- **Import from SSH config** - Use the dropdown when adding remotes to import from `~/.ssh/config`; saves time and keeps configuration consistent
- **Bastion hosts** - Use `ProxyJump` in your SSH config for multi-hop connections; Maestro inherits this automatically
- **Key management** - Use `ssh-agent` to avoid passphrase prompts
- **Connection multiplexing** - Maestro respects `ControlMaster`, `ControlPath`, and `ControlPersist` from your `~/.ssh/config`. This is highly recommended if you use hardware security keys (e.g., YubiKey) to avoid repeated touches per connection. Example config:
  ```
  Host dev-server
      ControlMaster auto
      ControlPath ~/.ssh/sockets/%r@%h-%p
      ControlPersist 600
  ```
  Make sure the socket directory exists (`mkdir -p ~/.ssh/sockets`). Use `%h`, `%p`, and `%r` tokens in `ControlPath` to keep sockets unique per host/port/user.
- **Keep-alive** - Terminal tabs keep their connection open by themselves. To change the interval, set `ServerAliveInterval` in the remote's **SSH Options**; a value in `~/.ssh/config` does not apply to a terminal tab
- **Which computer a terminal is on** - Each terminal tab shows the name of the computer its shell runs on. Check it before you sign in to a provider: a login applies only to that computer
- **Test manually first** - Verify `ssh host 'claude --version'` works before configuring in Maestro

## Security Considerations

- SSH keys should have appropriate permissions (`chmod 600`)
- Use dedicated keys for Maestro if desired
- Remote working directories should have appropriate access controls
- Environment variables may contain sensitive data; they're passed via SSH command line

## Limitations

- Network latency affects perceived responsiveness
- The remote host must have the agent CLI installed and configured
- Some shell initialization files (`.bashrc`, `.zshrc`) may not be fully sourced - agent commands use `$SHELL -lc` to ensure PATH availability from login profiles
- The remote's default SSH shell must be POSIX. A Windows host works, but only after its OpenSSH `DefaultShell` points at Git Bash or WSL bash - see [Windows Remote Hosts](#windows-remote-hosts)
- An SSH agent's shell runs on the remote host, so it cannot use `maestro-cli` to reach the Maestro on your computer (to start an Auto Run there, or open a file on your screen). Maestro tells the agent this in its system prompt. The agent then does the work it can in the files and tells you which Maestro action to take. A `maestro-cli` that the agent finds on the remote belongs to a Maestro on that host, and work it starts there shows in that Maestro, not in yours. To let the agent drive the Maestro that owns it, use [Move to Host](./federation#move-an-ssh-agent-to-its-host)
