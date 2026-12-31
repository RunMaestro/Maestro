---
title: Troubleshooting & Support
description: System logs, process monitor, debug packages, and how to get help with Maestro.
icon: life-ring
---

## Frequently Asked Questions

**Do my MCP tools, skills, and permissions work in Maestro?**

Yes. Maestro is a pass-through - it calls your provider (Claude Code, Codex, OpenCode) in batch mode rather than interactive mode. Whatever works when you run the provider directly will work in Maestro. Your MCP servers, custom skills, authentication, and tool permissions all carry over automatically.

**What's the difference between running the provider directly vs. through Maestro?**

The only difference is execution mode. When you run Claude Code directly, it's interactive - you send a message, watch it work, and respond in real-time. Maestro runs in batch mode: it sends a prompt, the provider processes it fully, and returns the response. This enables unattended automation via Auto Run and parallel agent management. Everything else - your tools, permissions, context - remains identical.

**Claude said it was asking me a question, but no prompt appeared and the agent is stuck.**

Claude Code's `AskUserQuestion` ask-back tool is only wired into Maestro when the tab is in Standard permission mode. In Standard mode, Maestro attaches a permission relay that renders the question as an in-app question picker (the same relay that surfaces tool approvals). In Full Access mode the relay is not attached (permission checks are bypassed with `--dangerously-skip-permissions`), so the question never reaches Maestro and the tool call waits forever, leaving the agent busy (yellow). To unstick it, stop the agent; a follow-up message only queues behind the stalled turn (which never completes), so it won't dispatch and can't recover the turn. If you want ask-back questions to work, switch the tab to Standard mode using the permission pill in the input toolbar. The same limitation applies in Read-Only mode. SSH remote agents can't use Standard mode at all: a Standard-mode Claude Code spawn over SSH fails loudly instead of downgrading, so they always run in Full Access or Read-Only and never surface ask-backs.

---

## System Logs

Maestro maintains detailed system logs that help diagnose issues. Access them via:

- **Keyboard:** `Opt+Cmd+L` (Mac) / `Alt+Ctrl+L` (Windows/Linux)
- **Quick Actions:** `Cmd+K` / `Ctrl+K` → "View System Logs"
- **Menu:** Click the hamburger menu (☰) in the Left Panel → "System Logs"

The **System Log Viewer** shows:

- One **source** pill per log: **Maestro** (the app's own log) and **Model server** (the output of the Maestro model server, read from `model-server.log`; hover the pill for the path). Every source is on when the viewer opens, and their entries are interleaved newest first in one list. Click a pill to turn its source off or back on; at least one stays on. `maestro-cli open logs --tab model-server` turns a given source on.
- Timestamped log entries with severity levels (debug, info, warn, error, toast, autorun). A model server line shows `model-server` as its context and keeps the level the server gave it; a line without one is read by what it says (an error or a warning).
- Filterable by log level via clickable level pills and searchable text (`Cmd+F` / `Ctrl+F`), across every shown source.
- From a terminal, `maestro-cli logs` prints the same entries (`--source`, `--level`, `--context`, `--since`, `--search` and `--limit` filter them), `maestro-cli logs --output <file>` writes what **Export** writes, and `maestro-cli logs clear` does what **Clear** does.
- Real-time updates as new logs are generated
- Detail view with full message content and source module

Each entry also names a **context**: the part of Maestro that wrote it, such as `ProcessManager` or `Refusal`. Search the context's name in the viewer, or pass it to `maestro-cli logs --context <name>` to list that part's entries alone. The match is the whole name, in any case. Some features name the context to search in their own pages, for example [model refusals](./local-models#side-step-refusals).

**Log levels** can be configured in **Settings** → **General** → **System Log Level**. Higher levels show fewer logs - Debug shows all logs, Error shows only errors.

## Process Monitor

Monitor all running processes spawned by Maestro:

- **Keyboard:** `Opt+Cmd+P` (Mac) / `Alt+Ctrl+P` (Windows/Linux)
- **Quick Actions:** `Cmd+K` / `Ctrl+K` → "View System Processes"
- **Menu:** Click the hamburger menu (☰) in the Left Panel → "Process Monitor"

The **Process Monitor** lists every running process in one table, one row each. The tiles across the top total all of them: how many are running, how many agents they belong to, CPU, memory, and the longest uptime.

- **Sort** - The busiest process comes first. Click a column header to sort by it, and again to reverse the order.
- **Filter** - Type an agent, tab, provider, or PID, or `ssh` for processes on a remote. `Esc` clears the filter first, then closes the window.
- **Group by** - Group rows by Left Bar group, agent, or provider. Each heading shows its own CPU and memory, and folds when you click it. Maestro remembers your choice.

CPU and memory include everything a process started, so a terminal running a build shows the cost of the build. 100% CPU is one full core.

The bar behind each figure shows its size. A full CPU bar is one core or more, and turns red. A full memory bar is the largest process in the list, and a bar turns to the warning color at 1 GB.

CPU shows `-` until the second reading, a few seconds after you open the window. The pill beside an agent's name says where it runs, as in the Left Bar. SSH processes (**REMOTE**) always show `-` for both, because the work happens on the remote host.

**Process types shown:**

| Type        | Description                                                   |
| ----------- | ------------------------------------------------------------- |
| AI          | An agent working in one of its tabs                           |
| Terminal    | A terminal tab, named after the command it is running         |
| Auto Run    | An agent processing an Auto Run document                      |
| Synopsis    | An agent writing a history synopsis                           |
| Moderator   | The moderator of a group chat                                 |
| Participant | An agent answering in a group chat                            |
| Wizard      | A wizard conversation                                         |
| Generating  | The wizard writing playbook documents                         |
| Cue         | A run started by Maestro Cue                                  |
| Consult     | An agent answering another agent's `@mention`                 |
| Other       | A process whose agent is gone or that Maestro runs for itself |

**Features:**

- Double-click a row, or select it and press `Enter`, to see its command, arguments, and session ID
- `Up` / `Down` to move, `Left` / `Right` to fold and unfold a heading
- Hover over a row to jump to its tab or kill the process
- The list updates itself every two seconds. `P`, or the pause button at the top, freezes it so you can read or select a row; press it again to resume. Killing a process updates the list even while it is paused

This is useful when an agent becomes unresponsive or you need to diagnose process-related issues.

## Agent Errors

Two of the errors below rarely reach you at all. **Rate Limit Exceeded** and a spent plan quota are handled by [Agent Resilience](/agent-resilience), which resends your prompt on its own and shows a live countdown card in the transcript instead of a modal. The table applies when resilience is turned off for that agent, or when the failure is one it deliberately does not retry. **Context Limit Reached** is rare on Claude Code for the same reason: Maestro [compacts the conversation and sends your message again](/context-management#automatic-compaction), and you see the error only if that compaction fails.

A **Connection Error** that says _The connection to the provider was lost while the computer slept_ is Maestro ending a turn that stayed silent for 3 minutes after the computer woke up. With Agent Resilience on, Maestro sends the turn again and tells the agent to continue. You see this error only when resilience is off for that agent. See [After the computer sleeps](/agent-resilience#after-the-computer-sleeps).

When an AI agent encounters an error, Maestro displays a modal with clear recovery options. Common error types include:

| Error Type                     | Description                             | Recovery Options                               |
| ------------------------------ | --------------------------------------- | ---------------------------------------------- |
| **Authentication Required**    | API key expired or invalid              | Re-authenticate, check API key settings        |
| **Context Limit Reached**      | Conversation exceeded token limit       | Start new session, compact context             |
| **Rate Limit Exceeded**        | Too many API requests                   | Wait and retry, reduce request frequency       |
| **Connection Error**           | Network connectivity issue              | Check internet, retry connection               |
| **Agent Error**                | Agent process crashed unexpectedly      | Restart agent, start new session               |
| **Provider CLI Not Installed** | The provider's CLI could not be started | Install it from the dialog, then retry         |
| **Permission Denied**          | File or operation access denied         | Check permissions, run with appropriate access |

Each error modal shows:

- Error type and description
- Agent and session context, with **Jump to failing tab** to open the tab where the error occurred
- Timestamp of when the error occurred
- A copy button beside the message. It copies the full error report: title, agent and tab, time, message, error classification, the complete JSON details and the raw process output. Paste it into a bug report or a support request.
- **Last screen**, when Maestro captured the provider's terminal screen at the failure
- Collapsible JSON details for debugging
- Recovery action buttons specific to the error type

### Expired Provider Credentials

An expired token is handled differently from the errors above, because it takes down every agent AND every Cue pipeline on that provider at once. Instead of the generic error modal, Maestro opens a re-authentication dialog with a terminal embedded in it and runs the provider's own login command for you (`claude /login`, `codex login`, `opencode auth login`, and so on). Finish the login in that terminal and click Done. The agent keeps its view and its transcript.

Two details worth knowing:

- **Agents on an SSH remote log in on that remote.** The embedded terminal is spawned exactly like a terminal tab, so the login runs on the host the agent actually runs on. Codex switches to `codex login --device-auth` there: its default browser login waits for a callback on the remote's localhost, which your browser cannot reach.
- **Cue pipelines raise the same dialog.** Cue spawns its agents outside the normal streaming path, so a pipeline that fails on expired credentials used to fail silently in the background. Maestro now classifies the failed run and prompts once per provider. It stays quiet after that until a run for that provider succeeds again, so a busy board cannot bury you in dialogs.
- **You can sign in before anything breaks.** Command K -> **Re-authenticate Provider:** followed by the provider name (for example **Re-authenticate Provider: Claude Code**) opens the same dialog for the provider the active tab runs on, with nothing failed. Typing "login", "sign in" or "refresh session" finds it too. When the active tab runs on a different provider than its agent, a second entry, **Re-authenticate the Agent's Default Provider:**, signs in to the agent's own. Useful when you are switching accounts, or when you know a token is about to lapse and would rather not have it expire mid-run. The entry is hidden for an agent with no login of its own, such as the Terminal agent. From a shell, `maestro-cli nav run reauthenticateProvider` opens the dialog, but you finish the login there yourself. To do it all in a terminal, run the provider's own login command (for example `claude` then `/login`, or `codex login`).

### Provider CLI Not Installed

For an agent running on this machine, if its provider CLI is missing from your `PATH` (never installed, uninstalled, or installed under a Node.js version that is not active), every message to that agent fails before the provider sees it. Maestro reports this as **Provider CLI Not Installed** instead of a bare "exited with code N", and the error dialog offers an **Install** button with the provider's name on it. That opens a terminal inside Maestro running the install command for your platform (for example `npm install -g @openai/codex` for Codex). Once it exits with code 0, click **Retry** to refresh detection and resend the message that failed.

The same command is available to scripts and agents: `maestro-cli install-command codex` prints it for the current platform (`--platform win32` for another one, `--json` for the docs link too).

Agents running on an SSH remote are excluded from this classification. The binary lives on the remote host, the SSH error bank reports that case, and Maestro does not print a local install command for it.

Providers with no verified one-line install (for example Antigravity or Grok CLI) still report the missing CLI; their message points at the provider's install guide instead of inventing a command.

If the message says the runtime (Node.js) is missing, the CLI is on disk but the Node.js version it was installed under is not on your `PATH`. Restore Node.js to your `PATH` first (for example with `nvm use`), then send the message again. Reinstall the CLI under that Node.js only if it still does not start.

## Debug Package

If you encounter deep-seated issues that are difficult to diagnose, Maestro can generate a **Debug Package** - a compressed bundle of diagnostic information that you can safely share when reporting bugs.

**To create a Debug Package:**

1. Press `Cmd+K` (Mac) or `Ctrl+K` (Windows/Linux) to open Quick Actions
2. Search for "Create Debug Package"
3. Choose a save location for the `.zip` file
4. Attach the file to your [GitHub issue](https://github.com/RunMaestro/Maestro/issues)

From the command line, `maestro-cli support-package -o <dir>` writes the same zip into `<dir>` with no save dialog. Flags like `--no-logs` leave a section out. See the [CLI reference](./cli-reference#maestro-cli-support-package).

### What's Included

The debug package collects metadata and configuration - never your conversations or sensitive data:

**Always included:**

| File                       | Contents                                                  |
| -------------------------- | --------------------------------------------------------- |
| `system-info.json`         | OS, CPU, memory, Electron/Node versions, app uptime       |
| `settings.json`            | App preferences with sensitive values redacted            |
| `agents.json`              | Agent configurations, availability, and capability flags  |
| `external-tools.json`      | Shell, git, GitHub CLI, and cloudflared availability      |
| `windows-diagnostics.json` | Windows-specific diagnostics (minimal on other platforms) |
| `groups.json`              | Group structure (no group names)                          |
| `processes.json`           | Active process information                                |
| `web-server.json`          | Web server and Cloudflare tunnel status                   |
| `storage-info.json`        | Storage locations and sizes                               |

**Optional (toggleable in UI):**

| File               | Contents                                                           |
| ------------------ | ------------------------------------------------------------------ |
| `sessions.json`    | Session metadata (states, tab counts - no names, no conversations) |
| `logs.json`        | Recent system log entries                                          |
| `errors.json`      | Current error states and recent error events                       |
| `group-chats.json` | Group chat metadata (participant lists, routing - no messages)     |
| `batch-state.json` | Auto Run state and document queue                                  |

### Privacy Protections

Support packages usually end up attached to a public GitHub issue, so the debug package is designed to be **safe to share publicly** - nothing in one identifies you or your work:

- **API keys and tokens** - Replaced with `[REDACTED]`
- **Passwords and secrets** - Never included
- **Conversation content** - Excluded entirely (no AI responses, no user messages)
- **File contents** - Not included from your projects
- **Custom prompts** - Not included (may contain sensitive context)
- **Your username and computer name** - Replaced with `[user]` and `[host]` wherever they appear
- **File paths** - Replaced with an opaque descriptor, so no folder, project, or repository names survive
- **Agent, session, and group names** - Not included
- **SSH remote identities** - Hosts and usernames replaced with `[REDACTED]`
- **URLs** - Reduced to scheme and domain, so tunnel URLs cannot be reused
- **Environment variables** - Names are kept so support can see what is set, but every value is replaced with `[redacted, N chars]`, whatever the name
- **Custom agent arguments** - Only `[SET]` or `[NOT SET]` shown, not actual values

**Example path redaction:**

- Before: `/Users/johndoe/Projects/MyApp/config.json`
- After: `[path#3f9a1c04 root=home depth=3 ext=.json]`

The descriptor keeps only what is useful for debugging: where the path starts (`root`), how deep it is (`depth`), the file extension, and flags for spaces or non-ASCII characters (a common cause of process spawn failures). The `path#` fingerprint is stable within a single package, so identical paths still line up, and it is salted per package so it cannot be reversed or matched against another package.

## WSL2 Issues (Windows)

If you're running Maestro through WSL2, most issues stem from using Windows-mounted paths. See the [WSL2 installation guide](./installation#wsl2-users-windows-subsystem-for-linux) for the recommended setup.

### Common WSL2 Problems

**"EPERM: operation not permitted" on socket binding**

The Vite dev server or Electron cannot bind to ports when running from `/mnt/...` paths.

**Solution:** Move your project to the native Linux filesystem:

```bash
mv /mnt/c/projects/maestro ~/maestro
cd ~/maestro
npm install
npm run dev
```

**"FATAL:sandbox_host_linux.cc" Electron crash**

The Electron sandbox cannot operate correctly on Windows-mounted filesystems.

**Solution:** Run from the Linux filesystem (`/home/...`), not from `/mnt/...`.

**npm install timeouts or ENOTEMPTY errors**

Cross-filesystem operations between WSL and Windows are unreliable for npm's file operations.

**Solution:** Clone and install from the Linux filesystem:

```bash
cd ~
git clone https://github.com/RunMaestro/Maestro.git
cd maestro
npm install
```

**electron-rebuild failures**

The Windows temp directory may be inaccessible from WSL.

**Solution:** Override the temp directory:

```bash
TMPDIR=/tmp npm run rebuild
```

**Git index corruption or lock file errors**

NTFS and Linux inode handling are incompatible, causing git metadata issues.

**Solution:** If you see "missing index" or spurious `.git/index.lock` errors:

```bash
rm -f .git/index.lock
git checkout -f
```

For new projects, always clone to the Linux filesystem from the start.

**Fonts not found**

The Interface Font picker in the Settings dialog asks Linux fontconfig what fonts exist in the WSL environment. It is not querying native Windows fonts directly; it's using `fc-list` to resolve them, which by default only sees Linux-side fonts. To see Windows fonts, you need to teach fontconfig about `/mnt/c/Windows/Fonts`, then rebuild the font cache. Some fonts may also be stored in the user's `AppData\Local` folder.

To fix, update `fontconfig`'s configuration in WSL, replacing `$USER` accordingly:

```bash
mkdir -p ~/.config/fontconfig/conf.d
cat > ~/.config/fontconfig/conf.d/50-windows-fonts.conf <<'EOF'
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>/mnt/c/Windows/Fonts</dir>
  <dir>/mnt/c/Users/$USER/AppData/Local/Microsoft/Windows/Fonts</dir>
</fontconfig>
EOF
```

Then rebuild the cache: `fc-cache -f -v`

## macOS Privacy Permissions

macOS gates calendars, reminders, contacts, photos, the local network, and the Desktop / Documents / Downloads folders behind TCC (Transparency, Consent, and Control). TCC attributes a request to the **responsible process**, which for anything an agent shells out to is Maestro itself:

```
Maestro.app -> claude -> zsh -> ical
```

So when an agent runs a CLI that touches one of those services, the consent dialog names **Maestro**, and the switch you flip afterwards lives under Maestro's row in System Settings > Privacy & Security. That attribution is expected, not a bug: the tool is borrowing Maestro's identity because Maestro is what launched it.

### A tool reports "access denied" and no dialog ever appears

On older builds, Maestro declared no usage-description string for these services, so macOS denied every such request instantly and silently. It will not prompt on behalf of a purpose string an app never declared, and with nothing to prompt for, no Maestro row appears in the Privacy pane to enable. Update Maestro.

On a current build, a missing prompt usually means macOS has cached an earlier decision. Reset the relevant service and run the command again:

```bash
tccutil reset Calendar com.maestro.app
tccutil reset Reminders com.maestro.app
tccutil reset AddressBook com.maestro.app
tccutil reset Photos com.maestro.app
tccutil reset MediaLibrary com.maestro.app
tccutil reset AppleEvents com.maestro.app
tccutil reset SpeechRecognition com.maestro.app
tccutil reset SystemPolicyDesktopFolder com.maestro.app
tccutil reset SystemPolicyDocumentsFolder com.maestro.app
tccutil reset SystemPolicyDownloadsFolder com.maestro.app
tccutil reset SystemPolicyRemovableVolumes com.maestro.app
tccutil reset SystemPolicyNetworkVolumes com.maestro.app
```

Run `tccutil reset All com.maestro.app` to clear every service at once. Local network access has no `tccutil` service name; toggle Maestro off and on under System Settings > Privacy & Security > Local Network instead.

Omitting the bundle id resets that service for every app on the machine.

## Getting Help

- **GitHub Issues**: [Report bugs or request features](https://github.com/RunMaestro/Maestro/issues)
- **Discord**: [Join the community](https://runmaestro.ai/discord)
- **Documentation**: [Docs site](https://docs.runmaestro.ai), [CONTRIBUTING.md](https://github.com/RunMaestro/Maestro/blob/main/CONTRIBUTING.md), and [ARCHITECTURE.md](https://github.com/RunMaestro/Maestro/blob/main/ARCHITECTURE.md)
