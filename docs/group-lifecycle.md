---
title: Onboarding and Offboarding
description: Run a prompt automatically when an agent or worktree joins a group, and another before one is removed, for setup and teardown.
icon: arrows-rotate
---

A group can run two prompts on its own:

- **Onboarding** runs once when an agent joins the group: you create an agent in it, or you create a worktree agent under one of its agents.
- **Offboarding** runs once before an agent leaves the group: you remove one of those agents. Removal waits for it.

Use them for setup and teardown that an agent can do but a shell script cannot judge: copy an env file and install dependencies, read the README and fix what the install reports, register a preview environment, stop dev servers, drop a branch database, push unpushed work to a backup branch.

<Tabs>
  <Tab title="Dark">
    ![The Onboarding card on the Lifecycle tab of Group Settings](./screenshots/group-lifecycle-onboarding.dracula.png)
  </Tab>
  <Tab title="Light">
    ![The Onboarding card on the Lifecycle tab of Group Settings](./screenshots/group-lifecycle-onboarding.catppuccin-latte.png)
  </Tab>
</Tabs>

## Setting Them Up

1. Open **Group Settings** for the group: right-click the group header in the Left Bar and choose **Group Settings...**, or press `Cmd+K` / `Ctrl+K` and run **Group Settings** while an agent in the group is active.
2. Open the **Lifecycle** tab.
3. Turn on **Onboarding**, **Offboarding**, or both, and write the prompt.
4. Click **Save**.

Save refuses a prompt that is on but empty, has no event ticked, or runs in an agent that no longer exists, and opens the Lifecycle tab on the problem.

A worktree group (the 🌳 family Maestro makes for worktrees) has no Group Settings and no Lifecycle tab. A worktree agent sits in its parent agent's group, so that group's prompts apply to it.

### The Settings of Each Prompt

| Setting        | What it does                                                                                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **On / off**   | Off keeps the prompt but runs nothing                                                                                                                                                |
| **When**       | Which agents fire it: **Agent created** / **Worktree created** (Onboarding), **Agent removed** / **Worktree removed** (Offboarding). A prompt that is on needs at least one          |
| **Runs in**    | **The new agent** or **The leaving agent** runs the prompt itself. **Another agent** hands it to an agent you choose, which is how you tear down for an agent that can no longer run |
| **Tab**        | The name of the tab the prompt runs in. A new agent's Onboarding takes over its untouched first tab instead of opening a second one                                                  |
| **Tier**       | **Default** runs on the agent's own model. **Low**, **Medium**, or **High** runs on that [tier's target](./local-models#model-source)                                                |
| **Time limit** | Offboarding only. Removal waits up to this many minutes (1 to 60, default 5) for the turn, then removes the agent anyway                                                             |

<Tabs>
  <Tab title="Dark">
    ![The Offboarding card, run in another agent with a 10 minute time limit](./screenshots/group-lifecycle-offboarding.dracula.png)
  </Tab>
  <Tab title="Light">
    ![The Offboarding card, run in another agent with a 10 minute time limit](./screenshots/group-lifecycle-offboarding.catppuccin-latte.png)
  </Tab>
</Tabs>

### They Are Read at the Event, Not Copied

The rest of Group Settings is a profile that is copied into a new agent once. The Lifecycle prompts are different: Maestro reads them at the moment an agent joins or leaves. An edit applies to the next event, and no agent holds a copy. **Clear defaults** does not remove them, and **Publish to existing agents** never touches them.

## Template Variables

A Lifecycle prompt can use every [template variable](./prompt-customization#template-variables). The general ones (`{{AGENT_NAME}}`, `{{AGENT_PATH}}`, `{{GIT_BRANCH}}`, and the rest) always describe the agent that joins or leaves, even when **Another agent** runs the prompt. Three more exist only here:

| Variable                | Value                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------ |
| `{{LIFECYCLE_EVENT}}`   | What happened: `agent-created`, `worktree-created`, `agent-removed`, or `worktree-removed` |
| `{{PARENT_AGENT_NAME}}` | A worktree agent's parent agent name (empty for a plain agent)                             |
| `{{PARENT_PATH}}`       | A worktree agent's parent repository path (empty for a plain agent)                        |

Type `{{` in the prompt box to pick a variable.

## What Happens When an Agent Joins

When you create an agent in the group, or a worktree agent under one of its agents, and Onboarding fires for that kind of agent:

1. Maestro opens the prompt's tab in the agent that runs it, in the background. Your view does not move.
2. The prompt is queued in that tab like any message you send. If that agent is busy, it waits its turn.
3. A toast, **Onboarding Started**, names the group, the agent, and the tab.

A worktree's [setup script](./git-worktrees#setup-scripts) runs first, while the worktree is created. Onboarding runs after the agent exists.

If the prompt cannot start (the agent chosen under **Another agent** was removed, it is a terminal, or the tier has no model to run on), the agent is still created and a toast, **Onboarding Did Not Run**, says why.

## What Happens When an Agent Leaves

When you remove an agent and Offboarding fires for it, removal waits:

1. Maestro queues the Offboarding prompt in its tab, in the background.
2. A dialog shows the turn's latest output, how long it has run, and when removal goes ahead anyway.
3. When the turn ends, the agent is removed. For **Remove and Delete** on a worktree, the directory is deleted then too.

<Tabs>
  <Tab title="Dark">
    ![The Offboarding progress dialog while a removal waits](./screenshots/group-lifecycle-offboarding-progress.dracula.png)
  </Tab>
  <Tab title="Light">
    ![The Offboarding progress dialog while a removal waits](./screenshots/group-lifecycle-offboarding-progress.catppuccin-latte.png)
  </Tab>
</Tabs>

| In the dialog                    | What it does                                                       |
| -------------------------------- | ------------------------------------------------------------------ |
| **View tab**                     | Takes you to the tab the Offboarding turn runs in                  |
| **Remove now, skip Offboarding** | Removes the agent at once. The turn is not waited for              |
| **Close** (`Esc` or the X)       | Hides the dialog. The wait continues and the removal still happens |

Removal always happens. It goes ahead when the turn ends, fails, or cannot start, or when the time limit passes, and a toast says which: **Offboarding Ran Out of Time** or **Offboarding Did Not Run**. The time includes any wait in the queue, so give **Another agent** a time limit that covers its own work.

When Offboarding runs in the leaving agent itself, its tab closes with the agent, so its answer stays only in the agent's [History](./history) if that tab saves to History. Run it in **Another agent** when you want to read the result afterward.

## Running a Prompt by Hand

**Run now on...** at the bottom of each card runs the prompt as typed, without saving, on one agent of the group. Use it to try a prompt before you rely on it, or to set up an agent that joined before the prompt existed. An Offboarding run here removes nothing.

Moving an agent into or out of the group does not run either prompt.

## Recipes

**Bootstrap every worktree.** Onboarding on **Worktree created**, runs in **The new agent**, tier **Low**:

```text
You are {{AGENT_NAME}} in a new worktree of {{PARENT_AGENT_NAME}}.
Copy any gitignored env files from {{PARENT_PATH}}, install dependencies,
run the test suite once, and report what fails.
```

**Back up and tear down from a steward.** Offboarding on **Worktree removed**, runs in **Another agent** (a long-lived agent of the repository), time limit 10 minutes:

```text
{{AGENT_NAME}} at {{AGENT_PATH}} is being removed.
Stop any dev server it started, push unpushed commits to backup/{{GIT_BRANCH}},
and drop its preview database if one exists. List what you cleaned up.
```

## From the Command Line

Every setting has a flag on `maestro-cli update-group-settings`, and `maestro-cli group-settings` prints them back:

```bash
# Turn Onboarding on for agents and worktrees, with the prompt in a file
maestro-cli update-group-settings <group-id> --onboarding on --onboarding-prompt @setup.md --onboarding-events agent,worktree

# Offboarding in another agent, for worktrees only, waiting up to 10 minutes
maestro-cli update-group-settings <group-id> --offboarding on --offboarding-prompt @teardown.md \
  --offboarding-events worktree --offboarding-runs-in <steward-agent-id> --offboarding-timeout 10

# Read them back
maestro-cli group-settings <group-id> --json

# Run the stored prompt now on one agent (Offboarding removes nothing)
maestro-cli run-group-lifecycle <group-id> onboarding --agent <agent-id>

# Open the Lifecycle tab itself
maestro-cli open group-settings --group <group-id> --tab lifecycle
```

`maestro-cli remove-agent` on an agent whose group runs Offboarding says that removal waits on it, and for how long, instead of reporting the agent removed. With `--json` it adds an `offboarding` object (`groupId`, `groupName`, `timeoutMinutes`). The CLI cannot skip the wait: use **Remove now, skip Offboarding** in the app. See [Group Settings in the CLI](./cli#group-settings) for every flag.
