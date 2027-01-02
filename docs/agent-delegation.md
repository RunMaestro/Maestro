---
title: Agent Delegation
description: Let an agent consult or delegate to other agents on its own, without you typing an @mention. Set who may reach whom per agent, per group, or per worktree family, bound it with a budget, and read or edit the whole team on the Delegation Graph.
icon: network-wired
---

Agent Delegation lets one agent reach another agent **without being told to in a message**. Normally an agent only talks to another agent when you type `@name`. Delegation removes that step: you decide once who an agent may reach and how, and the agent decides for itself, mid-task, whether to reach out.

An agent that another agent may reach is its **peer**. The list of an agent's peers is its **roster**. A roster is a permission list, the same way [Additional Directories](./general-usage) are: an agent reaches exactly the agents on its roster, with exactly the access listed, and nobody else.

The feature has four parts. Each has its own section below.

| Part                                            | What it is                                                         | Where you set it                                  |
| ----------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------- |
| [Roster](#where-peers-come-from)                | Who one agent may reach, and how                                   | The **Peers** tab of Edit Agent                   |
| [Group defaults](#a-roster-for-new-agents)      | The roster a new agent in a group starts with                      | The **Peers** tab of Group Settings               |
| [Consultation budget](#the-consultation-budget) | The most agent turns one of your messages can set in motion        | **Settings > Automation**                         |
| [Delegation Graph](#the-delegation-graph)       | Every roster drawn as one picture, which you can also edit by hand | Quick Actions, or an agent or group's right-click |

Agent Delegation is part of every install. It is not an [Encore Feature](./encore-features), so there is nothing to switch on, and it works the same in the [web interface](./remote-control).

## Why It Exists

A backend agent that needs to know what the API consumer expects can ask the frontend agent itself. A release agent can hand a changelog to the docs agent and carry on. Without a roster, every one of those hand-offs waits for you to notice and type the mention.

A roster keeps this safe because it is explicit. An agent that is not on the table is out of bounds, and the agent is told so in its own system prompt.

## Consult and Delegate

Each peer carries two independent permissions. In the Peers tab they are two squares, **R** and **W**. They are two different mechanisms, not two strengths of one.

| Square           | Authorizes                 | The agent runs                                                                         | What happens                                                                                                                                     |
| ---------------- | -------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **R** (Consult)  | Asking the peer a question | `maestro-cli ask <agent-id> "<question>"`                                              | The answer comes back to the asking agent. The peer runs in a hidden background tab, so the conversation you have open with it is never touched. |
| **W** (Delegate) | Handing the peer work      | `maestro-cli dispatch <agent-id> "<task>" --new-tab --notify-on-complete <its-own-id>` | The task lands in a new tab of the peer, and the delegating agent gets a turn of its own when the peer finishes.                                 |

The two squares combine into four labels, which are the ones the agent reads:

| R   | W   | Label                                                                      |
| --- | --- | -------------------------------------------------------------------------- |
| lit | lit | **Consult + Delegate**                                                     |
| lit | off | **Consult only**                                                           |
| off | lit | **Delegate only**                                                          |
| off | off | **No access** (an exclusion, see [Precedence](#precedence-and-exclusions)) |

A consult runs **as the peer**. It takes the peer's own model, model source, and gateway, so the answer is what the peer would have said. A hand-off from an agent is marked in that agent's transcript so you can see who reached whom.

### The Closing Summary

One message can set off a chain: an agent hands work to three others, their results come back one at a time, and some of them lead to follow-ups. When the last result is in and the agent has finished, Maestro closes the chain with one **Delegation summary** card at the end of the chat. It has:

- What happened overall, in a few sentences.
- **Needs you:** anything still waiting for a decision or a fix from you.
- One line per agent: what it got done, whether it failed or timed out, and a link to its conversation.

Read the card, and scroll up only when you want the detail.

- **It appears by itself** once at least two hand-offs were due to report back to the chat. After a single hand-off, the agent's own reply already is the summary. Consults (`ask`) are listed on the card but do not trigger it, and hand-offs made by an Auto Run stay with the run.
- **Results still running hold it back.** If you send a message in the meantime, the card covers that too.
- **Your Housekeeping model writes the sentences**, so with a local model there nothing leaves your computer. The agents, their status, and the totals come from the chat itself. If the model cannot answer, the card shows those facts and the reason.
- **The agent never sees it.** The card is for you, and it is not added to the agent's context.

Pick another model, or turn the cards off, under **Settings > Models > System Two > Delegation summaries**, or from the command line:

```bash
maestro-cli models assign delegation-summary local:<model-id>
maestro-cli models assign delegation-summary off
maestro-cli session show <tab-id>    # the card is part of the transcript
```

### A Relationship Has One Direction

A roster is one agent's statement about who **it** may reach. It says nothing about the way back. If Manager has a row for Employee, Manager may reach Employee. Employee may reach Manager only if Employee's own roster says so, and it can say so with different access.

```mermaid
flowchart LR
    M[Manager] -- "Consult + Delegate" --> E[Employee]
    E -. "Consult only" .-> M
```

Here the manager hands work down, and the employee can only ask questions up. That is two rows on two rosters. Maestro never mirrors one from the other.

### Ask an Agent to Set Up Peers

You can ask an agent to configure relationships, even if it has no peers yet. For example, "Let Manager delegate to Docs, and let Docs consult Manager" specifies two directions with different access. If you only say "make these agents peers," the agent asks which directions and permissions you want before changing grants. Asking an agent to consult another agent once does not authorize a persistent peer grant.

The agent resolves names to agent IDs, checks existing grants, applies the authorized changes through `maestro-cli update-agent`, and reads back the affected rosters and Delegation Graph. Configuring relationships does not start work unless you also requested execution. Consult and Delegate are communication permissions; they do not change either agent's directory access or read-only mode.

## Where Peers Come From

Open **Edit Agent** (right-click an agent in the Left Bar, or `Cmd+K` then "Edit Agent") and go to the **Peers** tab. The same tab is in the New Agent dialog. Five sources feed a roster, and the tab has one control for each. A sixth, the [Group Lead rule](#group-leads), has no control: naming a lead is its whole configuration.

- **Add Peer** adds an **explicit row**. Pick the agent, light R and/or W, and optionally write a note.
- **All agents** is the **all-agents grant**: it covers every other agent, in any group or none, including agents you create later. Use it for an agent that coordinates the whole fleet.
- **Peers in my group** is one checkbox with its own R and W squares. It is the **group grant**: it covers every other agent in the same group.
- **Worktree family** is the **worktree grant**, the same idea for worktrees: the worktree parent, the sibling worktrees, and this agent's own worktree children.

The **note** on an explicit row is the hint the agent reads for when to reach that peer ("owns the billing schema, ask before changing a migration"). It is guidance, not a change to the access rule. Write notes the way you would brief a new teammate.

A row picks one agent from a filterable list, and each agent can have only one row. **Add Peer** is disabled when there is nobody left to add: its tooltip reads "There are no other agents yet" or "Every other agent already has a row". The trash button on a row is **Remove peer**. Two row states carry a warning under the row:

- A row for an agent that was deleted shows "Agent no longer exists" in the picker, and the warning "This agent no longer exists - the row grants nothing. Remove it or pick another agent."
- A row with neither square lit shows "No access selected - this row excludes the agent, even when a grant above covers it." See [Precedence and Exclusions](#precedence-and-exclusions).

### How peers see this agent

The Peers tab also has the field **How peers see this agent**. Here an agent describes its own specialty and when to call on it, for example "Owns API design and backend services. Consult for endpoint contracts, data models, and service debugging." The text is shared with every agent that can reach this one as a peer, including group and worktree peers. It shows in their prompt as the **Specialty** column (see [What the Agent Sees](#what-the-agent-sees)).

A note and a specialty answer different questions. The note is written on the roster of the agent that reaches out, about one peer. The specialty is written once on the peer itself, and every agent that can reach it reads the same text. Neither one changes who may reach whom.

The field is in Edit Agent and the New Agent dialog. It is not in Group Settings, because it describes one agent, not a group. From the CLI, set it with `maestro-cli update-agent <agent> --peer-description "<text>"`, and pass an empty string to clear it. `maestro-cli show agent <agent>` prints it as **Peer description**. `maestro-cli list agents -d` prints every agent's specialty under its name (`peerDescription` in `--json`), and `list agents --reachable -d` lists only the agents the calling agent may reach, each with its access. The list is for finding the right agent; it grants nothing.

### Groups and worktrees are resolved live

The group and worktree checkboxes do not copy a list of agents. They store a grant, and Maestro works out who it covers **each time the agent starts a turn**. So:

- Drag an agent into the group and every agent with the group grant can reach it on its next turn.
- Drag it out, rename it, or delete it, and the roster reshapes with no further configuration.
- A group grant covers the agent's own group only. A group nested inside another is a separate team, and neither the parent group nor a child group is reached.
- An agent that is in no group has nobody for the group grant to cover. The checkbox says so.

When more than one grant covers one peer, the peer gets the union of them, so any one granting a square grants it.

## Group Leads

A group can name one of its members its **Group Lead**: the group's gateway in your org structure. Set it in **Group Settings** (right-click a group, then "Group Settings...") on the **Peers** tab, under **Group Lead**. The lead carries a medal mark beside its name in the Left Bar, and it is drawn as a hub on the Delegation Graph.

Naming a lead is the whole configuration. There is no grant to turn on, and the **Group Lead rule** wires the lead in:

| Who                   | Reaches                                            | Access             |
| --------------------- | -------------------------------------------------- | ------------------ |
| A member of the group | Its group's lead                                   | Consult            |
| The lead              | Every member of its group                          | Consult + Delegate |
| The lead              | The lead of every group nested directly in its own | Consult + Delegate |
| The lead              | Every other group's lead                           | Consult            |

Up and across is consult only: a member or another lead asks, and the lead decides what the request deserves, including whether to hand work to anyone. Down is both: a lead hands work to its own team. Nested groups become a chain of command, and work crosses from one team to another through the leads, so no agent needs the whole fleet on its roster. The Peers tab of an agent in a led group says what the rule gives it.

Work handed to a lead goes on from there: the lead's turn runs with the lead's own peers, so it decides which member of its team takes the work. A peer that leads a group is marked "lead of" that group in the agent's peer table, and the lead itself is told that it leads.

An `@mention` of a group still reaches every member of the group. To reach only the lead, mention the lead by name.

A lead counts only while it is a member of its group. Move it out or delete it, and the group has no lead until you pick another one. Maestro never picks a member for you.

## Precedence and Exclusions

The sources are applied in this order:

1. The **Group Lead rule** adds the lead's peers described in [Group Leads](#group-leads).
2. The **group grant** adds every other agent in the agent's group.
3. The **worktree grant** adds the worktree family.
4. The **all-agents grant** adds every other agent.
5. An **explicit row** then **replaces** whatever the sources above gave that peer. It does not add to them.

Sources 2 to 4 merge with the sources above them by union. An exclusion row works on the Group Lead rule too: a row with neither square lit keeps that one agent out.

Because a row replaces rather than adds, one row can both raise and lower access:

- A group grant of **R** plus a row of **R + W** for one agent gives that agent full access and leaves the others consult only.
- A row with **neither square lit** is an **exclusion**. The group grant covers everyone else, and that one agent is left out. The Peers tab flags such a row so it is never mistaken for an empty one.

Deleting a row is different from lighting no squares. Deleting restores whatever the grants say about that agent. An exclusion keeps the agent out.

An agent is never its own peer, and a row that points at an agent that no longer exists resolves to nobody.

## What the Agent Sees

The roster is rendered into the agent's system prompt as a `## Peer Agents` section:

```markdown
## Peer Agents

| Agent    | Agent ID    | Access             | Specialty                  | Notes                  |
| -------- | ----------- | ------------------ | -------------------------- | ---------------------- |
| Frontend | `a1b2c3...` | Consult + Delegate | Owns the React web client. | Owns the checkout flow |
| Docs     | `d4e5f6...` | Delegate only      |                            |                        |
```

The **Specialty** column appears only when at least one peer has a [specialty](#how-peers-see-this-agent), and the **Notes** column only when at least one row has a note. An agent with no reachable peer gets no `## Peer Agents` section at all.

On a computer with [linked agents](./federation#link-the-agents-on-two-computers), the table also lists every agent of the linked computer, with that computer's name. They come from the link, not from this agent's Peers tab.

Below the table the prompt teaches only the commands the roster allows, so an agent whose peers are all consult only is never shown the delegate command. It also tells the agent to decide for itself, from the notes and what it knows of each peer's scope, whether a peer is the right one to reach, and to tell you which peer it reached and why.

The access column is a hard rule, like a directory permission. An agent cannot expand its own access merely to complete a task. When you ask it to configure collaboration, it can apply the access and direction you authorize.

The prompt table is a snapshot built when a turn starts. After an authorized change, the agent must read back the live roster with `maestro-cli show agent <id> --json` before using the changed access in that turn. The next turn's prompt includes the updated roster. Changing permissions does not reset the consultation budget.

## A Roster for New Agents

[Group Settings](./features#groups) has the same **Peers** tab. What you set there is the roster a **new** agent in that group starts with: explicit rows, the group grant, and the worktree grant.

Do not confuse this with the group grant itself. They answer two different questions:

|                    | The group grant (**Peers in my group**)        | A group's default roster (Group Settings)            |
| ------------------ | ---------------------------------------------- | ---------------------------------------------------- |
| Belongs to         | One agent                                      | The group                                            |
| Says               | "I may reach whoever is in my group right now" | "A new agent here starts with this roster"           |
| When it is applied | Each time the agent starts a turn              | Once, when the agent is created                      |
| After that         | Follows the group's membership                 | The agent owns its roster, and the group is not read |

So a group default of "Peers in my group: R" gives every new agent a live group grant, and that is usually the one line a team needs.

Editing a group's defaults does not change the agents already in it, unless you [publish](./features#publishing-a-save-to-existing-agents) the save. A publish **replaces** each agent's explicit rows with the group's rows. It does not merge them, and the publish dialog names that before you confirm. The **Published to** toast is the undo: click it to put back what the publish changed. The undo does not survive a restart of Maestro. A group Maestro made for a git worktree family has no Group Settings.

From the CLI, read a group's defaults with `maestro-cli group-settings <group-id>`, and set its roster with the [same flags](#from-the-cli) on `maestro-cli update-group-settings <group-id>`. Add `--publish --yes` to write the change into the agents already in the group. The CLI has no undo for a publish.

## Group Chats and Moderators Have No Peers

A [group chat](./group-chat) and its moderator have no peer roster, and the moderator's settings have no Peers tab. A group chat is already a roster: the moderator routes to the participants you mention. Peers are for the agents you work with one on one.

## The Consultation Budget

A group grant on a five-agent group makes a fully connected graph: A asks B, B asks C, C asks A. Each hop is a full agent turn, so the whole thing needs a bound.

The **consultation budget** is one number: the most consults and delegations that may be spent while working on **one of your messages**. It counts the whole chain. An agent that consults a peer who consults another peer spends two. Both consults and delegations draw on the same budget.

| Value        | Meaning                                                             |
| ------------ | ------------------------------------------------------------------- |
| `25`         | The default. Generous for a real collaboration, fatal to a runaway. |
| `0`          | Peer consults and delegations are switched off entirely.            |
| `1` to `500` | A tighter or looser bound. There is no unlimited.                   |

Change it in **Settings > Automation > Consultation Budget**, in the field **Peer consults and delegations per message**, or from the CLI:

```bash
maestro-cli settings set maxConsultationsPerTurn 10
```

The field takes a whole number from 0 to 500. A value set from the CLI is rounded down and held to that range, and a value that is not a number counts as the default, `25`.

The agent is told how much is left as each turn starts, so it can ration its consults instead of finding the ceiling by hitting it. Its prompt carries a **Budget** line that says how many of the consults and delegations this message allows are left, that all of them are spent, or that the budget is 0 and peer consults are switched off.

When the budget is spent, the next `ask` or `dispatch` is **refused by name**, so the agent knows the peer was never reached and does not mistake a refusal for an empty answer. Nothing is sent to the peer. The refusal reads one of these:

| Case                                 | Message starts with                                                                                                                                                       |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The budget is `0`                    | "Peer consults and delegations are switched off, so nothing was sent: the consultation budget is 0."                                                                      |
| The chain has spent the whole budget | "Consultation budget exhausted, so nothing was sent: the agents working on this message have spent _N_ of _N_ consults and delegations." It tells the agent not to retry. |
| Maestro could not read the count     | "Consultation budget unavailable, so nothing was sent."                                                                                                                   |

The first two end by naming the `maxConsultationsPerTurn` setting and where to change it. The third adds the reason the count could not be read.

## The Delegation Graph

A roster answers "who can this agent reach?" for one agent. The Delegation Graph answers it for all of them at once. It draws each agent as a node and each permission as an arrow, so you can see the shape of a team: who may hand work to whom, who can only ask, and who is connected to nobody. It shows configured permissions, not a history of completed delegations.

The graph reads the same three sources the Peers tab writes, and in Edit it writes to them. A change made on the graph shows in the agent's Peers tab, and a change made in the Peers tab shows on the graph. The graph stores its layout choice and node positions separately for each scope. View mode reuses the Document Graph canvas; Edit retains the relationship editor.

### Opening It

| Where             | How                                                                      | Opens on                           |
| ----------------- | ------------------------------------------------------------------------ | ---------------------------------- |
| **Quick Actions** | `Cmd+K` / `Ctrl+K`, then **Delegation Graph**                            | Every agent                        |
| **Quick Actions** | `Cmd+K` / `Ctrl+K`, then **Delegation Graph:** and a group name          | That group                         |
| **Left Bar**      | Right-click a group header, then **Delegation Graph**                    | That group                         |
| **Left Bar**      | Right-click a linked agent, then **Agent Tools > View Delegation Graph** | Its connected cluster              |
| **CLI**           | `maestro-cli open delegation-graph [--group <group-id> \| --agent <id>]` | Every agent, a group, or one agent |

The Quick Actions list has one **Delegation Graph:** entry for every group, hidden groups and worktree groups included. The CLI opens every agent or one group. It cannot open an agent's cluster; open the graph and pick the agent instead. The CLI also accepts `delegation`, `delegations`, `peer-graph`, and `peers-graph` in place of `delegation-graph`.

The graph has no keyboard shortcut by default. You can give it one in **Settings > Shortcuts** (see [Keyboard Shortcuts](./keyboard-shortcuts)).

### Scope

The first control in the toolbar picks the **scope**: **All agents**, one group, or the agent cluster you opened. The agent context-menu action appears when the agent has an incoming or outgoing peer relationship.

A group's graph draws the agents of that group, and also any agent outside the group that an arrow joins to one of them. It does not draw an arrow between two agents that are both outside the group. Switch to **All agents** to see those.

An agent's cluster follows both incoming and outgoing arrows, including indirect connections and agents in other groups. From the global view, select a linked agent and choose **Show cluster**, or double-click or right-click a node in View. While you are on a cluster, the scope list shows it as **Cluster:** and the agent's name. **Show all agents** returns to the fleet. If the cluster's anchor agent is deleted, the graph returns to all agents.

**Hide unconnected** hides agents with no incoming or outgoing arrows in the current scope, in both View and Edit. It defaults to off and remembers your choice across scopes and reopening. It changes only what is shown. Agents you add in Edit remain visible so you can connect them; switching to View hides them until they have a relationship. If every agent is hidden, turn the filter off to show them again.

### Reading the Graph

An arrow from A to B means **A may reach B**. Two arrows between a pair mean each can reach the other, and the two can carry different access. Each one is drawn as its own line, side by side. All arrows have one color. The dash and the badge tell the kinds apart:

| Line                      | Badge   | Meaning                                                             |
| ------------------------- | ------- | ------------------------------------------------------------------- |
| Dashed                    | **C**   | Consult                                                             |
| Solid                     | **D**   | Delegate                                                            |
| Solid                     | **C D** | Consult and delegate                                                |
| Any of the three, fainter |         | The arrow comes from a group or worktree grant, and no row names it |

The **width** of an arrow shows how much went that way in the last 30 days: the consults and delegations from A to B, counted together. An arrow nothing travelled is a faded hairline, so the busy arrows stand out, and the width stops growing at about 50. Widths stay the same on screen when you zoom, so you can compare them with the whole fleet in view. Select an agent to see its quiet arrows at full strength. The counts come from what the conversations keep: the questions in a consult tab, and the **Delegated to** notes `maestro-cli dispatch` leaves in the delegating agent's chat. A closed tab, or an old message dropped from a long chat, no longer counts.

**C** is consult, the **R** square of the Peers tab. **D** is delegate, the **W** square. Badges appear on the editor's arrows and in the selected-agent panel. The buttons of the graph and the CLI call an arrow an **edge**.

In Edit mode, the border of a box tells you the state of the agent:

| Border                           | State                                                                                |
| -------------------------------- | ------------------------------------------------------------------------------------ |
| Solid                            | In the scope, with at least one arrow                                                |
| Dashed, with a **No peers** line | In the scope, but it reaches nobody and nobody reaches it                            |
| Dotted and dimmed                | Outside the group, joined to it by an arrow. The box names its own group             |
| Dotted, with **No edge yet**     | Outside the group, [added by you](#adding-an-agent-to-a-groups-graph), not connected |

To learn more about one relationship or one agent:

- **Hover an arrow in Edit** to read it as a sentence ("Backend may consult Frontend"), with how much went that way ("3 consults, 1 delegation, last 30d"), the source that produced it, and the note on the row.
- **Click an agent** to highlight its relationships. A panel lists who it **can reach** and who it is **reachable by**, and has an **Open Peers tab** button that takes you to that agent's settings.
- **Legend** in the toolbar explains the lines and cluster navigation, and counts the agents, arrows, and mutual pairs on screen. In Edit it also explains node borders. The legend is open the first time, and the graph remembers whether you closed it.

### Arranging the Graph

The toolbar wraps to fit the window. Its layout menu offers **Hierarchical** (top-down rows), **Force**, **Radial**, **Mind Map**, and **Lobes**, and shows **Manual** after you drag an agent. Use arrow keys to move through the menu, Enter to apply a layout, or Escape to close it. The global view defaults to **Lobes**, which groups linked communities, including disconnected clusters. Group and agent-cluster views default to **Hierarchical**. The graph remembers a layout you choose for each scope. **Fit** brings the whole graph into view, and the minimap provides an overview.

Press **Cmd+E** / **Ctrl+E** to toggle View and Edit. In either mode, press **L** to cycle layouts, **F** to fit the graph, **S** to switch the scroll wheel between zoom and pan, and **+ / -** to increase or decrease node spacing. Hold **Shift** while scrolling to use the other scroll action. The **Scroll: Zoom** / **Scroll: Pan** button in the toolbar does the same as **S**, and the graph remembers your choice. The legend includes clickable shortcut hints. **O** opens the selected agent's Peers tab; **Space** shows its connected cluster. In View, use the arrow keys to select agents. Shortcuts leave text fields and open relationship or confirmation editors alone. Unmodified shortcuts leave selectors alone, and cycling away from Manual asks before replacing your placement.

Edit layouts keep disconnected teams in separate blocks and reserve room for the full agent cards. Mind Map and Lobes preserve their branches and communities when making room for cards. Apply a layout again to rearrange a saved graph with this spacing. Dense mutual relationships can still cross; select an agent to dim unrelated edges or show its connected cluster to reduce the graph's scope.

You can drag any agent to a new place, in either mode. The scope is then marked **Manual**, and Maestro leaves every agent where you put it. Positions are saved for each scope separately and are still there after you restart the app. Manual placement hides the algorithm's cluster outlines. **Reset layout** forgets the arrangement and returns to Lobes globally, or Hierarchical for a group or agent cluster. It asks first, and it is disabled while the scope has nothing saved.

The layouts and positions are kept in the `delegationGraphLayouts` setting, one entry per scope: `all`, `group:<group-id>`, or `agent:<agent-id>`. Read them with `maestro-cli settings get delegationGraphLayouts`, and reset one scope with `maestro-cli settings reset delegationGraphLayouts.<scope key>`. An open graph picks up the change.

Moving a box changes where an agent is drawn. It never changes who the agent can reach.

### View Mode

The graph opens in **View** every time. You can pan, zoom, move nodes, select an agent, and change the scope and the layout. You cannot start an arrow, and a click on an arrow does nothing. **Open Peers tab** opens the selected agent's settings if you want to change a relationship without entering Edit.

View is the default for a reason. The graph of a real fleet is a dense target, and a slipped drag on a surface that looks read-only would rewrite an agent's permissions with no sign that it had.

### Edit Mode

Switch the toolbar from **View** to **Edit** to change who can reach whom. The canvas gets a colored frame so the mode is visible where your pointer is, and each agent shows two dots: one at the bottom, where an arrow leaves it, and one at the top, where an arrow lands.

The mode is never saved. Close the graph and it opens in View again, so it can never open already armed. In neither mode does a key delete anything.

#### Drawing an arrow

Drag from the bottom dot of agent A to the top dot of agent B. A small editor opens where you dropped it, with the title `A -> B`. Check the direction there before you confirm.

1. Light **Consult**, **Delegate**, or both. These are the R and W squares of the Peers tab, with the same wording. A new arrow starts as consult only.
2. Optionally write the note the agent reads for when to reach this peer.
3. Press **Add edge**.

Maestro then writes one explicit row for B into **A's** roster. Nothing is written to B, and nothing is written before you confirm. **Cancel**, the close button, and `Esc` discard the arrow. A click elsewhere on the canvas does not.

The editor tells you what you need to know about the pair before you save:

- **The arrow already exists.** The editor opens with its current access and note, and the button reads **Save edge**. You are editing the arrow, not adding a second one.
- **The arrow comes from a grant.** The editor names the grant. Saving writes an explicit row for that one agent, which [overrides the grant](#precedence-and-exclusions) for it. The grant is not changed.
- **The reverse arrow exists.** The editor says so ("Employee may already consult Manager"). You are building the second half of a pair. Nothing is copied from the reverse arrow and nothing is changed for the other agent.

Two drops make no arrow, and the graph says why at the drop point:

- An agent onto itself. An agent is never its own peer.
- On a group's graph, between two agents that are both outside the group. That graph would not draw the arrow. Switch the scope to **All agents** to connect them.

#### Changing or removing an arrow

Click an arrow, on its line or on its badge, to open the same editor with a delete action. The badge also takes `Enter` and `Space`.

Removing an arrow is not always a delete, because not every arrow has a row behind it. The button is named for what it writes, and a toast says which of these happened:

| The arrow came from                               | The button reads | What is written                                             | Result                                                                                                     |
| ------------------------------------------------- | ---------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| An explicit row, and no grant covers the peer     | **Delete edge**  | The row is removed                                          | The arrow is gone                                                                                          |
| An explicit row, and a grant also covers the peer | **Delete edge**  | The row is removed                                          | The arrow **stays**, now fainter, because the grant applies again. Remove it once more to exclude the peer |
| A group or worktree grant                         | **Exclude peer** | A row with **no access** is added. The grant is not changed | The arrow is gone, and the peer stays excluded while that row exists                                       |

The third case is the one to understand. A grant produces arrows that have no row, so there is nothing to delete. Maestro writes an [exclusion](#precedence-and-exclusions) instead: "everyone in my group, except this one". If you later switch the group grant off, that row is still on the agent's Peers tab, flagged as an exclusion. Delete it there when you no longer need it.

Turning off both squares on an arrow that exists does the same thing. The button changes to **Save as excluded**, and the editor says that this keeps a row with no access and is not a delete.

#### Adding an agent to a group's graph

A group's graph leaves out every agent that no arrow joins to the group, so there is no box to draw an arrow to. In Edit, the **Add agent** control in the toolbar lists those agents under the group each one is in. Pick one and it appears on the canvas. You can also drag an agent from the Left Bar onto the canvas: the drop point reads "Drop to add" and the agent's name, or says the agent is already on this graph and selects it.

Adding an agent to the graph **does not move it into the group** and changes nothing about it. It is a way to get a box to connect to:

- Draw an arrow between it and an agent of the group, and it stays on this graph as an agent outside the group.
- With no arrow, it is gone from the graph when you close the graph or change the scope. A notice says so while it is there, with a **Take off the graph** button.

On **All agents**, every agent already has a box unless **Hide unconnected** is on. With that filter on, **Add agent** also offers hidden agents so you can connect them in Edit.

## From the CLI

Everything above has a `maestro-cli` verb, so a team can be scripted across a fleet. Agents may be given by id, a unique id prefix, or display name.

```bash
# One explicit row: r (consult), w (delegate), rw, or none (an exclusion)
maestro-cli update-agent Backend --peer Frontend:rw --peer Docs:w

# The hint the agent reads for when to reach a peer
maestro-cli update-agent Backend --peer-note "Frontend:owns the checkout flow"

# Delete a row. This is not the same as :none
maestro-cli update-agent Backend --remove-peer Docs

# The derived grants: r, w, rw, or off
maestro-cli update-agent Backend --group-peers r --worktree-peers rw

# Every other agent, now and later
maestro-cli update-agent Coordinator --all-peers r

# Group Leads: naming the lead wires it to its team and the other leads
maestro-cli update-group-settings <group-id> --lead "Isabelle Quinn"
```

| Flag                               | Does                                                                                     |
| ---------------------------------- | ---------------------------------------------------------------------------------------- |
| `--peer <agent>:<r\|w\|rw\|none>`  | Sets one explicit row. Repeatable.                                                       |
| `--peer-note <agent>:<text>`       | Sets the note on a row. Repeatable. Needs a row, and empty text clears it.               |
| `--remove-peer <agent>`            | Deletes a row, so the grants apply to that agent again. Repeatable.                      |
| `--group-peers <r\|w\|rw\|off>`    | Sets the group grant. `off` clears it.                                                   |
| `--worktree-peers <r\|w\|rw\|off>` | Sets the worktree grant. `off` clears it.                                                |
| `--all-peers <r\|w\|rw\|off>`      | Sets the all-agents grant. `off` clears it.                                              |
| `--peer-description <text>`        | Sets this agent's own [specialty](#how-peers-see-this-agent). An empty string clears it. |

These flags are a **patch**: naming one peer leaves the other rows alone. The roster flags (all but `--peer-description`) work on `update-group-settings` too, so a [group's defaults](#a-roster-for-new-agents) can be set the same way.

`create-agent` takes `--peer`, `--peer-note`, `--group-peers`, `--worktree-peers`, and `--all-peers` for the roster a new agent starts with. With `--group <group-id>`, the new agent starts from that group's defaults, its peers included, and the flags you pass override them. Add `--no-group-defaults` to create a bare agent in the group instead. `create-agent` has no `--peer-description`; set the specialty with `update-agent` after the agent exists.

An edit that cannot be applied is refused, and nothing is written. The refusal is one of these:

- "An agent cannot be its own peer."
- `Peer "<id>" is not an agent.`
- `"<id>" is both given access and removed in one edit.`
- `"<id>" has a note and is removed in one edit.`
- `"<id>" has no peer row to carry a note. Give it access in the same edit.`

The graph's gestures are these same flags. The CLI has no drawing mode and does not need one:

| On the graph                                           | From the CLI                                                 |
| ------------------------------------------------------ | ------------------------------------------------------------ |
| Draw or change an arrow from A to B                    | `update-agent A --peer B:<r\|w\|rw>`                         |
| Write or change its note                               | `update-agent A --peer-note "B:<text>"`                      |
| **Delete edge**                                        | `update-agent A --remove-peer B`                             |
| **Exclude peer** or **Save as excluded**               | `update-agent A --peer B:none`                               |
| Open the graph, on every agent, one group or one agent | `open delegation-graph [--group <group-id> \| --agent <id>]` |
| Pick a group's Group Lead (Group Settings)             | `update-group-settings <group-id> --lead <agent\|none>`      |

To answer "who can this agent reach?" without opening a modal, read it back:

```bash
maestro-cli show agent Backend
maestro-cli show agent Backend --json
```

The output lists the configured rows (with their notes), the two grants and whether each is on, and then the **resolved roster**, with each entry labeled `explicit`, `group`, or `worktree` for the source that produced it. The configured rows and the resolved roster are different lists on purpose: an exclusion removes an agent the group grant would have added, and a row for a deleted agent adds nobody.

To read every roster at once, as the graph the canvas draws:

```bash
maestro-cli delegation graph
maestro-cli delegation graph --group <group-id>
maestro-cli delegation graph --json
```

It prints one block per agent, with the arrows that leave it and the agents that reach it. It needs no running app and writes nothing. See [Reading the Delegation Graph](./cli#reading-the-delegation-graph-delegation-graph) for the format.

## Related

- [Cross-Agent Mentions](./cross-agent-mentions) - the consult you type yourself, and the `maestro-cli ask` verb agents use
- [Agent Collaboration](./agent-collaboration) - how mentions and group chats compare
- [Group Chat](./group-chat) - a moderator that routes between agents on your behalf
- [Groups](./features#groups) - Group Settings, the defaults a new agent starts with, and publishing them
- [Git Worktrees](./git-worktrees) - the worktree family a worktree grant covers
- [CLI Reference](./cli-reference) - the full flag list for `update-agent`, `show agent`, and `delegation graph`
- [Keyboard Shortcuts](./keyboard-shortcuts#delegation-graph) - the keys inside the Delegation Graph, and how to give it a chord
