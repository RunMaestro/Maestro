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
| **Context: Preview Continuity**     | No (1+ logs)     | Read what a continuation of this tab would have to keep (read only)      |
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

## Preview Continuity

Before you compact or move a conversation, you can read what a continuation of it would have to keep. The preview is read only. It does not compact the tab, send anything, change the tab, or save anything.

1. **Hover over** a tab → **"Context: Preview Continuity"**, or use **Command Palette** (`Cmd+K` / `Ctrl+K`) → "Context: Preview Continuity". In a tiled layout, use the same item in the pane menu.
2. A window opens with the preview of that tab. It is plain text. Use **Copy** to copy it. Press `Esc` or click **Close** to close it.

The preview lists, with the transcript entry each item came from:

- The objective and the latest request
- Your own constraints: your sentences that carry constraint wording
- Pending requirements and the next action, when the transcript states them
- Checks that passed, and failures that no later run corrected
- Earlier synopses from History, only when they belong to this tab (written by a model, not verified)

Below the digest, a **Signals** section reports what the transcript shows about repetition and about how ready the conversation is to continue. Every line is an observation with the entries it rests on and what it cannot establish. It is not a score and not a prediction, and nothing acts on it: Maestro does not block a call, change a prompt, switch a model or send anything.

- **Repetition.** The same call, with the same arguments, that failed three or more times in a row, or the same file read that returned the same text three or more times. Test, edit, retest does not count, and neither does a retry after a file edit, a new message from you, a compaction or a wait. Checks of live state, such as `git status`, `curl`, `kubectl get` or `gh run view`, are never counted, because repeating them is how you wait. Other polling can look like a repeat, and the section says so.
- **Readiness.** Whether a turn is running, whether file edits come after the last passing check, how many failures are open, where the last compaction is, and how full the provider says the context is. A reading with no evidence says **unknown**, never clear: a tab with no usage record is not a tab with low use.
- **Configured routing.** The model, model source, tier targets and background-request setting as they stand now. They are your settings, not a launch: Maestro does not check that a source is enabled or reachable or that the token proxy is on for this agent, and they are not a record of where earlier turns ran. The section lists what was not checked.

Anything Maestro cannot establish is listed under **Unknown**. The notices say which History entries were left out and why. The preview reads Maestro's transcript, not the provider's. If the provider compacted the conversation by itself, the preview cannot see that.

An agent or a script can read the same preview with `maestro-cli tab continuity`.

## Context Footprint

To see where an agent's prompt could be getting weight, run `maestro-cli agent footprint <agent-id>`. It is read only and has no window yet.

It lists the instruction files, skills, memory and MCP servers it found for the agent, with sizes estimated from file size, and the text Maestro's own settings add (the system prompt, the New Session Message and the Nudge Message), sized as they are configured now. Treat both as estimates. Maestro does not record what a provider loaded, so whether a component is loaded and whether Maestro's text reached the provider stay **unknown**, and nothing is counted as compression savings. See [Auditing What Could Add to an Agent's Prompt](./cli#auditing-what-could-add-to-an-agents-prompt-agent-footprint) for the full report.

## Merging Sessions

Bring the conversation of the tab you are on into another tab:

1. **Hover over** a tab → **"Context: Merge Into"**, or use **Command Palette** (`Cmd+K` / `Ctrl+K`) → "Context: Merge Into"
2. Search for or select the tab that receives the context
3. Review the merge preview showing estimated token count
4. Leave **Clean context** on to have the AI remove duplicates and reduce size first, or turn it off to merge the conversation as it is
5. Click **"Merge Into"**

![Merge Modal](./screenshots/tab-merge.png)

The modal shows:

- **Paste ID** tab - Enter a specific session ID directly
- **Open Tabs** tab - Browse all open tabs across all agents
- **Token estimate** - Shows source size and estimated size after cleaning
- **Agent grouping** - Tabs organized by agent with tab counts

The context goes into the tab you picked. No new tab is created. Maestro opens that tab, adds a "Context merged from ..." line to it, and sends its agent the context with a short message that asks it to review the context and say when it is ready. The tab you merged from stays open and unchanged.

**What gets merged:**

- With **Clean context** on, the version the AI cleaned up
- With it off, your messages, the AI responses, and the tool calls. Long tool results are cut short
- Images are counted, not carried over. The agent is told how many were left out
- If the conversation is too long for the receiving agent's context window, the oldest entries are left out and the agent is told so

**Tips:**

- You can merge tabs of the same agent or of different agents
- Compare the estimated merged size with the receiving agent's context window before you merge. A large merge is trimmed, not refused
- A tab cannot be merged into itself, and an empty tab has nothing to merge

## Sending to Another Agent

Transfer your context to a different AI agent:

1. **Hover over** a tab → **"Context: Send to Agent"**, or use **Command Palette** (`Cmd+K` / `Ctrl+K`) → "Context: Send to Agent"
2. Search for or select the target agent from the list
3. Review the token estimate
4. Click **"Send to Session"**

The agent you are sending from is in the list too, tagged **This agent**. Pick it to open the context in a new tab of the same agent.

If the target agent is busy, the button reads **"Queue for Agent"**: the context opens in a new tab and runs when the agent's current turn finishes. With **Forced Parallel Execution** on (Settings → Conversations), a **"Force Send to Agent"** button (or the Forced Parallel Send shortcut, `Cmd+Shift+Enter` / `Ctrl+Shift+Enter`) sends it now, in parallel with the running turn.

![Send to Agent Modal](./screenshots/tab-send.png)

The modal shows:

- **Searchable agent list** with status indicators (Idle, Busy, etc.)
- **Agent paths** to distinguish between agents with similar names
- **Token estimate** - Shows the size of the conversation you are sending

The user messages and AI responses are sent word for word. Nothing is cleaned or summarized. To shrink a long conversation, run **Compact & Continue** on it first.

**Use Cases:**

- Start a task in Claude Code, then hand off to Codex for a different perspective
- Transfer a debugging session to an agent with different tool access
- Move context to an agent pointing at a different project directory
- Share context with a worktree sub-agent working on the same codebase
