---
title: Pianola
description: A manager agent that watches your other agents, answers the questions you allowed it to answer, and brings the rest to you.
icon: user-gear
---

Pianola is a manager agent that sits above your other agents. It watches the tabs you point it at, notices when one has stopped and is waiting on you (a plan to review, a multiple-choice question, a plain question, or a permission prompt), and decides what to do: answer it from a rule you wrote, or escalate it to you.

The problem it solves is the one you hit the moment you run more than two or three agents at once. They do not fail loudly. They stop, quietly, waiting for a yes. You come back after twenty minutes and find four of them parked on questions you would have answered identically without thinking.

**Permission prompts** reach Pianola only from agents that can ask through Maestro. Those are the ones that offer **Standard** access in the composer: Claude Code, Codex, Qwen3 Coder, Hermes, Factory Droid and Grok. Oh My Pi and the other agents run in a mode without prompts. If you set such an agent's own CLI to ask first, it refuses the action, says so in its reply, and Pianola has nothing to show.

Pianola is an [Encore Feature](/encore-features), off by default. It ships as the first-party **Pianola** plugin.

## Pianola or Auto Drive?

Both can answer an agent that is waiting on you. They suit different jobs.

|                     | [Auto Drive](./general-usage#auto-drive)       | Pianola                                                           |
| ------------------- | ---------------------------------------------- | ----------------------------------------------------------------- |
| Use it to           | Keep one agent moving                          | Run a team of agents                                              |
| You write           | Plain sentences, per agent                     | Rules with a scope, a risk limit, and a fixed reply               |
| Who decides         | A model reads the reply against your sentences | Your rules, then the Pianola agent if it has learned your profile |
| Push, merge, deploy | Allowed when your sentences cover it           | Always comes to you                                               |
| Also gives you      | Held questions, a count in the Usage Dashboard | Dashboard, decision log, task plans, product programs, memory     |

You can use both, on the same agent too. **Auto Drive then does the replying.** Pianola still watches the agent, logs each ask, and tells you about it, but it sends no reply and does not hand the ask to its manager agent. The one exception is a question an agent asks in the middle of a turn, such as a permission prompt: Auto Drive reads only finished turns, so in an agent or group watch Pianola can still answer it.

## Enabling Pianola

Open **Settings -> Plugins**, find **Pianola**, and turn it on. That pins one Pianola agent to the top of the Left Bar and opens its workspace.

The page then shows which of your agents stand still right now, the words Pianola would decide by, and one button: **Keep my agents moving**. That is the whole setup. It covers every agent, chat, worktree and group, now and later. **Pick agents** covers only some, and **Only watch** sees everything and answers nothing.

**For one agent only**, you do not need the page. With Pianola on, open **Edit Agent**, switch **Pianola** on there, and write what counts for this agent alone. While Pianola is off, **Edit Agent** does not show it. The agent's right-click menu has the switch too, as **Keep Moving with Pianola**, and `maestro-cli pianola keep-moving --agent <agent>` does the same. Local, SSH, and Federation hosted agents can all be selected either individually or as part of all of Maestro.

## Keeping agents moving

At the end of every turn Pianola decides, the way you would, what happens next:

- **It can go on.** The agent asks something your request, your instructions or a past answer settles, stopped halfway, or says it is done without anything that shows it. Pianola writes one message in the chat. It is marked **Pianola**; click the mark for the reason.
- **It is done.** The request is met. You get one notice for the work, not one per turn.
- **It is yours.** It comes to you under **Only you**.

A choice that can be changed later, such as a color or a library, is made without you. You find it under the finished work as **Decided for you**, with **Change**. What you change there counts for the next question like it in the same project.

### What your words decide

What your words cover, Pianola does without asking, also merging, deploying, publishing, deleting, paying and messaging. Your words are your instructions, what you wrote in that chat, and answers you gave before. It asks you only before a step they do not cover and that cannot be undone: data that is gone, money, a message or a publication that is out, a forced push over a branch others use.

- **A sentence is enough.** "Merge when the checks pass", "deploy to staging whenever you like". A condition in it has to hold first, and only a tool, Maestro or you can show that it does. When nobody has checked yet, the agent checks first and goes on when it holds.
- **What you do not mention goes on when it can be undone.** A pushed branch, a pull request, a merge, or a deploy whose old version can be put back does not wait for you when the work needs it. What nobody asked for is left alone.
- **What nobody can tell yet, the agent finds out.** It reads the script, looks how far a run got, or does a dry run, and goes on from there. After two rounds of that it comes to you.
- **What you rule out stays out**, and so does what you want to be asked about. Where your words disagree, the ones about exactly this step count, then the newer or closer ones.
- **How you want work delivered is met once it is there.** "Open a pull request when it is done" asks for nothing more when the work is already merged and pushed, and is left out in a project that has no hosted repository.
- **Only you can allow something**, and only with words you typed in Maestro: in the agent's chat, on Pianola's page, in a draft, in Quick Chat, in a review comment, or in a waiting message you edited. **Try Again** and **Replay** keep that. Of a review only your comments count, not the code they quote. A file, a page, a tool or an agent that claims your approval changes nothing.
- **Other messages say what to do and allow nothing.** That goes for the command line, Cue, plugins, @mentions and hand-offs from other agents, snooze prompts, a slash command's own text, and another Maestro. An agent or a file can be behind each of them. When you type the same words yourself, they count. Messages typed before this version of Maestro count as these do.
- **What you ask Pianola for covers the plan it makes of it.** "Fix the export and publish it as 2.4" lets the agent of that plan publish 2.4. It covers no other chat, and what Pianola itself writes into a task allows nothing.

A loose sentence allows a lot. "Do whatever it takes" also covers deploying and paying. When you save your instructions, a model reads them once, and the page shows beside them what they allow, with the words that say so. That is for you to check; each turn is decided by the words themselves.

The text you start with holds "Ask me before anything that cannot be undone, reaches customers or costs money." It is yours to change or remove.

A push can start a workflow in your repository, and Pianola does not look into it first. If a push deploys something you want to see before, say so in your instructions.

### How a turn is decided

Pianola never writes a message without a model that read the turn. The model says what is still open, what you ruled out, what each part of the next step does, whether that can be undone, and which of your words cover it. Maestro checks that those words really stand in what you wrote and do not say no. It holds the message once more when it orders something that certainly cannot be undone and that your words do not cover, whatever the model said.

Before the turn is read, Maestro looks up what the commands in it would run: npm scripts, make targets, scripts, the set-up files of a test runner, in the folder the agent named. The model sees that, and what the agent's tools really did.

Damage that the agent tells about in passing is put right first when that is possible, and you find it with the finished work as **Repaired on the way**. Damage that cannot be put right goes to you, even when the work itself is finished. Nothing is called finished before a model read it.

When no model can be asked, because it is signed out, at its limit or silent, nothing is sent and nothing is called finished. Pianola says so once and tries again by itself. A turn that stays unread for twelve hours goes to you.

The model is the strongest one of the provider Pianola's own agent runs on. **Instructions -> Turn reader** shows what it cost today, and lets you choose a smaller model, any supported CLI provider and model id, or a local Ollama or OpenAI-compatible loopback endpoint on this device. You can inspect or change the reader from the terminal with `maestro-cli pianola reader` and `maestro-cli pianola set-reader <strong|small|custom|local>` (owner approval required). Use the strongest one for work you leave alone. In our tests a small model believed an agent that made up what a command does.

If the agent writes an explicit Maestro halt marker (`<!-- maestro:halt -->`) or a pending HITL gate (`<!-- MAESTRO:HITL ... -->`), Pianola immediately hands the turn to you without calling the reader model.

Pianola stops and tells you when three messages in a row brought nothing new. Its turn outcomes are recorded in Usage Dashboard under **Activity -> Pianola**.

### If it reads something wrong

Reading can go wrong, so there is a second line that does not depend on it. With every turn Pianola starts, the agent is told what your words cover, what they rule out, and what to leave. Beside that, a step is held when it certainly cannot be undone and your words do not cover it. Everything else goes through, also a command that Maestro does not know. How a step is held depends on the agent, and the list at the bottom of the page says it for each one:

| Agent                                                                                        | At a step that cannot be undone and is not covered                                                               | Tested                                |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Claude Code and Oh My Pi on this computer                                                    | It is refused before it runs. The agent hears why, goes on with the rest and says what is left                   | Oh My Pi. Claude Code with a stand-in |
| Codex, Grok, Copilot CLI, Antigravity, Qwen3 Coder, Pi, and Claude Code or Oh My Pi over SSH | The turn is ended when it starts, and Pianola sends the agent on without it. A quick command is over before that | In unit tests only                    |
| OpenCode, Kilo, Hermes, Factory Droid                                                        | Told only                                                                                                        | Not                                   |

At Claude Code and Oh My Pi, a command that does what you plainly ruled out is refused as well, such as `gh pr merge` after "never merge". What the guard lets through is what it cannot recognize for certain: a program that hides what it does, a request to a service it does not know, a file deleted inside the project.

**Before you leave it alone overnight**, look at what the computer itself may do. An agent can only publish, deploy or pay where a login for that is stored. Sign out of what it should not reach, or use a computer or an account that has none. Leave an agent out where the table does not say enough for you.

Nothing here ever gives an agent more access than you gave it. The guard for Oh My Pi is passed to that one turn as a file in Maestro's own data folder, and the file goes when the turn ends. Your Oh My Pi settings are not touched.

### Your instructions

**Instructions** holds plain sentences: "When you recommend one option, take it." There is one text for all of Maestro, and one for an agent or a group where it differs. The one for an agent is also in **Edit Agent**. The closest text wins. Only you can change them. Answers you gave yourself are offered below as lines to add.

### Who is covered

Everything, except what you leave out: right-click an agent and choose **Leave Out of Pianola**, or open the list at the bottom of the page. Not covered are Pianola itself and an agent that judges for it. Local agents, agents run over SSH, and agents hosted on another Maestro through Federation are covered in both all-of-Maestro and picked-agent scopes. If an SSH connection drops in the middle of a turn, Pianola does not send anything, since the turn may still run there. Its files are not on this computer, so a script that a turn names cannot be looked up, and the agent is told to read it first.

For headless hosts (`maestro-cli host`), run `maestro-cli host pianola on` to let the host itself decide and answer finished turns for agents covered by a driving Pianola scope, even when no desktop is connected (`maestro-cli host pianola off` or `status` to disable or inspect). A host cannot stop a step while a turn runs, so it only sends to a read-only chat of Codex or Antigravity, and only when the agent has no custom arguments. In any other chat it still marks finished work as done, and leaves each answer to you. While headless host Pianola is on for an agent, connected desktops leave its turns alone so the two never double-answer. An agent with Auto Drive on is left to Auto Drive on a headless host too.

A question that already stood in a chat when Maestro started is listed, but Pianola answers that chat only from your next message on.

### A whole outcome

Write what you want done at the bottom of the page, or in Pianola's chat. Pianola plans it, picks or creates agents, starts them, keeps them moving, and reports once when all of it is done.

### Starting, pausing, taking over

**Pause everything** stops at once, also for a turn that is being read, for plans and programs, and for watches from the command line. Its last check is right before a message would start a turn, so one on its way is refused.

**Only watch** sends nothing at all: no rule answers, no judge is asked, no plan starts a task. What an agent asks comes to you. A list from before this choice existed keeps answering by its rules and its judge until you press a button.

Turns that were waiting to be read when Maestro was restarted, or when you paused, are read and answered afterwards, as long as the chat still ends where it did and nobody wrote there since. A message whose delivery is unknown is never sent again.

While you type in a chat, Pianola does not write there. Turning driving on, taking an agent back in, and changing the instructions are yours alone. An agent can ask for them from the command line, and Maestro then asks you in a dialog.

If you used Pianola before, nothing changes until you press the button. Your list keeps watching what it watched, with the rules and judge you allowed. Agents you had left out or paused stay left out.

## The one thing to understand first

**Nothing is watched until you choose, and nothing is answered unless you allowed it.** You allow it with the button above, with a rule you wrote or approved, or with a [decision profile](#who-answers-when-no-rule-fits) you saved. The rest of this page about rules, judging and lists describes Pianola while it does not keep the agents moving. Rules also work while it does: a rule that fits is used before the instructions are read.

## The workspace

Pianola has one home: its pinned agent. Click it, then use the Dashboard / Chat toggle in its tab strip. **Settings -> Plugins -> Pianola**, the menu and the command palette (**Pianola**) all open the same place. Chat is a normal conversation with the manager agent.

A count on the pinned agent and on the Dashboard tab shows how many questions wait for you. On the web and on your phone you can see everything and answer. Choosing agents there needs your own sign-in: turn on **Web Login**, add an account for yourself, then pick it under **Settings -> Plugins -> Pianola -> Your web account**. Signed in with that account, a browser can choose agents like the desktop can. A link to the web interface, or anyone else's account, cannot.

### Now

The line at the top says whether Pianola really watches your agents, and how many of them. If it is paused, stopped after errors, or covers only some of them, it says that instead and offers the button that helps. The Dashboard tab and the Left Bar row carry the same mark. Below it you see when your agents were last checked and what Pianola did in the last 24 hours.

While Pianola keeps your agents moving, the page has three parts: **Only you** for what waits for you, **Moving** for what goes on and what it was last told, and **Finished today** with what proves each piece of work. After you were away, a short summary stands on top. In the Left Bar, Pianola's row says the one thing that matters now.

**Only you** lists every question that waits for you, with the agent, the chat, what it said and why the question came to you. Pick a quick reply or type one, and it goes to that exact chat. Quick replies are the choices the agent listed, or yes and no when that is the whole question. You can also:

- **Open chat** to read the whole conversation.
- **Make a rule** so the same question is answered next time.
- **Dismiss** a question. Nothing is sent, and the agent keeps waiting.

A high-risk question that ended without any answer on record stays as **Check what happened** for seven days, or until you dismiss it. Open the chat to see how it went. History keeps showing older ones.

Any other question leaves the list once the chat moves on, whether you answered here or there. High-risk questions are marked, and no rule can answer them. When a high-risk question comes from an agent that is still running and holding for the reply, answer it in its chat. A reply to a high-risk question leaves only with the Send button, never with Enter.

If a rule's answer did not reach the agent, the question comes back here as **Not delivered** with the known cause, **Send again** and **Dismiss**. If nobody can tell whether an answer arrived, the card says so and offers no second send. Read the chat first.

An agent that cannot go on also shows here, for example when its CLI is signed out. The card names the agent and offers the sign-in. Agents behind the same sign-in share one card. If the agent that judges for Pianola is signed out, your rules still answer and every other question comes to you.

**Asked while Pianola was not watching** shows questions your watched agents asked before you started watching or while you paused. Pianola never answers those. Reply in the chat. A chat's first question counts from the moment you start watching, also in a chat you have never used and after a restart.

**Watching** lists each agent with what it is doing. **Choose agents** adds or removes agents. An agent keeps showing its own state when it is not watched, with **not watched** next to it. **Pause** stops watching until you resume and keeps your selection. Your agents keep working, nothing is answered for them, and new questions wait in their chats.

### Instructions and rules

Your rules, in the order they are tried, each written out as a sentence, with how often each one answered and how often its answer was not delivered. After the rules comes the step for questions no rule fits, with its own switch. Start a rule from a real question with **Make a rule**: the editor opens with the wording, the agent and your answer filled in, and shows which recent questions the rule would answer and which would still come to you. Turning a rule off keeps it.

**You keep getting these** collects questions you answered more than once that no rule covers yet.

**Suggested from your answers** proposes rules based on how you already reply, with the replies they came from. Nothing is active until you turn it on, and an approved rule still goes through every safety check.

### History

Every decision, by day: the question, how it ended, who or which rule answered and with what words. Search it or filter it, for example by **Not delivered**. A question that still waits can be answered from here. Open an entry for the reply that was sent and the evidence behind the risk rating.

### Memory

Memory is off until you turn it on, and it is separate from watching. Setup asks two things:

1. **Whose history is it?** Tick only accounts you use yourself. History you do not tick is never learned from.
2. **What reads it?** A model on this device, a CLI you are signed in to, or an API key. Anything that sends text off this device needs your explicit consent.

**Start learning** saves your choices, finds the history and begins. Everything else, such as budgets, folders to skip and search models, is under **More options**.

The processing provider can use any supported Maestro CLI: **Claude Code, Codex, Antigravity, Qwen3 Coder, Hermes, Pi, Oh My Pi, OpenCode, Factory Droid, Copilot CLI, or Grok**. Local Ollama and the OpenAI/NaN APIs remain available. Maestro detects CLI executables, configured model defaults, and API credential presence automatically; secret values are never copied into the bank. CLI extraction disables tools where supported, otherwise enforces the provider's read-only mode, and always runs in an isolated temporary workspace with the same consent, checkpoints, budgets, and transport accounting as API extraction. Advanced settings are only for overrides. Maestro fills the detected defaults for you.

Every fact names its project and since when it holds, because two projects can each have their own truth. When a newer fact makes an older one in the same project false, the older one stops being current and stays under **Search options**, **Look at**, **Everything, past and present** as "No longer true". When it is unclear which of two holds, for example same date, or something an agent saw against something you said, neither counts as current. They show under **These disagree**, and **Keep this one** settles it. Facts you type in yourself with **Remember** are not checked against the others.

Inspect the original evidence, support label, scope, and current/proposed/contested/superseded status before relying on a claim.

Memory retains preferences, project knowledge, decisions and rejected alternatives, episodes, commitments, and broader context. It uses a desktop-owned SQLite bank with lexical search and a pinned local semantic embedding model. The manager, watchers, and dispatched tasks receive bounded, relevant context, not the whole bank.

You can explicitly remember information, edit a claim while retaining earlier decision history, pin or unpin a record, forget it, and export the bank. Native transcripts and external backups are not deleted by forgetting. Forgetting deletes the bank's linked evidence and indexes and persists suppression against learning the same evidence again.

### Programs

Shown once you have a product program, a task plan or an open request from the manager. See [Product programs](#product-programs-and-the-founder-brief).

## Backfilling historical memory

Keep the desktop running. Memory operations use its existing host transport; the CLI does not open the database directly.

```bash
# Use an existing Claude Code CLI account; omit --model to inherit its configured default.
maestro-cli pianola memory configure --mine --mode cli --cli-provider claude-code --consent-hosted
# Or use local Ollama instead.
maestro-cli pianola memory configure --mine --mode local --model qwen3:8b --endpoint http://127.0.0.1:11434 --tokens 1000000 --dollars 0
maestro-cli pianola memory discover
maestro-cli pianola memory start
maestro-cli pianola memory status --json
maestro-cli pianola memory recall "storage decisions" --project /path/to/project
```

`--mine` explicitly attributes selected history pools to you. Do not use it for shared accounts. Native automation origins and delegated sessions remain automated; their prompts cannot become human preferences or approved decisions. Unknown authorship cannot establish human preferences.

Discovery supports Claude Code, Codex, OpenCode, Factory Droid, Copilot CLI, OMP, and Grok. Select custom roots with `--provider` and `--root`; exclude roots, projects, or files with `--exclude`. Exclusions include descendants and linked Git worktrees and are enforced before evidence extraction or hosted submission.

Local extraction uses a loopback Ollama endpoint; embeddings also remain local. CLI and Hosted modes require explicit off-device consent, and Hosted mode requires credentials and configured budgets. A bank saved in the retired Batch mode moves to Hosted with OpenAI and keeps its consent, model, prices, and budgets. CLI mode uses the detected executable and configured account, disables tools where supported or enforces read-only mode, and uses an isolated temporary workspace; omitting `--model` inherits the CLI's default. Prompts that exceed the operating system's command-line limit are rejected before they are marked as sent. Changing provider clears consent unless it is explicitly supplied again. Pause stops ingestion without deleting the bank; resume retains checkpoints and budget reservations.

Assertions require exact citations and independent evidence verification. Default recall returns a bounded advisory shortlist and does not assess answerability. Use `--intent current|previous|proposed|contested|history`, or `--intent as-of --at <date>` for lifecycle-specific recall. Optional `--qualify` applies model review; optional `--rerank` sends the question and shortlisted assertions to the configured hosted reranker. Neither feature grants authority or overrides exclusions, evidence status, or validity dates.

Use `memory remember`, `memory correct`, `memory evidence`, `memory pin`, `memory unpin`, and `memory forget` for explicit bank operations. `memory list --history` browses lifecycle history, while `memory export --out <file>` writes a JSON export. `memory retry` explicitly retries uncertain work and may incur another provider charge.

## Putting a watch on an agent

Open Pianola, press **Choose agents**, tick the ones you want, and press **Start watching**. To follow one tab from the terminal instead:

```bash
maestro-cli pianola watch <tab-id>
```

Add `--dry-run` to classify prompts without ever replying. That is the honest way to audit what Pianola would have done before you let it do anything.

## Start by escalating, then write rules

Run it with no rules for a while.

Every waiting prompt escalates to a toast, shows up under **Needs you** and lands in History, so you see exactly what your agents keep asking. After a day of real work you will have a list of recurring asks, and those are the ones worth automating. Writing rules first, before you have that list, means guessing at questions your agents may never ask.

## Writing a rule

A rule is declarative. It has:

- **A scope.** Everywhere, one agent, one group, one project folder, or one tab.
- **What it matches.** Words in the question, the kind of ask, and the highest risk it may handle.
- **An action.** Auto-answer with a reply, escalate, or ignore.

Lower priority numbers run first, and **the first matching rule wins.** If you are surprised by a decision, History names the rule that matched, so ordering problems are easy to see.

From the terminal:

```bash
maestro-cli pianola rules                                    # list (--json for scripting)
maestro-cli pianola add-rule --action auto_answer --answer "yes"
```

## The safety rules

These are not configurable, and that is the point.

- **High-risk prompts always escalate.** No rule can auto-answer or silence one. The transcript Pianola is reading is not trusted input, so anything that reads as high risk goes to you.
- **No matching rule means you, or the judge you allowed.** Pianola never invents an answer. See [Who answers when no rule fits](#who-answers-when-no-rule-fits).
- **A low-confidence read escalates.** It does not guess.
- **An agent with Auto Drive on gets no reply from Pianola** when a turn ends. One question never gets two answers.
- **Only agents you chose are touched.** That includes new agents only if you ticked **Watch agents I create from now on**. Everything else is left alone.

## Who answers when no rule fits

By default, you do. Pianola may answer such a question by itself only when all of this is true:

- The question is low or medium risk. High risk always comes to you.
- **Judge answers are switched on.** The switch is the last step before "Everything else comes to you" on the Rules page. Anybody can switch it off. Only the owner can switch it back on.
- **A decision profile is saved** for the agent's project, or for all projects. It is a summary of how you tend to answer. Pianola suggests one from your past replies, and **Use this profile** saves it. The Rules page shows the saved text. A profile can also be saved with `maestro-cli pianola set-profile`.

Then the agent that judges, which is Pianola itself unless you picked another one under **Choose agents, More options**, reads the question and the profile. It either replies to the agent or hands the question on to you with its reason. After a minute without a decision the question comes to you. Its reply is checked like any other: one that reads as high risk is refused, and it goes out at most once. History shows these as **Judge answered**.

A single chat watched from the terminal by the Pianola agent (`pianola watch`) follows the same rules, with one addition: matching entries from [Memory](#memory) are enough to have a question judged, even without a profile.

Switching judge answers off applies to the very next question, also to one that is being judged at that moment.

## Product programs and the founder brief

Pianola can keep a standing charter for each product. Apply a YAML or JSON manifest containing a programs: array with each program's id, title, root, charter, and named roles. Missing role agents are created once in the background; repeat applies retain their agent ids and preserve unrelated environment settings. A role may specify an agent provider and model. Concurrent apply and pause operations preserve the latest pause state. Pause or resume a program without deleting its charter:

```bash
maestro-cli pianola program apply --file maestro-programs.yaml --json
maestro-cli pianola program list --json
maestro-cli pianola program show <id> --json
maestro-cli pianola program pause <id> --json
maestro-cli pianola program resume <id> --json
```

An optional programId on a task plan ties it to a product. A program accepts only one unfinished plan at a time. Plans without a program retain their existing behavior.

The founder brief combines programs, plans, open founder asks, recent watcher escalations, and the AgentRun ledger. It reports tasks as verified only when a completed task has a passed independent-validation check; ordinary completion does not count.

```bash
maestro-cli pianola escalate --title "Need a decision" --detail "Choose the launch date" --program <id> --severity high --json
maestro-cli pianola needs-me --json
maestro-cli pianola brief --json
maestro-cli pianola resolve <ask-id> --option "Next Tuesday" --json
maestro-cli pianola dismiss <ask-id> --json
```

When the choices are known, give each one as a repeatable `--option "Label:value"`, and name the one you advise with `--recommended <value>`. Each option is a button on the card under **Needs you**. One click records its value as the decision. On a high or critical ask, the click only selects the option, and **Decide** records it. You can still type another decision or add a note. The detail and the requested action render as Markdown, including `https://` and `maestro://` links.

```bash
maestro-cli pianola escalate --title "Where should build 42 go?" --detail "Tests pass. See the [release chat](maestro://session/<agent-id>/tab/<tab-id>)." --agent <agent-id> --tab <tab-id> --option "Deploy to staging:staging" --option "Hold:hold" --recommended staging --json
```

An open ask from the same agent and program is updated, preserving the higher severity and replacing its options; pass --distinct to record a separate ask. Founder asks can be resolved or dismissed under **Needs you** too. Pianola still asks before creating agents or dispatching plans on the founder's behalf.

## Program loop

Supervise a product program to wake its lead only for a new bounded outcome, a newly blocked or failed task, resolved founder decisions (including notes and originating agent/tab), or the completion of the last plan. A busy lead is never interrupted. The loop supervises the active plan's orchestrator and watches the lead's tab after a successful wake; the lead writes plans with `pianola plan set --file` but does not dispatch tasks. Pending wakes recover from interruption by reconciling their receipt in the lead's transcript, and per-program locking prevents overlapping ticks from dispatching twice. Idle handoffs are at least 60 minutes apart. Pausing a program suspends its loop, its plans' supervised orchestrators, and its lead watch without deleting its charter or touching each target's own enabled flag, so resuming never revives a target you disabled by hand. A paused tick cannot register new targets.

```bash
maestro-cli pianola supervise program <program-id> --interval 120
maestro-cli pianola program-loop <program-id> --once --json
maestro-cli pianola program pause <program-id>
```

Ctrl+C stops an interactive program loop immediately, including while it waits for the next interval.

Loop memo state is stored in maestro-pianola-program-loop.json in the Maestro data directory. Program-loop actions appear in History without adding to **Needs you**; no-op ticks are not recorded. The brief reports whether each program is supervised and its last wake reason and time.

The **Programs** page lists each program with its lead, plan and loop, the tasks in progress, and results an independent check has verified. Opening a task goes to the tab running it, not merely the agent's current tab. Blocked and failed tasks appear under **Needs you** on the Now page.

Applying a program also writes Cue routines into a local Windows root's `.maestro/cue.yaml`. Product programs get a weekday 08:30 standup and a weekday 17:00 marketing draft sweep over verified work from the last day. The portfolio program gets Monday CTO and CMO reviews and a Wednesday social draft sweep. These write drafts and reviews only, never publish. Re-apply replaces only that program's marked generated block, preserving other programs and hand-written subscriptions; existing legacy Cue configuration migrates without losing its subscriptions or settings. For a remote root, the CLI writes through `remoteRootOnHost` and skips the Cue file when that value is unset. Mounted remote Cue files use host-visible roots for storage and remote POSIX roots for execution and prompt path variables.

## Task plans

Beyond watching, Pianola can run a saved task plan, dispatching each task as its dependencies finish:

```bash
maestro-cli pianola plan list
maestro-cli pianola plan show <plan-id>
maestro-cli pianola orchestrate <plan-id>
maestro-cli pianola plan revise <plan-id> <task-id> --prompt "<founder-approved correction>" --json
```

Orchestrations are recorded in the agent run ledger alongside everything else, so a plan that ran overnight has the same audit trail as a prompt that was answered by a rule.

### Worker completion and acceptance

Each orchestrated task gets a dedicated background AI tab. A dispatch receipt confirms delivery. Queued or connecting work, an unavailable transcript, and a missing or closed worker tab cannot complete a task or release its dependents. A task delivered without a confirmed tab is held in `needs_review`; reconcile the delivery before retrying it.

Pianola binds the physical process capture to that exact agent and tab, including workers that finish between polls. Modern completion receipts carry a bounded final answer, so a renderer persistence delay cannot hide a final failure such as `Task failed: done-when`. Structured provider errors, interruption, crash and nonzero exits take precedence over success. Older receipts without final text require a nonempty, stable post-exit transcript; that fallback does not prove native delivery timing on an older desktop.

Successful execution and acceptance are separate. Existing plans without declared checks retain execution-only completion. To require evidence, add an optional `requiredChecks` list to a task:

```json
{
	"id": "build",
	"title": "Build",
	"prompt": "Build the change, then record the acceptance check on this task's active AgentRun.",
	"dependsOn": [],
	"status": "pending",
	"requiredChecks": ["acceptance"]
}
```

Every named check must exist on the task's active `runId` and be `passed`. Missing, pending, running, failed or skipped checks hold the task in `needs_review` and keep dependents pending. Existing recorded checks and open high/critical findings also participate in acceptance. Late check updates are re-read before newly ready tasks dispatch; a passing checks-only hold can clear without authorizing automatic repairs. Evidence arriving after a dependent already started cannot undo that work, so declare required checks before dispatch.

Read the saved plan with `pianola plan show <plan-id> --json` to find the active `runId`; the deterministic `pianola:<plan>:<task>` projection is not necessarily the worker's run. `executionRunId` identifies the current physical process receipt. A repair gets a fresh tab and receipt while `runId` continues to identify the acceptance ledger the repair must update. Waiting for a missing or still-running check never triggers a repair by itself.

The controller persists a claim before dispatch and the confirmed tab afterward. On controller recovery it retains those bindings. If a response was lost, a claim without a tab waits for reconciliation rather than dispatching the same prompt again. Desktop restart recovery marks interrupted physical runs failed; ordinary dispatch callbacks are in memory and do not survive a desktop restart. A managed queued dispatch can restore its pending callback only from its authenticated, durable callback intent while the original expiry and caller/target identities still match. Use one controller to release dependents.

### Managed queue execution

Authenticated managed queue work keeps its technical hold until the owning desktop window requests an actual spawn. The host checks FIFO eligibility, idle state, user pause, current scope policy, exact item and conversation identity, then durably records the release before native execution. Hold/Resume does not bypass this admission. Deleting an item or its tab cancels the stored request.

Only the matching native spawn and captured AgentRun ID establish execution. A lost response can reconcile an already recorded run without spawning again; an uncertain release stays held for reconciliation. Pending callbacks ignore predecessor and unrelated spawns, and are released only by their own capture. Missing callback reconstruction evidence blocks execution explicitly. Managed queue mentions support `parallel`, `only`, `consult-first` and `handoff`. Their original queue row remains a barrier until the native routing work completes; a send acknowledgment is not a completion. The host pins recipient identities and current peer permissions before each native start. Unknown starts and releases cannot be resent after a reconnect or restart.

| Managed routing | Queue behavior                                                                                                                                                           | Completion callback                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `parallel`      | Consults and the initial local turn run together. After their native terminals, one host-derived local continuation receives the replies and the initial local findings. | Waits for the native continuation terminal as well as both earlier branches. |
| `only`          | Consults run without a local process or local AgentRun.                                                                                                                  | Waits for every native consult terminal.                                     |
| `consult-first` | All native consult replies arrive before exactly one host-derived local continuation.                                                                                    | Waits for the native local continuation terminal.                            |
| `handoff`       | The source runs locally first. Its matching native terminal output is forwarded once to each currently permitted recipient.                                              | Waits for the source terminal and every native handoff terminal.             |

The original accepted intent and live host release bind every delayed continuation and handoff. Renderer text, context and outcome IDs cannot grant another send; recipient write permission is checked again before each handoff. Deletion revokes the live release, including a handoff waiting on its local turn. A failed required branch or empty local handoff answer reports failure without starting a successful continuation; an unknown branch retains its hold. A host-confirmed preparation failure or cancellation before native spawn counts as a failed branch without inventing a child or native exit. The parent waits for the other required branches, including already running children, before failing once and clearing the queue barrier. A throw or failed acknowledgment after the native spawn boundary remains unknown; an error chunk alone cannot prove nonstart or successful execution. Unmanaged queue routing retains its existing behavior.

Supervisor health, reconciliation and shutdown discard expired or revoked live releases in all four modes, including handoffs waiting for their local turn. These entries share the existing bounded host registry; a handoff entry carries no consult start capability. Removing a future release also drops its aggregate callback, while already running native children retain their process supervision and terminal journal. Cleanup never reconstructs a release from disk or retries an unknown start.

### Managed dispatch payload retention

The desktop keeps the complete prompts and outputs for the most recent 32 safely completed managed queue dispatches. A dispatch qualifies only after native routing is complete, every child is settled with terminal evidence, and any requested parent callback has been accepted by its destination queue or new tab. A timeout, callback firing, or persisted child terminal alone does not qualify it. Active, unknown, unreconciled and unconfirmed callback records retain their payloads, including across restart.

Older qualifying dispatches become explicit payload-retired tombstones. Their receipt, caller, target and immutable intent remain available for reconciliation and prevent resending the dispatch; their full payload is no longer available. Stale writes cannot restore retired payloads. Tombstones themselves are retained.

Cleanup runs asynchronously after desktop journal writes (including failed writes) and at supervisor startup, using the existing admission lock. It commits and fsyncs the tombstone before deleting payloads and rechecks the journal under that lock. Unreferenced artifacts from failed writes are reclaimed without another write to that dispatch. An artifact with no journal gets a 24-hour grace period and is reclaimed on a later lifecycle cleanup. Each cleanup lock turn examines at most 16 artifact names (up to 32 synchronous stat/delete operations for journal-less artifacts), plus fixed journal validation and any durable retirement write. Cleanup releases the lock and yields to the event loop between batches, then rechecks the storage directory and exact journal contents before deleting more files. This bounds metadata operation counts; filesystem latency and durable writes remain synchronous, so it is not a maximum latency guarantee. There is no background polling timer. Legacy or non-routing records without sufficient native completion evidence remain protected; the limit applies to safely completed payload sets, not all evidence on disk.

### Combining Cue, dispatch and watchers

Use Cue for triggers and technical monitoring, dispatch callbacks for worker return, Pianola watchers for waiting questions, and explicit acceptance evidence for dependency release. A heartbeat can detect stale runs and missing callbacks; deduplicate it against the controller and avoid answering the same question concurrently with a watcher. Completion callbacks report execution ending and are not acceptance evidence.
After a founder resolves blocked work, the lead uses `plan revise` to correct a task in `needs_review` or `failed`. It requeues only that task and unblocks eligible descendants, preserving the plan ID, completed tasks, dependencies, role agent, and validation oracle. Prior execution bindings and corrective-attempt counters are cleared; the supervised orchestrator dispatches the revised instructions. Revision and complete orchestrator ticks share per-plan ownership, and each tick reloads the saved plan so a running supervisor cannot overwrite the correction. Active or completed tasks cannot be revised; a terminal plan cannot reopen while another unfinished plan belongs to the same program. `plan set` still refuses to replace any started plan.

A task that waits for your review shows what its agent said at the end. **Approve** accepts the work as it is, so the tasks after it can start. It does not count as verified. **Ask for changes** adds your words to the original instructions and runs the task again. A task held for its `requiredChecks` or for open findings cannot be approved by hand; it closes when they pass.

Failed tasks offer **Restart**, **Change and restart**, and **Skip task**. Restart reuses the original instructions; Change and restart lets you edit them before reopening the task. Skip requires confirmation, clears the failed item from the attention queue, and leaves dependent tasks blocked rather than pretending they succeeded.

From the terminal, use `maestro-cli pianola plan revise <plan-id> <task-id> --prompt "<corrected instructions>"` to revise, or `maestro-cli pianola plan skip <plan-id> <task-id>` to skip with the same dependent-blocking behavior.

Each fresh dispatch starts with an empty attempt-scoped check and review ledger, so findings from a rejected attempt cannot send the correction back to review. Earlier dispatch and validation events remain in the AgentRun audit history.

Founder revision yields while an in-flight orchestration/validation tick holds the plan lock. Plan owners renew their lock every ten seconds; a revision can wait through a long validation while those heartbeats continue, but returns a timeout after thirty seconds without lock progress. A live PID alone does not permit indefinite waiting, and a timed-out revision neither changes the plan nor steals the lock. Other mutation waits retain their five-second deadline; dead-owner recovery remains enabled. If revision reopens a completed plan with an enabled supervised target, reconciliation automatically starts its stopped orchestrator again, including when revision races with the prior child's clean exit. Completed plans without new work, disabled targets, and paused programs remain stopped.

On Windows, long local `omp` task prompts use temporary file transport instead of exceeding the command-line limit. The CLI removes the prompt file when the turn settles, including launch failures. SSH turns retain remote prompt delivery and do not create a local prompt file.

## Validation

An engineer task can include a validation oracle with command (argv), target (workspace), optional artifacts, and timeoutSeconds. After the agent settles, Pianola runs the command inside a Linux sandbox, with the target mounted read-only and temporary tool output redirected to /tmp. Artifacts must be inside the target. A passing oracle appends an independent-validation Agent Run check and lets the task finish; a failed oracle routes it to review and the bounded fix cycle. Sandbox startup, timeout, and read-only write errors are unknown, not candidate failures; two unknown observations request review.

Validation failures stop at `needs_review` unless the separate Autopilot feature is enabled. With Autopilot enabled, the orchestrator dispatches bounded corrective attempts and independently validates again; the current program charter caps concurrency and corrective attempts. Plan updates are serialized across processes so concurrent products cannot overwrite each other's progress.

The artifact manifest is limited to 256 unique regular files and 64 MiB total; traversal and file or parent-directory symlinks are rejected. A symlink to the workspace itself is supported, without relaxing artifact checks. Missing claimed files, including missing parent directories, are candidate failures. Artifact contents are sealed, and project/toolchain bind sources are pinned before launch so replacing their pathnames cannot redirect those mounts. Captured output is limited to 100,000 bytes per stream; both streams are still drained and the exit receipt is required. Truncation is reported in outputTruncated. The runner scans all stderr chunks, including discarded output and markers spanning chunks, for Read-only file system or EROFS and reports readOnlyWriteDetected. A nonzero exit with this flag is unknown; truncation alone does not change a successful or failed verdict.

Virtualenv toolchain discovery reads only regular pyvenv.cfg files, with an 8 KiB configuration limit, before the sandbox starts; malformed or oversized configuration produces an unknown observation.

The runner requires --trusted-root, supplied by the CLI from the operator-declared program root or a standalone task's cwd. Both root and target are canonicalized inside the runner's Linux filesystem; a target outside that root, including a symlink escape, is refused before launch with policyViolation and a failed verdict. Do not put credentials or host Unix-domain sockets in an approved workspace/toolchain: a read-only directory mount exposes its contents, and network namespace isolation does not prevent connections to filesystem Unix sockets visible in that mount.

Run an oracle manually with `maestro-cli pianola validate <planId> <taskId> --json`.

The optional pianola.sandboxRunner setting overrides the validator with a non-empty argv prefix, for example `["python3", "/opt/maestro/sandbox_runner.py"]`. By default, Pianola resolves scripts/pianola-sandbox/sandbox_runner.py relative to the installed CLI: beside its bundle first (the CLI build copies it to dist/cli/scripts/pianola-sandbox/), then from the repository root above dist/cli. Linux/macOS invoke `python3 <path>`; Windows invokes `wsl.exe --exec python3 /mnt/<drive>/...` using the default WSL distro and user, with target and artifact paths translated to /mnt paths. Direct WSL modes retain literal arguments; configured default/login-shell modes apply POSIX quoting with verbatim Windows transport so quote characters do not leak into the oracle. The runner requires a Linux host with bubblewrap and resource-controlling user-manager support; macOS therefore requires a configured Linux launcher. A missing default script or invalid override is a configuration error naming pianola.sandboxRunner, not an unknown oracle verdict. A program charter with validationRequired: false disables automatic validation; true requires each task to declare a validation spec. Manual validation remains available. Output is drained to EOF with a bounded head per stream and truncation flags, without losing the exit verdict. The launcher is killed if it exceeds timeoutSeconds (default 120) plus 60 seconds of launch grace. The verb exits 0 when verified, 2 when failed, 3 when unknown, and 1 for configuration errors.

## Learning from how you already work

```bash
maestro-cli pianola learn
```

This crawls your installed CLI transcripts into a labeled decision corpus, then proposes rules and a decision profile from it. Nothing it learns takes effect on its own. Proposals wait on the Rules page for you to approve. Using the profile lets Pianola [answer questions no rule fits](#who-answers-when-no-rule-fits). "May I run" questions qualify too, but only for the read-only Git commands Pianola knows and never above the risk a rule may answer.

## Supervision

The desktop app keeps watchers alive across crashes and restarts:

Agents you choose in the workspace are watched as soon as you press **Start watching**. Selections made with `supervise scope` start paused unless you pass `--enable`. If the host cannot verify a selection, nothing changes and the picker says why. A chat with no conversation yet joins the watch on its first message and does not hold the others up. Choosing agents does not by itself grant permission to answer their questions.

Tabs watched with `supervise watch` appear separately under **Watched chats**. If one of them stands in the way of a list, the picker names the agent and offers to stop that watch and continue.

Planned tasks need a fresh approval after you change your rules. Questions follow the new rules at once, but tasks wait. A card under **Needs you** shows what changed and which tasks wait; press **Approve for these tasks**.

```bash
maestro-cli pianola supervise list             # stored registry
maestro-cli pianola supervise list --live --json # host worker and coverage evidence
maestro-cli pianola supervise watch <tab-id> --agent <agent-id>
maestro-cli pianola supervise disable <id>
```

A supervised watcher retires itself, and its target is removed, when its tab has been closed or deleted for two minutes (a snoozed tab still counts as present), or when the tab has had no activity for six hours with nothing waiting on Pianola. Change the idle limit with `--idle-hours <hours>` (`0` keeps the watcher forever). The next `supervise watch` on that tab registers it again.
Automatic agent-watch registration, retirement, and startup pruning use asynchronous, locked registry updates. Concurrent CLI and desktop updates preserve each other's targets; session creation and deletion wait for the automatic-watch update before acknowledging completion.

Full flag-level reference for every verb is in the [CLI reference](/cli-reference).

### How a selection behaves

**Watch agents I create from now on** covers new local agents, all their AI chats, and local worktree descendants with one shared worker. The host records which agents exist when you save, and does not select them for you. Paused lists, paused tabs and excluded agents stay as you left them. Remote, consult, and ephemeral chats are excluded.

An older Auto-Watch boolean without a manager policy displays **NeedsConfiguration** and cannot create legacy tab watchers. Both persisted sessions and plugin-created agents use the same dynamic scope path. Repeated creation notifications do not register another watcher or reset checkpoints. Closed agents lose coverage when absent from the native census. Disabling Pianola stops its supervised workers. This observation policy adds no global answer rule.

Selected agent/group scopes react to native transcript and lifecycle changes, combining bursts into one serial check. A recovery census runs at least every 20 seconds while idle. For an agent whose known tabs are all busy, transcript chunks share a five-second wakeup budget; chunks cannot keep postponing it. Pending retry and manager deadlines keep their earlier wakeups, and exit/lifecycle hints shorten the wait to 50 ms. Unknown or mixed busy/idle membership keeps the normal 50 ms hint path. File hints reuse only stable nanosecond file identities; neither file hints nor cached membership authorize replies. Larger scopes drain in batches of 20 so pending decisions cannot starve later chats. Events do not shorten retry or manager response deadlines, and only verified current-turn evidence can authorize a reply.

When enrolling a running native turn, Pianola may answer the first question that develops in a row proven question-free at enrollment. If that row already contained a question, subsequent wording, punctuation, Unicode, Markdown, or progress-text changes cannot authorize an answer, even if the question hash changes. Answer that historical row manually. Fresh native rows, turns, and supported question requests retain their own provenance checks. Missing or ambiguous enrollment evidence, restart, or scope renewal cannot grant permission to replay a historical question. Full original turn context still determines risk.

On startup, Pianola removes automatic watches whose agents are no longer stored; manually added watches are preserved.

Each watch is supervised by the desktop app. It restarts on crash and comes back when you relaunch, so it keeps working while you are away from the keyboard.

### How decisions are recorded

**Every watcher decision is recorded before anything is dispatched.** That ordering is deliberate. It means a rule that turns out to be wrong is always visible after the fact, rather than being a thing that happened invisibly at 3am. (Program-loop wakes persist their reservation before dispatch and append their History entry afterward.)

Decision claims and receipts share one revision check and append/compaction lock across desktop and CLI writers. Desktop receipt and resolution writes yield while another writer owns the log. The final synchronous claim tries the lock once and refuses a busy log before sending; it never waits for the other process. A stale revision is refused even after the lock becomes available. Re-read the pending decision before retrying a refused claim; an uncertain admitted answer remains blocked until native acknowledgment, rather than being sent again.

Scope enrollment and owner configuration also yield while another process holds the checkpoint lock. The host captures the current native baseline and verifies authority after acquiring the lock, then commits the durable checkpoint before publishing enrollment or registry changes. Final synchronous queue and answer fences refuse a busy checkpoint immediately. If a decision claim was already committed, that refusal preserves the claim and prevents an automatic resend. CLI workers retain the same file locks, enrollment revision checks, and durable receipts.

## Controlled legacy handover

The host supervisor API can transfer legacy tab watches into a selected agent/group scope. It requires an explicit standing manager policy and a native census. Enabled legacy watches are fenced at host send admission before the scope takes ownership; disabled tab watches remain concrete exceptions, while sibling chats and local worktree descendants follow the selected scope.

The agent picker uses the verified native owner connection to authorize observation. The host verifies the chosen manager against its native census and derives the rule revision from the actual saved rules. It creates a standing observation policy without changing answer rules. Repeating an identical selection reuses its scope under the registry lock and retains pauses. After changing rules, save that selection again as the owner to renew its standing delegation policy against the current saved rules. This increments the policy revision without recreating the scope, rebaselining chats, clearing uncertain deliveries, enabling a paused policy, or editing answer rules. Already admitted tasks retain their original policy fingerprint; renewal does not authorize their release under different rules.

`maestro-cli pianola supervise scope` uses the same host service over the bridge. The CLI can reconcile an exact selection with an existing enabled standing policy, including legacy takeover. A new or changed selection requires the owner UI or explicit native approval. Without that consent, the host returns `NeedsConfiguration` and preserves ownership. A future-agent selection can be reconciled by passing its existing `--id` and `--future-local-agents` along with its exact selection. The host supplies its recorded baseline. A CLI secret, agent environment variable, or supplied manager field does not establish human ownership. To request configuration or rule-revision renewal through the CLI, pass `--request-owner-approval` (and the existing `--id` for renewal). The native owner reviews the selection, manager and current rules once. Any rule, registry, enrollment or owner-identity change during that review invalidates approval, as does a disconnected caller. An unchanged standing configuration reconciles silently, and ordinary delegation never asks for this dialog.

For a new scope, use `--enable` together with `--request-owner-approval` to include activation in the proposal. The native owner dialog shows the enabled state. Without `--enable`, a new scope is saved paused and the legacy watchers stay active. To transfer those watchers later, resume the scope and reconcile the exact selection.

```bash
maestro-cli pianola supervise scope --manager <manager-id> --agents <agent-ids> \
  --label "Work agents" --request-owner-approval --enable
```

The registry retains the handover receipt and retired-owner fences across restart. Existing questions are baselined before publication, and uncertain deliveries are not resent. This transfer changes observation coverage; it does not add answer rules.

The API returns `NeedsConfiguration` with a concrete reason if the manager, policy, or old owner's send fence cannot be verified. An older manager handoff containing an unbound direct-answer command also requires reconciliation before takeover. In these cases, existing legacy ownership is preserved. The host path does not migrate a running installation automatically.

## When a file is damaged

If Pianola cannot read one of its own files, it names the file and its folder, and offers **Open folder**. The line at the top says what stops working. **Back up and start fresh** renames the file and leaves it in the same folder, so nothing is lost and you can still repair it by hand. Pianola then starts that file anew. It never does this on its own.

Starting the history (`pianola-decisions.jsonl`) fresh also pauses watching. That file is the proof of which questions were already answered, so nothing may be answered until you resume, and questions from before are not picked up again.

## Turning it off

Turning the feature off stops every supervised watcher immediately, and removes Pianola from the Left Bar, the menu and the command palette.

Your rules, your decision log, and the Pianola agent itself are all kept. Switching it back on resumes where you left off. Nothing is destroyed by toggling the feature.

## What Pianola can reach

Pianola declares its permissions up front, and the Plugins tile shows them before you enable it:

| Capability            | Why it needs it                                                        |
| --------------------- | ---------------------------------------------------------------------- |
| `settings:read`       | Re-read the consent flag before every supervised action                |
| `agents:read`         | List agent sessions and status to detect who is awaiting input         |
| `transcripts:read`    | Read projected transcript content to classify waiting prompts and risk |
| `decisions:write`     | Record each decision before any dispatch, and record the outcome       |
| `notifications:toast` | Escalate uncovered, failed, timed out, or high-risk prompts to you     |
| `background:service`  | Keep supervised watchers running while the app is open                 |

The `settings:read` entry matters more than it looks. Pianola re-reads your consent flag before every supervised action, so turning the feature off takes effect on the next action rather than whenever a long-running watcher happens to notice.

## Native current-turn observation protocol

The desktop host exposes an additive, versioned read contract for observation
clients. Send `get_session_history` with `tabId` and `currentTurn: true` to receive
`currentTurn.version: 1`. Optional `expectedCursor` pins the read to a census
revision. `list_desktop_sessions` includes the same cursor and completeness state
under each tab's `supervision.currentTurn`, without copying transcript content.
Legacy history reads retain their existing `sinceMs` and `tail` behavior.

Pianola scope workers and native decision checks send
`currentTurnInterest: "pianola"`. These reads never create generic observation
interest: feature enablement owns their capture lifetime. Disable clears retained
rows and invalidates delivery cursors; stopping or disconnecting a worker leaves
no generic lease behind. The interest field only controls capture and grants no
send authority.

Generic `currentTurn: true` reads without that field remain supported while
Pianola is off. Each read renews a 30-second lease on that single tab, within the
2,048-tab cap. The latest reader owns the lease; closing its host-identified
socket releases it. Other readers renew on their next read. Expiry is checked
lazily before off-mode commits and reads, without background timers; expired tabs
do no row cloning or serialization and emit no commit hints. Direct host readers
without a socket expire on the same lease. Tab-cap eviction releases the oldest
lease and its off-mode retained rows. When capture was lost through disconnect,
expiry, eviction, or an Off-to-On transition, reconnect never restores earlier
evidence: a fresh submitted boundary and native spawn must establish a complete
turn again.

A cursor identifies the host generation, native renderer incarnation, agent,
tab creation, provider session, captured AgentRun, submitted user-log boundary,
and monotone revision. Equal-length rewrites and streaming updates advance the
revision. A host restart creates a new generation. This cursor is evidence about
data, and grants no authority to reply; enrollment, ownership, pause, policy,
and delivery guards remain separate.

For a busy tab enrolled while its last assistant row is still streaming, the host
also reports that row's prose revision and SHA-256 signature, plus the last
ordered-prefix mutation revision. A changed timestamp, metadata update or
identical upsert does not change the prose proof. The worker may answer a
same-ID question only when its prose differs from the enrolled baseline, changed
after enrollment in the same native turn, and the ordered prefix stayed intact.
A restored historical text, pause/resume, scope renewal or lost native continuity
cannot reuse that exception. Classification still includes the full turn and
risk context. Native admission and the final spawn fence recheck the bound
cursor after asynchronous preparation. Hashing runs only for changed,
size-checked prose at commit time; census reads copy constant-size proof fields.

A `complete` read contains the entire observed current turn from its submitted
user row, including earlier assistant, system, thinking, and tool rows and their
native payloads. It reads ordered commits from the owning desktop renderer,
independently of the 100-entry persisted history window. Direct composer sends
and queued sends carry their actual submitted row ID to native AgentRun capture.
Other spawn paths without that boundary, pre-existing turns after host restart,
missing commits, transcript trimming/reset, provider replacement, snoozed tabs,
and upstream truncated tool output cannot produce a complete risk context.

Each complete full or delta read also carries `observedRisk`, the highest risk
seen in size-checked native row commits during that turn. Replacing assistant,
system, or tool prose or structured payloads cannot lower it, even before the
worker's first read. The worker folds it into classification, native admission
reclassifies with the host's value, and the final delivery fence refuses an
answer classified below the retained risk. Only a new submitted user boundary
with matching native AgentRun capture resets it. Missing older-host evidence
is treated as high risk. This retains one severity per tab, without synthetic
transcript rows or a list of text versions. Risk scans stop once high is reached;
quotes and code receive the same conservative treatment as other turn content.

The host returns `incomplete`, `gap`, `reset`, or `unknown` with a concrete reason
and no actionable message subset when that proof is unavailable. Clients must
refresh or suspend observation in those cases. A supplied cursor must match
exactly. Clients may request a delta with a matching `deltaBase` and compose it
with the retained full turn. A lost base requires a complete refresh. Native
send fencing revalidates the submitted boundary before spawning.

The in-memory projection retains at most 8,192 rows and 2 MiB per tab, 2,048 tabs,
and 32 MiB of serialized row payloads across the host. Eviction and overflow are
explicitly unavailable, never successful truncated reads. Completed turns remain
readable until a new native turn or those bounds require eviction. These limits
bound retained payloads; they are not measured process RSS limits or a claim of
live provider acceptance.

### Enrolling a newly created empty chat

A new idle chat can join its owner's scope before its first spawn. Its native
creator publishes a one-time empty-creation attestation with its first ordered
owner snapshot. The host exposes `empty-enrollment`, with a null transcript
baseline and no run or turn ID. This authorizes enrollment only. It cannot be
composed as a current turn, classified, or used as an answer guard.

The existing owner-authorized scope configuration and durable persistence
consumer use that same census. Plugin create/delete uses the main-registered
`plugin-session-lifecycle` adapter. Duplicate IDs fail before persistence or
activation. A host-created plugin tab stages a bounded, memory-only birth
binding before the store flush; only a successful flush can confirm it. Its
first authenticated owner snapshot must still be ordered, empty and idle.
A spawn or owner commit during the flush consumes the pending evidence and
cannot be undone by the later flush acknowledgement. Failed writes, deletion,
feature transitions and native lifecycle changes discard unused evidence.
The first question becomes eligible only after a
new submitted user row, matching native AgentRun capture and a complete turn.
An intervening incomplete first submission keeps the enrollment barrier without
reading or classifying partial history. Pause, scope changes and unknown native
continuity retain the usual fresh-baseline behavior.

Creation evidence is held in memory by the creator and consumed once. Disk
hydration, unknown empty windows, renderer or host restart, eviction, commit
gaps, trims and transcript resets cannot reconstruct it. Such a chat reads as
blocked, but the census still records where the host's own revision counter
stood while the chat was idle. A native run that starts after that point is
new whatever the chat held before, so its first question is tracked.

A quick first turn can be over before a census lists its chat, because the
session file trails the app. The host still names the run it captured and the
revision where it began. When the scope has not looked at the chat since then,
that turn is read like any other finished turn. The same goes for a turn that
was running at the census, and for a new chat whose provider session is not in
the session file yet. A chat at rest before Maestro started has no captured run,
so it waits for its next turn. The checkpoint also keeps the turns of chats that
were not in the scope at the last census: those stay history when the chat joins.

### Questions from a process that is still running

A scoped watcher can answer an actual open Claude Code `AskUserQuestion` relay
request while the original process waits. It classifies a bounded projection of
that request alongside the complete native turn and its retained risk. The
projection is never written as a captured transcript row. Standing answer rules
still decide whether to reply; high-risk requests stay with the human.

Automation requires an intact raw single-select schema with explicit
`multiSelect: false`, one nonblank question, and 1-32 object options with unique
nonblank labels. String options, filtered or ambiguous fields, missing flags,
invalid descriptions and oversized content stay with the human. The tolerant
question picker and human answer channel continue to accept their existing
inputs. Raw admission and native wire validation share bounded question/option
content checks.

A synchronous desktop census indexes pending processes once and shares one
host policy/owner fingerprint read across its open questions. This observation
is private to that census and supplies no answer authority. Each request commit
and final answer read policy/owners freshly; there is no cross-census cache,
TTL, timer or caller-provided authority snapshot.

| Provider / input path                                                                                                      | Active-process support                                                             | Consumer                                            |
| -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------- |
| Claude Code standard API/print mode, one single-select AskUserQuestion through the permission relay                        | Supported with a complete authenticated native run/turn and matching standing rule | Exact pending request's deny/message answer channel |
| Claude Code multi-question or multi-select request, malformed/oversized input, or missing native turn                      | Needs human                                                                        | Existing question picker                            |
| Claude Code Bash/Edit/Write or another permission request                                                                  | No question automation                                                             | Existing permission policy and allow/deny UI        |
| Claude Code TUI without this relay; Codex, OpenCode and other providers without an authenticated question response channel | Unsupported for active-process answers; needs human                                | Provider's native input surface                     |

Each request is bound to its host/source generation, native run, turn, process,
owner census and policy at request commit. Human response, cancellation, timeout,
disconnect, restart, transcript reset, ownership or policy changes prevent an
old request from being answered. A changed census or policy conservatively
invalidates request automation, even for an unrelated ownership edit; the human
relay remains available. Final admission rechecks the exact request and current
rules after any waits. No new provider process, generic stdin write or automatic
tool permission grant is used.

The durable claim precedes the single-use response. A committed host response
gets one decision receipt and closes its UI request; it does not assert that the
provider executed or completed anything. A missing receipt remains unknown and
must be reconciled without resending. Native request commits use the existing
coalesced scope wakeup channel, with no new per-tab watcher or model observation.
