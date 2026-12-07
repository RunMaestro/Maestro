---
title: Context Management
description: Compact, merge, and transfer conversation context between sessions and agents.
icon: layer-group
---

## Tab Menu

Hover over any tab with an established session to access the tab menu overlay:

![Tab Menu](./screenshots/tab-menu.png)

| Action                              | Requires Session | Description                                                              |
| ----------------------------------- | ---------------- | ------------------------------------------------------------------------ |
| **Copy Session ID**                 | Yes              | Copy the session ID to clipboard (for session continuity)                |
| **Star Session**                    | Yes              | Bookmark this session for quick access                                   |
| **Rename Tab**                      | Yes              | Give the tab a descriptive name                                          |
| **Mark as Unread**                  | Yes              | Add unread indicator to the tab                                          |
| **Export as HTML**                  | No (1+ logs)     | Export conversation as self-contained HTML file                          |
| **Context: Copy to Clipboard**      | No (1+ logs)     | Copy the full conversation to clipboard                                  |
| **Context: Compact**                | No (5+ logs)     | Compress context while preserving key information                        |
| **Context: Merge Into**             | Yes              | Merge this context into another session                                  |
| **Context: Send to Agent**          | Yes              | Transfer context to a new tab of any agent, including this one           |
| **Context: Publish as GitHub Gist** | No (1+ logs)     | Share conversation as a public or secret GitHub Gist (requires `gh` CLI) |
| **Move to First Position**          | No               | Move this tab to the first position                                      |
| **Move to Last Position**           | No               | Move this tab to the last position                                       |

### Tab Close Operations

The tab menu also provides bulk close operations for managing multiple tabs:

![Tab Close - Center Tab](./screenshots/tab-close-center.png)

| Action                      | Description                             |
| --------------------------- | --------------------------------------- |
| **Close**                   | Close the current tab                   |
| **Close Others**            | Close all tabs except this one          |
| **Close Tabs to the Left**  | Close all tabs to the left of this one  |
| **Close Tabs to the Right** | Close all tabs to the right of this one |

These operations respect the **Unread Filter**: when the filter is active, only visible tabs are affected - hidden "read" tabs are preserved.

**Position-aware options:** The menu intelligently hides inapplicable options:

- First tab: "Close Tabs to the Left" is disabled
- Last tab: "Close Tabs to the Right" is disabled
- Single tab: "Close" and "Close Others" are disabled

![Tab Close - Left Tab](./screenshots/tab-close-left.png)
![Tab Close - Right Tab](./screenshots/tab-close-right.png)

All close operations support **undo** - press `Cmd+Shift+T` / `Ctrl+Shift+T` to reopen recently closed tabs (up to 25 tabs are remembered).

These actions are also available via **Quick Actions** (`Cmd+K` / `Ctrl+K`) with keyboard shortcuts displayed:

![Tab Close - Quick Actions](./screenshots/tab-close-cmd-k.png)

## Tab Export

Export any tab conversation as a self-contained HTML file:

1. Hover over the tab → **Export as HTML**
2. Choose a save location when prompted

The exported HTML file includes:

- **Full conversation history** with all messages
- **Your current theme colors** - the export adopts your active Maestro theme
- **Maestro branding** with links to the website and GitHub
- **Session metadata** - agent type, working directory, timestamps, token usage
- **Rendered markdown** - code blocks, tables, and formatting preserved

This is useful for sharing conversations, creating documentation, or archiving important sessions.

**Alternative sharing options:**

- **Context: Copy to Clipboard** - Copy the raw conversation text to clipboard (for pasting into documents or chat)
- **Context: Publish as GitHub Gist** - Share as a public or secret GitHub Gist (requires `gh` CLI to be installed)

---

Context management lets you combine or transfer conversation history between sessions and agents, enabling powerful workflows where you can:

- **Compact & continue** - Compress your context to stay within token limits while preserving key information
- **Merge sessions** - Combine context from multiple conversations into one
- **Transfer to other agents** - Send your context to a different AI agent (e.g., Claude Code → Codex)

## Context Window Warnings

As your conversation grows, Maestro monitors context window usage and displays warnings when you're approaching limits.

![Context Warning Banner](./screenshots/context-warnings.png)

The warning banner appears below the input box showing:

- Current context usage percentage
- **Compact & Continue** button for one-click context compression

### Why Context Usage Matters

**Operating near context limits degrades AI performance.** When context reaches ~80% capacity or higher:

- The AI loses access to earlier parts of your conversation
- Important decisions, code changes, and context get pushed out
- Response quality drops as the model struggles to maintain coherence
- You may experience more hallucinations and forgotten instructions

For best results, **compact your context before reaching 60-70% usage** - don't wait for the red warning.

### Configuring Warnings

Customize warning thresholds in **Settings** (`Cmd+,` / `Ctrl+,`) → **Display** → **Context Window Warnings**:

![Context Warning Configuration](./screenshots/context-warnings-config.png)

| Setting                               | Default | Description                                         |
| ------------------------------------- | ------- | --------------------------------------------------- |
| **Show context consumption warnings** | Enabled | Toggle warning banners on/off                       |
| **Yellow warning threshold**          | 60%     | Early warning - good time to consider compacting    |
| **Red warning threshold**             | 80%     | Critical - compact immediately to avoid degradation |

**Recommended thresholds:**

- Set yellow to **50-60%** if you prefer earlier warnings
- Set red to **70-80%** - going higher risks quality degradation
- Lower both thresholds if you frequently work on complex tasks that require the AI to remember many details

### Context Details

Hover the context gauge in the main window header to open **Context Details**, a breakdown of the tab you are looking at:

| Row                                               | What it tells you                                                     |
| ------------------------------------------------- | --------------------------------------------------------------------- |
| **Provider** / **Profile**                        | Which agent and which account produced these numbers                  |
| **Messages**                                      | Conversation entries in this tab. Hover it for the user / agent split |
| **Duration**                                      | Time between the first and last entry                                 |
| **Input / Output / Cache Read / Cache Write**     | Token usage reported by the provider                                  |
| **Context Tokens** / **Context Size** / **Usage** | How full the context window is                                        |
| **Max Plan Usage**                                | 5-hour and weekly plan windows (Claude Code only)                     |

Messages and Duration are the same figures the [HTML export](#tab-export) prints at the top of the document, so you can read them without exporting first. Duration is wall clock between the first and last entry, not time the agent spent working: a tab left open overnight counts the night.

The same two figures appear in `maestro-cli sessions <agent-id>` for every session Maestro has a tab for.

Click the gauge to swap Context Details for the **Context Timeline**, a turn-by-turn record of how the context window filled. The Timeline opens in the space the popover held and closes as soon as you move the pointer off it, or when you click the gauge again or press `Esc`. The two never show at the same time. Drag an edge to resize the Timeline: the size is remembered for every agent and across restarts, and double-clicking an edge resets it. Context Details has no edges of its own, since it closes when the pointer leaves it, so it takes the Timeline's width. Resize the Timeline to resize both.

## Compact & Continue

When your conversation approaches context limits, you can compress it while preserving essential information:

1. **Hover over** a tab → **"Context: Compact"**, or use **Command Palette** (`Cmd+K` / `Ctrl+K`) → "Context: Compact"
2. The AI compacts the conversation, extracting key decisions, code changes, and context
3. A new tab opens with the compressed context, ready to continue working

**When to use:**

- The context warning sash appears (yellow at 60%, red at 80% usage)
- You want to continue a long conversation without losing important context
- You need to free up context space for new tasks

**What gets preserved:**

- Key decisions and their rationale
- Code changes and file modifications
- Important technical details and constraints
- Current task state and next steps

### Automatic Compaction

If a conversation outgrows the model's context window anyway, the provider refuses the next message ("Prompt is too long"). Maestro handles that for you on Claude Code: it compacts the conversation in place, then sends your message again. You do not get an error and you do not retype anything. A small **Context compacted** pill in the transcript marks where it happened.

This is different from **Context: Compact** above. The automatic path keeps you in the same tab and the same provider session, and the provider writes the summary. If the compaction itself fails, you get the usual **Context Limit Reached** error. Pressing **Stop** while it is compacting cancels it, and your message is not sent again.

Auto Run tasks are not compacted automatically.

### Your Prompts After a Compaction

A compaction in place replaces the conversation with a summary. A summary can paraphrase what you asked, or drop the request that was in progress. Here is how each provider handles your own prompts:

| Provider            | Your prompts after a compaction                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| **Claude Code**     | Maestro gives them back. A small hook in the Claude sessions Maestro starts adds your recent prompts back word for word. |
| **Codex**           | Built in. Codex keeps your newest messages word for word through a compaction, up to about 20,000 tokens.                |
| **Other providers** | Not covered. They may keep only the summary.                                                                             |

What the Claude Code hook adds back:

- **Your last 12 prompts**, up to about 6,000 characters, oldest first. Your latest prompt is always last and marked as the current ask.
- **Prompts that start with `pin:`**, listed apart. They are picked newest first, up to about 4,000 characters, and listed oldest first. An older pin that does not fit and is not among your last 12 prompts is counted in a note, so the model knows it exists. It stays in the transcript.
- **Scheduled task prompts.** A prompt a scheduled task sent counts as yours, labeled `[scheduled task <id>]`.
- Each prompt is cut at 2,500 characters, with a note that the full text is in the transcript.

It leaves out tool output, shell commands, notifications and slash commands such as `/compact`. It tells the model these are your earlier words, not new requests.

About the hook:

- It lives in Maestro's data folder, under `claude-hooks/`, and Maestro rewrites it when it updates.
- It loads only in the Claude sessions Maestro starts, through Claude's `--settings` flag. Your own `~/.claude/settings.json` and the Claude sessions you start yourself are not changed.
- It runs only after a compaction, and it never blocks one. If it fails, the compaction goes ahead as before.
- It covers compactions in place: Claude's own and Maestro's Automatic Compaction. **Context: Compact** opens a new tab from a summary, so it is not covered.
- It applies to agents the Maestro desktop app starts on this computer. These do not get it:
  - Agents on an SSH remote.
  - Agents that use native control.
  - Cue runs and a headless `maestro-cli host`.
  - An agent whose Custom Arguments already pass `--settings`. It keeps its own settings instead.
- On Windows it needs Node.js on your PATH, because the hook runs with `node`. Without it, Claude starts without the hook.

### How Compaction Works

Compaction uses a multi-pass approach to handle conversations of any size:

**Eligibility Check:**
Compaction requires any one of these conditions:

- Context usage ≥ 25% (as reported by the agent), OR
- Estimated conversation size ≥ 2,000 tokens (~8k characters), OR
- At least 8 meaningful messages (user and AI exchanges)

Multiple fallbacks ensure compaction is available even when the context gauge resets to 0 (which can happen when context fills up) - as long as there's meaningful conversation history, you can compact it.

**Single-Pass Compaction (< 50k tokens):**
For smaller conversations, the entire context is sent to a fresh AI agent in batch mode, which returns a compressed summary.

**Chunked Compaction (≥ 50k tokens):**
For larger conversations that exceed 50,000 tokens:

1. **Chunking** - The conversation is split into chunks of ~50k tokens each
2. **Parallel summarization** - Each chunk is sent to a separate batch-mode agent process
3. **Combination** - Chunk summaries are combined together
4. **Consolidation** - If the combined result exceeds 40k tokens, additional passes reduce it further

**Consolidation Passes:**
When chunk summaries combine to more than 40k tokens, the system performs up to 3 consolidation passes:

- Each pass asks the AI to aggressively reduce the summary while preserving key information
- A pass is only accepted if it reduces size by at least 10%
- Consolidation stops early if no meaningful reduction is achieved

This ensures that even a conversation at 95%+ context capacity (e.g., 190k tokens) will be compacted to a manageable size (~40k tokens or less) that leaves room for continued work.

**Progress Indicators:**
During compaction, you'll see status updates:

- "Extracting context..." - Preparing the conversation
- "Summarizing chunk 1/4..." - Processing large conversations in parts
- "Consolidation pass 1/3..." - Additional reduction passes if needed
- "Finalizing compacted context..." - Creating the new tab

## Merging Sessions

Combine context from multiple sessions or tabs into one:

1. **Hover over** a tab → **"Context: Merge Into"**, or use **Command Palette** (`Cmd+K` / `Ctrl+K`) → "Context: Merge Into"
2. Search for or select the target session/tab from the modal
3. Review the merge preview showing estimated token count
4. Optionally enable **Clean context** to remove duplicates and reduce size
5. Click **"Merge Into"**

![Merge Modal](./screenshots/tab-merge.png)

The modal shows:

- **Paste ID** tab - Enter a specific session ID directly
- **Open Tabs** tab - Browse all open tabs across all agents
- **Token estimate** - Shows source size and estimated size after cleaning
- **Agent grouping** - Tabs organized by agent with tab counts

The merged context creates a new tab in the target session with conversation history from both sources. Use this to consolidate related conversations or bring context from an older session into a current one.

**What gets merged:**

- Full conversation history (user messages and AI responses)
- Token estimates are shown before merge to help you stay within context limits

**Tips:**

- You can merge tabs within the same session or across different sessions
- Large merges (100k+ tokens) will show a warning but still proceed
- Self-merge (same tab to itself) is prevented
- Enable "Clean context" for large merges to reduce token count

## Sending to Another Agent

Transfer your context to a different AI agent:

1. **Hover over** a tab → **"Context: Send to Agent"**, or use **Command Palette** (`Cmd+K` / `Ctrl+K`) → "Context: Send to Agent"
2. Search for or select the target agent from the list
3. Review the token estimate and cleaning options
4. Click **"Send to Session"**

The agent you are sending from is in the list too, tagged **This agent**. Pick it to open the context in a new tab of the same agent.

If the target agent is busy, the button reads **"Queue for Agent"**: the context opens in a new tab and runs when the agent's current turn finishes. With **Forced Parallel Execution** on (Settings → General), a **"Force Send to Agent"** button (or the Forced Parallel Send shortcut, `Cmd+Shift+Enter` / `Ctrl+Shift+Enter`) sends it now, in parallel with the running turn.

![Send to Agent Modal](./screenshots/tab-send.png)

The modal shows:

- **Searchable agent list** with status indicators (Idle, Busy, etc.)
- **Agent paths** to distinguish between agents with similar names
- **Token estimate** - Shows source size and estimated size after cleaning
- **Clean context option** - Remove duplicates and reduce size before transfer

**Context Cleaning:**
When transferring between agents, the context can be automatically cleaned to:

- Remove duplicate messages and verbose output
- Condense while preserving key information
- Optimize token usage for the target session

Cleaning is enabled by default but can be disabled for verbatim transfers.

**Use Cases:**

- Start a task in Claude Code, then hand off to Codex for a different perspective
- Transfer a debugging session to an agent with different tool access
- Move context to an agent pointing at a different project directory
- Share context with a worktree sub-agent working on the same codebase
