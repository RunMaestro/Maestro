---
title: Native Workbench
description: An experimental plugin that keeps warm native RPC/ACP processes for OMP, Pi, Antigravity, Grok, Qwen, and Factory Droid tabs, with a jobs drawer, a session tree, and scratchpad threads.
icon: screwdriver-wrench
---

Native Workbench is an experimental plugin for people who run several harnesses in Maestro. It changes how Maestro runs local tabs for **OMP, Pi, Antigravity, Grok, Qwen, and Factory Droid**. Claude Code tabs are not changed: they stay on the stock CLI or terminal path.

Native Workbench is an [Encore Feature](/encore-features), off by default. It ships as the first-party **Native Workbench** plugin.

## Turning it on

Open **Settings -> Plugins**, find **Native Workbench**, and enable it. Or, from a shell:

```bash
maestro-cli encore enable omp-workbench
maestro-cli encore disable omp-workbench
```

When you turn it off, Maestro goes back to its stock behavior at once and closes the warm processes that are idle.

It works best with [Studio](/studio) on. Scratchpad threads, archive instead of delete, and the Studio controls work together.

## Settings

Each capability has its own switch in the plugin's **Settings** tab. Turning the plugin off turns all of them off.

| Setting                                                     | Default | What it does                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Persistent warm RPC/ACP sessions & non-destructive Stop** | On      | Keeps one warm RPC/ACP process per tab across turns. **Stop** sends an abort or cancel to the process instead of killing it, so runtime state and background jobs stay alive.                                                                                   |
| **Default local Workbench harnesses to native RPC/ACP**     | On      | Runs local tabs of the six harnesses through native RPC/ACP automatically.                                                                                                                                                                                      |
| **Lean interactive wrapper**                                | On      | On interactive turns of these harnesses, skips the long system-context preamble, the synopsis turn after each reply, and the full-model tab-naming turn.                                                                                                        |
| **Live Workbench status indicators & quick controls**       | On      | In Studio, puts the warm status, the active PR, a cost and cache tooltip, and the running job and worker counts in the header and composer row. In the classic look, shows a small strip under the header, only while a native runtime has something to report. |
| **Interactive editable live todo HUD**                      | On      | Lets you add, edit, tick, reorder, and delete tasks in the docked [Agent Task List](/general-usage#agent-task-list) bar. Changes go back to the active tab.                                                                                                     |
| **Working-directory delete safety guards**                  | On      | When you delete an agent and its folder, refuses to move a home folder, a drive or system root, a top-level folder (such as `~/Software`), a shared folder, or a folder that is not a worktree to the trash.                                                    |
| **Stream >100 MB OMP transcripts**                          | On      | Indexes and streams OMP transcripts larger than 100 MB, instead of skipping them.                                                                                                                                                                               |
| **Composer Vim mode (NORMAL / INSERT)**                     | Off     | Adds modal Vim keys to the chat composer (`Esc`, `h` `j` `k` `l`, `w` `b` `e`, `0` `$`, `dd`, `cc`, `x`, `u`). The status bar shows NORMAL or INSERT.                                                                                                           |

## Surfaces

The plugin adds four surfaces. They exist only while the plugin is on.

| Surface                       | Shortcut (macOS / Windows and Linux)   | Other ways in                                                                     | What it does                                                                                                                                        |
| ----------------------------- | -------------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Background Jobs & Workers** | `Opt+Cmd+Shift+J` / `Alt+Ctrl+Shift+J` | Command Palette, the main menu, or the jobs counter in the status bar             | Lists running and recent background jobs and subagents across warm tabs. Shows the live output tail. Cancels a job or stops a turn.                 |
| **Roles, Modes & Agents**     | `Opt+Cmd+Shift+M` / `Alt+Ctrl+Shift+M` | Command Palette or `/stack` in a supported tab                                    | Switches a warm tab between model roles, modes, effort levels, and custom agents.                                                                   |
| **Session Tree**              | `Opt+Cmd+Shift+B` / `Alt+Ctrl+Shift+B` | Command Palette, the tree button in the status bar, or `/tree` in a supported tab | Shows the branch tree of the live conversation. Go back to an earlier point, or fork a branch from it.                                              |
| **New Scratchpad Thread**     | `Opt+Cmd+N` / `Alt+Ctrl+N`             | Command Palette, or the main menu                                                 | Opens a separate scratchpad thread in a folder you pick from a list: the current folder, `~/Software` repositories, recent folders, `~`, or `/tmp`. |

From a shell, `maestro-cli open <surface>` opens a surface by its id: `omp-background-jobs`, `omp-stack-switcher`, `omp-session-tree`, or `omp-scratchpad-launcher`. Short names work too: `jobs`, `stack`, `tree`, and `scratchpad`.

## Caveats

- The plugin is experimental. Each switch lets you test one behavior on its own.
- Only **local** tabs of the six harnesses use the warm processes. Claude Code is never changed.
