---
title: Studio
description: A calmer, conversation-first main window that shows first who is waiting for you.
icon: window-maximize
---

Studio is an alternative look for Maestro's main window, built for long sessions of reading and steering agents. It puts the conversation first and lets the chrome around it step back. It changes how the window looks, never what it does: every panel, shortcut, setting, and command works the same, and your theme still supplies every color.

Studio is an [Encore Feature](/encore-features), off by default. It ships as the first-party **Studio** plugin.

## Turning it on

Open **Settings -> Plugins**, find **Studio**, and enable it. Or, from a shell:

```bash
maestro-cli encore enable studio
```

The window restyles the moment you turn it on, and turning it off (`maestro-cli encore disable studio`) restores the classic look at once. The only thing Studio remembers is whether it folded the Right Bar, so turning Studio off hands the bar back even after a restart.

## How it reads

Everything on the screen has one of three levels.

1. **It needs you.** A thread that waits for an answer, a turn that failed, the one main action. Only these have color, and each says it in a word too.
2. **It is what you are reading.** The answer, your message, the open thread's title, your draft. Full contrast, no color.
3. **It is true, but not now.** Quieter, or shown when you point at it, reach it with the keyboard, or when it starts to matter. On a touch screen it is always there.

Each fact is said in one place. Your theme still supplies every color.

## The Left Bar

The threads and agents that need you stand at the top, above the list and its scroll: first the ones that **Need you**, then the ones that **Failed**. They come from wherever they live, a project, a group, **Pinned** or a worktree, and are not listed there a second time. The tooltip says what each one wants, such as the command it asks to run. Three are shown; a line below says how many more there are and opens them all in place. The group is gone when nobody waits.

Below it is one list: **Pinned**, then your projects with their threads, your groups, **Agents**, group chats and **Archived**. Every row has the same shape: a title and when it was last used. Marks stand in the margin before the title:

| Mark                                                   | Meaning                                        |
| ------------------------------------------------------ | ---------------------------------------------- |
| Colored dot, with **Needs you** at the end of the row  | It waits for your answer                       |
| Colored diamond, with **Failed** at the end of the row | Its last turn or Auto Run stopped              |
| Turning ring                                           | It is working, or trying again after an outage |
| Dot and a bold title                                   | You have not read its last answer              |

Rows keep their places while you move the pointer over the list or walk it with the keyboard. A thread that starts to wait meanwhile says **Needs you** where it stands and joins the group a moment after you stop.

On desktop, each agent or thread has a **...** menu. Point at a row or use Tab to reveal its other actions, such as **Archive thread**, and details like an agent's chat count. The chevrons fold projects, groups, stations and worktrees. A branch icon marks an idle worktree. The **+** beside a project name starts a thread there. A folded project shows its thread count and status marks. A project lists its newest threads and puts the rest behind **N older**. On a phone the open thread has a **...** button for the same menu as in its header. Hold any other row for its own menu.

**New thread** opens a list of project folders. **Choose folder...** adds a project and **New agent...** starts a long-lasting agent. **Search** filters the list by name and can search every message. The bell beside it shows only what is unread, working or failed, and carries a dot while there is any. The button at the top right folds the bar to a rail, where the threads that need you also come first. **Feedback** is in the menu beside it, and so is everything else that is not about one thread.

In windows under 1200px wide the bar narrows without changing your saved width. Under 768px it folds to the rail, and it opens again when you widen the window. While the bar is folded, a line above the message box says who needs you and how many turns are running elsewhere, and popups announce what the bar would have shown.

With the bar focused, the arrow keys walk the threads that need you, then the list, with each project's name and its **+**. Left on a thread folds its project, and Right or Left on the name opens or closes it. Press the menu key or Shift+F10 on a row to open its menu, then use the arrow keys and Enter.

A new thread nobody has typed in, named, pinned or added a file to is left out of the list once you leave it, and the next **New thread** in that folder opens it again. Creating a worktree from a thread keeps the conversation where it is, with its branches below it. Use **Promote to agent** if you want to move the conversation to **Agents**.

## The header

The header names the thread and where it runs: "billing-api on main". Choose that to open the Git menu, with the changed files, push, pull and branches.

The number beside the **...** button is how much of the context window is used. Point at it for the details, or choose it for the turn by turn view. It becomes heavier at your first context warning threshold (60% unless you changed it in Settings), where Maestro starts to offer a summary, and takes a color at the second. The **...** menu is the same as the thread's own in the Left Bar; Memory Viewer and Agent Sessions are under **More** there. The last button opens and closes the Right Bar, which folds away when you turn Studio on and in windows under 1280px wide.

When an agent has several tabs and there is room, they sit in this row. Tabs that do not fit are in the **hidden** menu; a dot on it means some are unread.

## The conversation

The last answer has the strongest text on the page. Earlier messages, and your own, are one step quieter. Point at a message for its time, the model it ran with, and its copy, fork and save buttons. On a touch screen they are always there.

The steps of a turn are one line, such as "Worked for 14s · Edited deliver.ts · Ran 1 command". Open it to see each one, and open a step to see its output. While a turn runs the line counts the steps and names what they changed, such as "7 steps, edited deliver.ts", and below it you see the step that is running, with its time, and the last step that failed. A failed step is not colored: the agent is still dealing with it.

When a turn ends, a line under the answer names the files this thread edited that are not committed yet, and how many more the folder holds, with **Review** beside it. Files changed by a shell command are only counted, because Maestro cannot tell which thread ran them.

When a turn fails, a notice above the message box says why and offers the fix: **Try Again**, or **Sign in** when the login expired. **View Details** shows the exit code, the last command, and the last output, with a button to copy it all. Close the notice and the failure stays in the conversation.

An archived thread you open says **Archived** in the header, with **Restore** beside it on desktop. Sending it a message also restores it.

## The message box

Two things stand under your draft. On the left, what the agent may do: **Standard** is quiet, while **Full Access** and **Read-only** have a mark and full contrast. On the right, what answers: the agent, its model and the effort. Choose that to change any of them in one panel, where you also set whether you see its thinking and which agent starts new threads. A choice applies at once.

Changing the agent before the first message switches at once. Later, it hands over what was said so far, and switching back resumes the earlier session. A model picked by family (**Opus**) shows the version its last turn ran. When Maestro does not know which model or effort the agent picks, it leaves it out instead of guessing.

The **+** holds attachments, Prompt Composer, History and Enter-to-send. The **/** menu groups commands by where they come from.

When you type during a turn, **Queue** appears beside **Stop**. Use it to leave a message for the next turn or, if you enabled the Send Button Menu, to choose how to send it. Queued messages wait at the end of the conversation with **Edit** and a **More** menu. **Send now** hands one to the running turn where the agent supports it; otherwise **Stop and send** ends the turn and sends it next. **Stop** puts the queue on hold, and **Resume** lets it run.

On a phone, tap **Write a message** or swipe up to open the message box. Folded, it still attaches an image, names the access and model, and sends a waiting draft. **Stop this turn** stops the turn you are viewing.

## When an agent asks

A request for permission, or a question, appears above the message box of its thread in the Maestro app: the exact command or change, the project folder, and a warning when the action can be hard to undo or reaches outside the project. **Allow once** covers that one request. **Deny** can carry a note on what to do instead when the agent runs on Claude Code. A request you do not answer counts as Deny at the time it shows. Press Shift+Tab in the message box to reach the request, and Escape to go back. Opening the thread from the Left Bar puts the keyboard on the request.

When that thread is not open, the Left Bar names it at the top. With the bar folded or a dialog open, a popup does. The sound goes out either way, and so does the system notification unless you are looking at the request. A request that no thread in the main window can show, such as one from an Auto Run task or from a thread in another window, opens in a dialog there. A browser or phone cannot answer requests and tells you to answer in the Maestro app.

## Where it applies

Studio restyles the desktop main window and the browser build at desktop widths. A phone keeps its own composer layout. Modals other than Git Diff, the Usage Dashboard, Group Chat, and the other full-window surfaces keep their usual look.

## Starting a thread

The first time you open Studio with nothing in it, choose what the first thread may do, then open a project folder. The choices are the ones your CLI supports, and you can change them under the message box at any time.

Before the first message, the two names under the greeting say where the thread works. The first changes its folder. The second, such as **Current checkout, on main**, can give it a worktree of its own: name a branch and choose **Use a new worktree**. The thread then gets its own copy of the files on that branch and stays listed under the same project. Otherwise it shares the folder with every other thread there.

Under the message box, an empty thread shows what is uncommitted in the folder and the last thing the newest threads there said. Choose one to go on with it. All of it steps aside as you type, and nothing is shown when there is nothing to add.

## Notices

Notices stand in their own strip at the foot of the Left Bar, so they cover nothing. Archiving a thread offers **Undo** there. When the bar is folded away or a dialog is open, they appear over the window as before. What you do in the review is confirmed beside the changes.

## Finding a thread or a message

`Ctrl+K` (`Cmd+K`) opens on the threads you worked in last, then the actions used most, then everything else. Type part of a name to put matching threads first. Actions that close, clear or delete something have no number key.

**Search** looks through every message. Matches stand under the thread they came from.

## Reviewing and committing changes

**Review** under an answer, or **View Git Diff** in the Git menu, opens the changes beside the thread. Studio includes staged, unstaged, and new files. In windows 1000px wide or less, the review covers the thread until you close it.

The code comes first. A file is its name and its counts; **Stage** is beside them. Point at the file, or tab to it, for **Viewed** and the rest. On a touch screen they are always there.

- **All changes**, **This thread**, **Last turn** and **Staged** choose which files are shown. The buttons at the top act on the files shown.
- The list button opens a list of files. At full width the list stays beside the diff. Choose a file to jump to it, and mark it **Viewed** to fold it. A file that changes again is no longer marked.
- **Stage** becomes **Unstage** once a file is fully staged. A file with later edits says **partly staged**.
- **Show hidden lines** opens the unchanged code between two changes.
- The **...** beside **Commit...** stages or reverts all the files shown. The one on a file opens or reverts that file.
- Choose a line number to write a comment. Comments belong to the thread you wrote them in. The button names where they go: this thread, another tab, or a new one.

**Commit...** shows the branch and every changed file with a checkbox. Staged files are checked if you staged any; otherwise the files this thread changed are. Everything else in the folder is listed apart and left unchecked. Each checked file is committed as it is on disk, and anything else you staged stays staged. The dialog says so if review comments are still unsent.

With nothing left to commit, the pane offers **Push** with the number of commits, and **Create pull request**. On the default branch it offers **Switch branch...** instead, because a pull request needs a branch of its own.

**Revert** always shows a confirmation naming the selected files. Reverting discards both staged and working-tree changes and deletes selected new files, including staged additions. Files outside the selection and ignored files are left alone. Controls are disabled while an action runs. Local and SSH agents use the same operations.

The CLI uses the same implementation and works with the desktop closed:

```bash
maestro-cli git status <agent> --json
maestro-cli git stage <agent> src/file.ts --json
maestro-cli git unstage <agent> src/file.ts --json
maestro-cli git revert <agent> src/file.ts --yes --json
maestro-cli git commit <agent> -m "Describe the changes" --json
```

Paths are relative to the agent's working directory. Absolute paths, parent traversal, and Git metadata paths are rejected. Revert requires `--yes` and never prompts in the CLI. Studio off keeps the Classic diff viewer unchanged.
