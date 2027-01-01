---
title: Multiple Accounts
description: Run several accounts of the same provider side by side in Maestro, and spread work across their quotas.
icon: users
---

One agent runs as one account. Point two agents at two different logins for the
same provider and they draw on two separate quotas, so the one that runs dry
does not stop the other.

The account is selected by an environment variable on the agent, which is why
this is a per-agent setting rather than a global one. Every provider spells that
variable differently, and a few have no way to express it at all.

## What Works Today

| Provider         | Account selector             | Maestro attributes it | Sessions cross accounts |
| ---------------- | ---------------------------- | --------------------- | ----------------------- |
| **Claude Code**  | `CLAUDE_CONFIG_DIR`          | Yes                   | Yes, with symlinks      |
| **Codex**        | `CODEX_HOME`                 | Yes                   | No                      |
| **OpenCode**     | `XDG_DATA_HOME`              | No                    | No                      |
| **Copilot CLI**  | None - one login per machine | Split by home         | No                      |
| **Local models** | n/a - no account to switch   | n/a                   | n/a                     |

"Maestro attributes it" means the [Usage Dashboard](/usage-dashboard) account
filter, the per-card account badge, and the Context Window tooltip name the
account. For providers outside that column, Maestro sees one profile no matter
how many logins you juggle.

Copilot CLI is the odd one out. It has no account selector - the login is
machine-wide - but `COPILOT_HOME` does move the transcripts, so Maestro reads
every home it finds and files each as its own profile. Those profiles are
separate transcript trees, not separate logins: they all bill the same GitHub
account, and the split is a workspace split rather than a quota split.

<Note>
This page covers **one provider, different accounts** and preview conversion
between providers. See [Switching Providers](#switching-providers) to change
the agent default and optionally convert memory and session history.
</Note>

## Setting the Variable in Maestro

The steps are the same whichever variable your provider uses. Only the variable
name and its value change.

### When Creating a New Agent

1. Click **+** in the sidebar to create a new agent
2. Select the provider
3. Expand the **Environment Variables** section
4. Click **+ Add Variable**
5. Set the provider's account variable to that account's path

### When Editing an Existing Agent

1. Right-click an agent in the sidebar → **Edit Agent**, or use `Alt+Cmd+,` / `Alt+Ctrl+,`
2. Scroll to the **Environment Variables (optional)** section
3. Add the variable

<Frame>
  <img src="./screenshots/multi-claude-setup.png" alt="Claude Code agent settings showing CLAUDE_CONFIG_DIR environment variable" />
</Frame>

Or from the CLI, without opening the app:

```bash
maestro-cli update-agent <agent-id> --env CLAUDE_CONFIG_DIR=/Users/you/.claude-work
```

<Warning>
Per-agent variables **replace** the provider-level set rather than layering over
it. An agent that carries any variable of its own loses every provider-level
default, including keys it never set. If an agent needs both an account
directory and an API key, set both on the agent. See
[Environment Variable Precedence](/configuration#environment-variable-precedence).
</Warning>

### Confirming Which Account a Tab Runs As

Agent names are a convention, not a guarantee - a renamed agent, or a variable
edited after the fact, leaves the two out of step. To read the account off the
tab itself, hover the **Context Window** gauge in the Main Window header:

| Row          | Shows                                                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------------------------------------- |
| **Provider** | The agent's provider, for example `Claude Code`                                                                        |
| **Profile**  | The account, derived from the config dir: `.claude-work` shows as `work`, a plain `~/.claude` as `Claude Code default` |

The profile resolves the same way the [Usage Dashboard](/usage-dashboard)
attributes an agent, so the account named here and the quota bars beneath it are
the same account. Hover the profile name for the full path. Providers with no
per-account config directory show only the **Provider** row.

### Switching an Agent's Account

Once two or more accounts are signed in, you can move an agent between them
without editing its variables by hand. Select the agent, press `Cmd+K` /
`Ctrl+K`, and run **Switch Provider Account**. It acts on the active agent and
has no menu entry: Command K is the way in.

Three other ways reach the same dialog:

- **Switch account** on the quota outage card, shown when a tab stops because
  the account's plan window ran out.
- **Switch account** on the re-authentication dialog, shown when a login
  expires. When several agents are blocked, click an agent's name to switch that
  one. The switched agent re-runs the turn it lost on the new account, and the
  dialog stays open for the agents that still need the login.
- A shortcut of your own. **Switch Provider Account** ships unbound; give it a
  chord in **Settings** → **Shortcuts**.

The dialog lists every account directory Maestro finds for the provider
(Claude Code or Codex), named by the email signed into it rather than the
directory name. Each row carries its live quota bars and a tag:

| Tag               | Means                                                                         |
| ----------------- | ----------------------------------------------------------------------------- |
| **Current**       | The account the agent runs as now                                             |
| **Suggested**     | The first account that is signed in, not current, and not out of quota        |
| **Not signed in** | The directory exists but holds no login; run the provider's login there first |

The refresh button samples every account's quota again. Pick an account and
Maestro sets the account variable (`CLAUDE_CONFIG_DIR` or `CODEX_HOME`) on the
agent. There is no login step: each directory already holds its own
credentials.

Open and snoozed conversations come along. Maestro copies each tab's transcript
into the new account's directory (or uses it in place when the directories
share a symlinked transcript folder), so the next message resumes where the tab
left off. A tab whose transcript could not be carried starts a fresh
conversation on the new account, and Maestro tells you how many did.

Maestro refuses the switch when it would not change anything real, and says
why:

- **A turn is running.** Wait for it to finish, or stop it. A tab only waiting
  on an auto-retry does not count as running.
- **The agent authenticates with an API key, a gateway, or Bedrock / Vertex.**
  That credential outranks the login, so a new config directory would bill the
  same key.
- **The agent runs over SSH.** Its accounts live on the remote host, which
  Maestro cannot list from here.
- **The provider keeps one credential store** (OpenCode, local models). There
  is no second account to move to, and the command does not appear.

Copilot CLI agents see the command, but every home reads **Not signed in**:
its login is machine-wide, so there is nothing to switch to. See
[Copilot CLI](#copilot-cli) below.

From the CLI, the same switch:

```bash
maestro-cli account list --agent <agent-id>              # accounts, who is signed in, which is current
maestro-cli account switch --agent <agent-id> --to <dir> # run the agent as that account
```

---

### Signing in on Your SSH Hosts

A provider login is good on one computer. If your agents also run on SSH hosts,
each account needs a login on each host. **Sign in Everywhere** shows which
ones have it and runs the logins that are missing. Open it from `Cmd+K` /
`Ctrl+K`, or with a shortcut of your own (it ships unbound).

When the window opens, Maestro asks every enabled SSH host which of this
computer's Claude Code, Codex and Antigravity accounts are set up there
(Antigravity keeps one per computer). Each host joins a group as it answers:

- **Needs a login**: an account there is signed out or not set up, or none of
  its accounts has a login
- **Signed in**: nothing to do
- **No answer**: Maestro could not ask the host, with the reason
- **No accounts**: none of this computer's accounts is set up there

A host lists its own account folders first, so a shared host never learns the
name of an account it does not have.

Every account found on a host turns on, signed in or not. Click **+** on a host
to turn on another, or **x** on an account to turn it off. An account you turn
off stays off. **Check Again**, or `maestro-cli account hosts --find`, asks every
host again.

| Status              | Means                                                                               |
| ------------------- | ----------------------------------------------------------------------------------- |
| **Signed in**       | The provider's CLI on the host reports a login                                      |
| **Ends** and a date | Signed in, and the login ends within a week                                         |
| **Token**           | Agents on the host use a token from its own file, so no login is needed (see below) |
| **Token exposed**   | The file holds a token, but other users there can read it, so it is not used        |
| **Signed out**      | The account directory is there, with no login                                       |
| **Not set up**      | The host has no such account directory. Signing in creates it                       |
| **Other account**   | The host is signed in as a different email than this computer                       |
| **Keychain locked** | A Mac holds a login that its Keychain does not show to an agent running over SSH    |
| **No CLI**          | The provider's CLI is not installed on the host                                     |
| **Unreachable**     | SSH could not connect                                                               |

**Sign In** at the top takes every **Signed out** and **Not set up** account in turn. It runs
the provider's own login on the host and opens the sign-in page in your
browser. Approve it as the account named in the window. Codex also asks for the
code shown in the terminal, and Antigravity shows a code to paste into it. When the host confirms the login, the next one
starts. **Sign In** on a host takes only that host's accounts. Click an account to
sign in only that one, which is also how you replace an **Other account** login.

Each host keeps its own login. Maestro never copies, reads, or stores a
credential: a login shared by two computers signs both of them out when it
renews, and Anthropic does not allow an app to pass Claude.ai sessions along.

The status is what the host's CLI reports from its own files, so a login the
provider revoked can still read **Signed in** until an agent uses it. Hosts
must run macOS or Linux. Hosts linked without SSH sign in on their own screen,
and the window is in the desktop app only.

#### Keeping Codex Logins Alive

Codex renews a login only when it runs, so one that sits idle can end. **Keep
Alive** prevents that. It is a checkbox in New Agent and Edit Agent for Codex
agents, and it is on by default.

Once a day while Maestro is open, it checks the login of each Codex account
your agents use, where the agent runs: on this computer or on its SSH host.
Codex accounts you turned on for a host in Sign in Everywhere are checked too.
A login a week old is renewed. If OpenAI ended the login, Maestro names the
account and the computer in a notification, because only you can sign in again.

Codex does the renewal itself, with no model turn, so it uses none of your plan.
Maestro looks at the age of `auth.json` and never at what is in it. Agents that
share a login keep it alive for each other: to stop, switch the checkbox off on
all of them. From a script, use
`maestro-cli update-agent <agent-id> --codex-keep-alive false`.

#### Many Hosts: One Claude Token per Account

Logins grow as accounts times hosts, and each one ends some day. For Claude you
can replace them with one token per account, good for a year on every host:

1. On the computer you sign in on, run `claude setup-token` for each account
   (with `CLAUDE_CONFIG_DIR` set to its directory) and approve it as that account.
2. Put the tokens in `~/.maestro/claude-tokens`, one line per account directory:

   ```text
   .claude=sk-ant-oat01-...
   .claude-work=sk-ant-oat01-...
   ```

3. Make the file private with `chmod 600 ~/.maestro/claude-tokens`. It is in your
   home folder, not in a project's `.maestro` folder, so a project's repository
   never holds it. If your home folder is itself a git repository (dotfiles), add
   `.maestro/claude-tokens` to its `.gitignore`.
4. Copy it to each host yourself, and again whenever it changes:

   ```bash
   ssh devbox 'mkdir -p ~/.maestro' && scp -p ~/.maestro/claude-tokens devbox:.maestro/
   ```

When Maestro starts a Claude agent over SSH, the host's shell reads the line for
that agent's account and gives it to `claude`. Maestro never sees, stores or
copies a token, and the status check only reports that one is there. A token in
the file is used even when the host also has a login. An agent that sets its own
`CLAUDE_CODE_OAUTH_TOKEN`, API key or `ANTHROPIC_BASE_URL` does not use the file.

Before you rely on it:

- **Treat the file like a private key.** Anyone who has a token can use that
  account until the token ends or you revoke it. Put on each host only the
  accounts it needs.
- **Keep your normal logins on your own computer.** These tokens cannot read plan
  usage, so quota tracking needs a real login somewhere.
- **A token that ended still shows as Token.** The check does not test it. If
  agents on a host report a sign-in error, replace the line: signing in there
  does not help while the old token is in the file.
- **It covers agents that Maestro starts over SSH.** The Maestro app running on
  that host starts its own agents with that computer's logins.
- **Codex has no such token on personal plans.** Keep using **Sign In** for it.

## Claude Code

Claude Code reads its configuration and OAuth credentials from `~/.claude`.
`CLAUDE_CONFIG_DIR` moves that directory. Because Claude stores sessions as
plain JSONL files, you can give each account its own credentials while
symlinking the shared parts back to one canonical source - which means sessions
resume across accounts.

### 1. Authenticate Each Account

Start Claude Code normally and complete OAuth for your first account:

```bash
claude
# Complete OAuth for account A (e.g., personal)
```

Copy the authenticated config to a named directory:

```bash
cp -a ~/.claude ~/.claude-personal
```

Then authenticate your second account:

```bash
mv ~/.claude/.claude.json ~/.claude/.claude.json.bak
claude
# Complete OAuth for account B (e.g., work)
cp -a ~/.claude ~/.claude-work
rm ~/.claude/.claude.json.bak
```

<Note>
The main `~/.claude/` directory does not need its own `.claude.json`. It serves
as the canonical source for shared resources.
</Note>

### 2. Symlink Shared Resources

For each account directory, replace local copies with symlinks back to
`~/.claude` so settings, plugins, and sessions stay in sync:

```bash
# Repeat for each account directory (e.g., ~/.claude-personal, ~/.claude-work)
CONFIG_DIR=~/.claude-personal

# Back up directories that will be symlinked
mv $CONFIG_DIR/projects    $CONFIG_DIR/projects-pre
mv $CONFIG_DIR/todos       $CONFIG_DIR/todos-pre
mv $CONFIG_DIR/session-env $CONFIG_DIR/session-env-pre

# Remove files/dirs that will become symlinks
rm -rf $CONFIG_DIR/commands $CONFIG_DIR/ide $CONFIG_DIR/plans $CONFIG_DIR/plugins $CONFIG_DIR/skills
rm -f  $CONFIG_DIR/settings.json $CONFIG_DIR/CLAUDE.md

# Create symlinks
ln -s ~/.claude/commands      $CONFIG_DIR/commands
ln -s ~/.claude/ide           $CONFIG_DIR/ide
ln -s ~/.claude/plans         $CONFIG_DIR/plans
ln -s ~/.claude/plugins       $CONFIG_DIR/plugins
ln -s ~/.claude/skills        $CONFIG_DIR/skills
ln -s ~/.claude/settings.json $CONFIG_DIR/settings.json
ln -s ~/.claude/CLAUDE.md     $CONFIG_DIR/CLAUDE.md
ln -s ~/.claude/todos         $CONFIG_DIR/todos
ln -s ~/.claude/session-env   $CONFIG_DIR/session-env
ln -s ../.claude/projects     $CONFIG_DIR/projects
```

### What Is Shared vs. Account-Specific

| Resource                                                      | Shared?     | Notes                                     |
| ------------------------------------------------------------- | ----------- | ----------------------------------------- |
| `projects/` (sessions)                                        | Shared      | Enables cross-account session resume      |
| `settings.json`, `plugins/`, `commands/`, `plans/`, `skills/` | Shared      | Configure once, use everywhere            |
| `CLAUDE.md`                                                   | Shared      | Global instructions apply to all accounts |
| `.claude.json`                                                | Per-account | OAuth tokens and account identity         |
| `history.jsonl`                                               | Per-account | Recent session list differs per account   |

### Recommended Setup

One agent per account, named so you can read the split at a glance:

| Agent Name        | `CLAUDE_CONFIG_DIR`           |
| ----------------- | ----------------------------- |
| Claude (Personal) | `/Users/you/.claude-personal` |
| Claude (Work)     | `/Users/you/.claude-work`     |

### Notes

- **Session resume works cross-account** because `projects/` is symlinked.
- **Do not run both on the same project at once.** Two Claude instances writing
  the same session files contend with each other. One at a time per project.
- **Symlinks may break after a Claude Code update.** If an update recreates a
  directory, re-run the symlink commands.
- Maestro samples each account's remaining quota separately, so the Usage
  Dashboard's quota panels show one set of bars per account.

---

## Codex

Codex reads its configuration, `auth.json`, and session state from `~/.codex`.
`CODEX_HOME` moves the whole directory.

```bash
# Authenticate the second account into its own home
CODEX_HOME=~/.codex-work codex login
```

Then set `CODEX_HOME=/Users/you/.codex-work` on the agent.

### What Does Not Carry Over

Codex keeps sessions, memories, and queue state in SQLite databases
(`thread_history_*.sqlite`, `memories_*.sqlite`, `state_*.sqlite`), each with a
write-ahead log. **Do not symlink those between accounts** - two Codex processes
sharing one database file will corrupt it. That means an account switch is a
clean break: conversations, memories, and history stay with the home they were
created in.

What is safe to share is the static configuration. Symlink only these:

```bash
CODEX_DIR=~/.codex-work
rm -f  $CODEX_DIR/config.toml $CODEX_DIR/AGENTS.md
rm -rf $CODEX_DIR/skills
ln -s ~/.codex/config.toml $CODEX_DIR/config.toml
ln -s ~/.codex/AGENTS.md   $CODEX_DIR/AGENTS.md
ln -s ~/.codex/skills      $CODEX_DIR/skills
```

<Warning>
Maestro's **Agent Sessions** browser reads Codex sessions from `~/.codex/sessions`
only. Sessions created under a non-default `CODEX_HOME` are still resumable by
the agent that made them, but they do not appear in that browser. Quota
sampling and the Usage Dashboard's account attribution do honor `CODEX_HOME`.
</Warning>

---

## OpenCode

OpenCode stores credentials and sessions under its data directory, not its
config directory. `XDG_DATA_HOME` is what moves the login:

```bash
# Default location
~/.local/share/opencode/auth.json

# Second account
XDG_DATA_HOME=~/.opencode-work opencode providers login
```

Then set `XDG_DATA_HOME=/Users/you/.opencode-work` on the agent. Confirm with:

```bash
XDG_DATA_HOME=~/.opencode-work opencode providers list
```

`OPENCODE_CONFIG_DIR` exists too, but it moves only the config file - it does
not separate logins, so it is not the variable you want here.

<Warning>
Maestro does not attribute OpenCode accounts. Every OpenCode agent shows as one
profile in the Usage Dashboard regardless of which data directory it runs
against, and Maestro discovers OpenCode sessions from its **own** data
directory, so sessions written under a per-agent `XDG_DATA_HOME` are invisible
to the session browser. Name the agents clearly - that is the only signal you
get.
</Warning>

---

## Copilot CLI

Copilot CLI has no per-agent account switch. Its login lives in
`~/.config/github-copilot/hosts.json`, which is shared with every other Copilot
client on the machine and is not relocatable.

- `COPILOT_HOME` moves sessions and configuration, but **not** the login.
- `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, and `GITHUB_TOKEN` are consulted only when
  there is no stored login. Once you have signed in interactively, the stored
  credential wins and those variables are ignored.

To change accounts, sign out and sign back in - which changes it for every agent
at once.

Maestro still honors `COPILOT_HOME` when it reads transcripts, from
`<home>/session-state` rather than `~/.copilot/session-state` only. That matters
for the [Usage Dashboard](/usage-dashboard): an agent given its own home would
otherwise have all of its spend go uncounted. Each home shows as its own profile
there, which reads like two accounts and is not - see the note under the table
at the top of this page.

---

## Local Models

There is no account to split. A local runtime such as Ollama or LM Studio has no
login and no quota, so a second "account" buys you nothing. What you can vary
per agent is the **endpoint and the model**. For Claude Code, Codex, OpenCode
and Copilot CLI, set the agent's [model source](/local-models#model-source) and
Maestro sets the variables for each launch:

```bash
maestro-cli update-agent <agent-id> --model-source <source-id>:<model>
```

For any other provider, or to do it by hand, point the provider's base-URL
variable at your local server:

```bash
maestro-cli update-agent <agent-id> --env ANTHROPIC_BASE_URL=http://localhost:11434
```

The endpoint must speak the API the provider's CLI expects. See
[Using a Different Token Backend](/configuration#using-a-different-token-backend)
for the per-provider variables and the limits of that approach.

---

## Other Providers

Factory Droid, Grok, Qwen3 Coder, Antigravity, Hermes, Oh My Pi, and Pi have no
account-selecting variable that Maestro knows about. Their agents each show a
single profile. If one of them grows a config-directory variable, it belongs in
the table at the top of this page.

---

## Switching Providers

Everything above is about **one provider, several accounts**. That is the
seamless case: the agents speak the same session format, so a conversation
started on one account is intelligible to the other, and in Claude Code's case
directly resumable.

Different providers use different native formats. Maestro provides preview
conversion of session history and project memory between these providers:

| Provider            | Versions accepted | Tested versions                    | Converts from | Converts to |
| ------------------- | ----------------- | ---------------------------------- | ------------- | ----------- |
| **Claude Code**     | 2.1.296 or newer  | 2.1.296, 2.1.302, 2.1.351, 2.1.358 | Yes           | Yes         |
| **Codex**           | 0.162.1 or newer  | 0.162.1, 0.163.0, 0.178.0, 0.180.0 | Yes           | Yes         |
| **OpenCode**        | 2.5.1 or newer    | 2.5.1                              | Yes           | Yes         |
| **Antigravity CLI** | 1.6.0 or newer    | 1.6.5                              | Yes           | No          |
| **Grok**            | 1.0.70 only       | 1.0.70                             | Yes           | Yes         |

Any pair of these converts, except into Antigravity: it has no way to import a
conversation, so a tab that moves there carries its transcript as text
([No converter](#no-converter)). A version at or above the minimum that is not in
the tested list shows an `untested-version` warning naming the installed and
tested versions. Grok accepts only the exact version listed. Any other Grok
version, an unreadable or older version, and a provider without a converter are
blocked by preflight.

OpenCode conversations are read and written with OpenCode's own
`session export` and `session import`. Over SSH, OpenCode and Antigravity are not
converted yet: such a tab carries its transcript as text.

Every direction is **unverified**. Each plan carries an
`unverified-native-resume` warning. Live checks between Claude Code 2.1.358 and
Codex 0.180.0 verified native conversation recall and carried project memory;
execution continuity and repeated incremental synchronization are not certified. Tested versions describe schema coverage, not
native certification. Blocking history or resource limitations prevent
conversion on any version; a send then carries the transcript as text.

Each limitation in a plan has one of three severities:

| Severity    | What it means                                                        |
| ----------- | -------------------------------------------------------------------- |
| **block**   | Conversion cannot run. A send carries the transcript as text.        |
| **warning** | Recorded. Only a switch that converts in Edit Agent asks you first.  |
| **info**    | Advisory only. It never needs consent. The CLI prints it as `Notes:` |

### Switching in Edit Agent

Open **Edit Agent -> Provider** (`Opt+Cmd+,` / `Alt+Ctrl+,`) and pick a
provider. Changing it is a plain switch by default: tabs, transcripts, drafts,
queue and file previews are kept, and switching back resumes the old conversation.
Each tab brings its earlier conversation along at its next message, by itself. A
provider with a converter gets the conversation translated
([Conversion on next use](#conversion-on-next-use)). Any other provider gets it as
plain text ([No converter](#no-converter)).

Destinations with a converter from the current provider show a **Carry Over**
pill in the list. They also offer **Convert memory and session history**, which
is off by default. Checking it reads a conversion plan:

- **Sessions**, **Messages** (or **Records**) and **On next use** counts.
- A status line, for example "Ready to switch providers." or "Ready. The switch
  will wait for the current turn to finish." A spinner shows while Maestro is
  reading history, waiting for the current turn, translating, or finishing the
  switch. There is no percentage.
- Each blocking limitation, in red.

When the plan has warnings, check **Allow experimental carry-over** beside
**Save Changes**. The button stays disabled until you do. While the switch
runs, the button reads **Waiting for current turn** or **Translating provider**.
If preflight is blocked or fails, the notice "The conversion cannot run, so
saving switches providers without converting." appears, and saving does a plain
switch. Picking another provider in the list clears the conversion, install
and carry-over checkboxes.

From the CLI:

```bash
maestro-cli update-agent <agent-id> --provider codex             # plain switch
maestro-cli update-agent <agent-id> --provider codex --convert   # convert memory and history
```

See
[memory and session carry](/provider-notes#switching-providers-with-memory-and-session-carry)
for the review-then-apply CLI flow and the scope of a conversion. Edit Agent
conversion works the same way in the [web interface](/remote-control).

### Conversion on next use

The plan separates tabs translated now (open AI tabs; the CLI prints **Translated
now**) from tabs translated on next use (closed, snoozed and other saved
conversations; **On next use** in Edit Agent, **Translated on next use** in the
CLI). Only open
tabs are converted during the switch. Reopening a closed tab, waking a snoozed
tab or resuming from History does not convert it immediately. Its next message
triggers conversion before the destination resumes, including when that
provider has an older copy of the conversation. A problem in a closed
conversation is checked then and does not block the initial switch.

During conversion, the Thinking pill reads **Translating context from
&lt;provider&gt;**. A running source turn is allowed to finish first, then
the message sends. You are never asked to review or choose anything here:
warnings are recorded, and a conversation that cannot be converted, or whose
conversion fails, is undone and goes [as plain text](#no-converter) instead.
Queued messages keep the provider, model and effort selected when queued.

When a translation commits, the transcript shows one quiet **Context translated
from &lt;provider&gt;** line. Expand it for the source and destination versions, the
verification state, the record and resource counts, the plan ID, the
**Warnings** and any info notes.

The headless runtime (`maestro-cli host`) does the same on send. It cannot switch
an agent's provider: it refuses with "Provider translation requires the desktop
app; the headless host cannot migrate native conversations."

A message still waits, with the reason in the chat, when Maestro cannot read the
tab's transcript, or when a conversion that already took effect can be neither
finished nor undone. A provider that is not installed or not logged in shows its
own error.

### No converter

Nothing converts a conversation into Antigravity, or to and from a provider
outside the table above, such as Copilot. The tab's next message then carries the
conversation ahead of it as plain text, word for word, and the transcript says so
in one line: "Conversation carried over from Claude Code as plain text". The same
happens when a conversion is blocked or fails, and when a tab has conversations
parked on several providers.

When the conversation is longer than half of the new provider's context window,
the earliest entries are left out, and both that line and the text say how many.
Images are not carried. The new provider is still told where the project's
instructions, memory and skills are, when it does not load them itself.

The original conversation is kept, so switching the agent back resumes it.

To see the plan a tab would convert with, or to choose yourself before you send:

```bash
maestro-cli tab translate <tab-id>
maestro-cli tab translate <tab-id> --continue transcript   # text instead of a conversion
maestro-cli tab translate <tab-id> --continue fresh        # drop the earlier conversation
```

Maestro never starts fresh by itself.

### Tabs that keep their own provider

The provider belongs to the agent. No control picks a provider for one tab.
A tab can still own a provider: when you resume a saved conversation from
History, a starred session or **Agent Sessions**, Maestro reopens it on the
provider that wrote it and leaves the agent's provider as it is. If that
conversation is already open, Maestro focuses its tab instead. Such a tab keeps
its provider when the agent switches, and a turn in flight always finishes on
the provider that started it.

While a provider switch holds the agent's turns, changing a tab's model,
effort or model source fails with "Finish the current provider translation before
changing providers."

To read a tab's provider from the CLI:

```bash
maestro-cli tab show <tab-id>             # Provider, Agent default, Provider pin, Turn provider
maestro-cli session show <tab-id> --json  # provider, agentProvider, tabProvider, turnProvider, pendingTranslation
```

**Provider pin** reads `inherited` for a tab that follows the agent.

### SSH agents

Translation works for SSH agents. Every direction is **unverified** over SSH,
the same as locally.

The source and destination providers run on the agent's configured remote host.
Provider versions, accounts, project paths and memory are resolved there, and
native transcript reads, destination writes and readback stay there. Maestro
keeps original-byte archives, checkpoints, recovery journals and agent mappings
in its local data directory. Status can inspect the local journal offline;
recovery or rollback that touches native files needs the same remote host.
An unresolved SSH target fails without using a local provider instead.

The remote needs the supported provider binaries, POSIX `sh`, `base64` decoding
with `-d`, `realpath` or a working `readlink -f`, Git, and GNU/BSD filesystem
tools for listing, metadata, links and durable writes. Missing tools or a failed
provider version probe stop translation with an error that names what is
missing, for example "SSH translation requires base64". Codex imports also need
the remote `codex app-server` history APIs, run over the SSH connection;
ordinary SSH messages still use `codex exec`. The destination account is
resolved on the remote from `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or the remote
HOME, and is pinned during import. Knowledge written for another host or home
is refused ("Provider knowledge belongs to a different SSH host"). A dropped
connection requires inspection of migration status
(`maestro-cli update-agent <agent-id> --migration status --migration-plan <plan-id> --json`)
before another
attempt.

### Knowledge and project resources

Nothing is copied. Each turn on the new provider names the live files it does not
load by itself, resumed sessions included, so an edit by either provider is the
same edit. What a provider loads by itself differs:

| Provider        | Instructions                            | Project skills                                         |
| --------------- | --------------------------------------- | ------------------------------------------------------ |
| **Claude Code** | `CLAUDE.md`                             | `.claude/skills`                                       |
| **Codex**       | `AGENTS.md`                             | `.agents/skills`, `.codex/skills`                      |
| **OpenCode**    | `AGENTS.md`, or `CLAUDE.md` without one | `.opencode/skills`, `.claude/skills`, `.agents/skills` |
| **Antigravity** | `AGENTS.md`                             | `.agents/skills`                                       |

So a project with only a `CLAUDE.md` works on Codex and Antigravity without a
symlink. Claude's project memory is named the same way.

Installing native project resources is **off by default for each switch**. The
plan's Notes list instruction aliases, skills and subagents that were not
installed. Their original files remain in managed knowledge, but that does not
make them available as native skills or subagents.

To install them, select **Also install skills and subagents into the project
(git-excluded)** in Edit Agent, or add `--project-resources` to
`maestro-cli update-agent <id> --provider <type>`. This can create a compatible
`AGENTS.md` or `CLAUDE.md` alias, skills under `.agents/skills` or `.claude/skills`,
and supported subagents under `.codex/agents` or `.claude/agents`. Grok reads
both `CLAUDE.md` and `AGENTS.md`, so a converted instruction file keeps its own
name, and Grok skills go under `.agents/skills`, which Grok shares with Codex.
Unsupported definitions remain listed as limitations.

If you edited an installed skill or subagent, Maestro does not overwrite it: a later
switch that would replace your edit stops and names the file.

Maestro adds each installed path to a marked block in Git's repository-local
`info/exclude`, using the shared Git directory for worktrees. For SSH agents,
this file and the installed resources are on the remote host. It does not change
your committed `.gitignore` or untrack files already in Git. Rollback before
commit removes its own exclude entries while preserving entries you add later;
changed ownership or markers require inspection. Outside a Git repository,
installation still works, but Notes report that local Git exclusions are
unavailable. Older operations that stored knowledge under
`.maestro/provider-knowledge` remain recoverable or reversible; new switches
and launch bindings use the knowledge root for the provider host.

## Related

- [Provider Notes](./provider-notes#switching-providers-with-memory-and-session-carry) - the review-then-apply CLI flow and what a conversion covers
- [Editing Agents](./general-usage#editing-agents) - the Edit Agent tabs, including **Harness** (the agent CLI)
- [SSH Remote Execution](./ssh-remote-execution) - where an SSH agent's conversations and project knowledge live
- [Remote Control](./remote-control) - the web interface, where Edit Agent conversion works the same way
- [CLI Reference](./cli-reference) - the full flag list for `update-agent` and `tab show`
- [Keyboard Shortcuts](./keyboard-shortcuts) - **Open Agent Settings**, the route into Edit Agent
