---
title: Cue Safety and Limits
description: How Cue decides what an unattended run may do, what it does when a run crosses a limit, and how you approve, override, or revoke a decision.
icon: shield
---

Cue runs agents and shell commands when you are not there. Its safety rules decide how much Cue may do on its own. Most of them never ask you anything: at a limit, Cue waits or skips the run, writes a line in the log, and continues by itself.

Cue asks you about a run in three cases only:

- A job wants **full access** for text that someone else wrote. You answer once for each job.
- The prompt-injection check **held a text** from outside.
- A **webhook** delivery got no answer from that check, and the sender does not send it again.

These items show at the top of the Cue **Dashboard**, under **Waiting for you**. When there are none, the section is not there. An item you do not answer leaves the list after 7 days and stays blocked. When the Cue modal is closed, a toast tells you about a held run, at most once a day for each job. It also stays in the Notification Center.

The rules apply everywhere Cue runs: the desktop app, `maestro-cli`, a browser session, and a [headless server](./maestro-cue-server).

## Open the Safety tab

The **Safety** tab of the Cue modal shows what the rules found in your saved pipelines, the limits, the overrides you granted, and the audit trail. No run waits on it.

| Way in          | How                                                                                   |
| --------------- | ------------------------------------------------------------------------------------- |
| Keyboard        | `Opt+Cmd+Shift+S` (macOS) or `Alt+Ctrl+Shift+S` (Windows/Linux)                       |
| Command Palette | **Maestro Cue: Safety & Active Overrides**                                            |
| Menu            | **Maestro Cue Safety** in the main menu                                               |
| Cue modal       | The **Safety** tab                                                                    |
| CLI             | `maestro-cli open cue --tab safety` opens it; `maestro-cli cue policy` reads and acts |

The tab has four parts, in this order:

1. **Findings.** Every rule your saved pipelines break, worst first, with the agent and how to fix it. Click the pipeline name to open the Pipeline Graph on the node. **Review** opens the approval dialog for a risk or a critical finding. A finding you approved is not listed.
2. **Limits.** The preset picker, the numbers the preset sets, and which screen GitHub and webhook events go through now. The preset is the one setting most people need.
3. **Overrides in effect.** The rules you chose to waive, each with a **Revoke** button. **Revert All** revokes them all.
4. **History.** The audit trail of every decision, folded away. Search it by text or receipt ID.

## Presets

A preset sets the limits Cue keeps to without asking. It applies to the whole computer, not to one project. The default is **Balanced**.

| Limit                                                         | Strict     | Balanced (default) | Power User |
| ------------------------------------------------------------- | ---------- | ------------------ | ---------- |
| Runs at once, per agent (`max_concurrent`)                    | 1          | 2                  | 4          |
| Runs at once, all agents (`max_global_concurrent`)            | 3          | 6                  | 12         |
| Chain depth (`max_chain_depth`)                               | 5          | 10                 | 12         |
| Runs per chain (`max_chain_runs`)                             | 10         | 25                 | 60         |
| Runs per hour, per subscription (`max_runs_per_hour`)         | 20         | 120                | 300        |
| Spend per day (`max_cost_usd_per_day`)                        | $10        | none               | none       |
| Tokens per day (`max_tokens_per_day`)                         | 500,000    | none               | none       |
| Failures in a row before a pause (`circuit_breaker_failures`) | 3          | 5                  | 10         |
| Permission for external events                                | `readonly` | `standard`         | `standard` |
| SusFactor with no verdict, desktop                            | `closed`   | `escalate`         | `open`     |
| SusFactor with no verdict, headless server                    | `closed`   | `closed`           | `open`     |

Only Strict sets a daily spend or token cap. The cost Cue counts is an estimate at API list prices, and a subscription plan (Claude Max, ChatGPT) does not bill that amount, so a default cap would stop your automation for money you never spent. If you pay per token, set `settings.max_cost_usd_per_day`. On Balanced and Power User, any value you set lowers the limit, so Cue does not ask you to approve it.

**Custom** uses the limits of the highest preset you may use (Power User, unless an organization policy sets a lower maximum). Set each limit yourself in `cue.yaml`.

A preset is a threshold for approval. When you save a `cue.yaml` with a value above the preset, Cue asks you to approve it (see [When you save](#when-you-save)). A preset is also the run-time default: when a `cue.yaml` does not set a limit, Cue uses the preset's value. Runs at once per agent is the exception. It is `1` unless `cue.yaml` sets `max_concurrent`, and the preset only sets how high it may go without asking. See [What Cue enforces at run time](#what-cue-enforces-at-run-time).

To change the preset:

- In the Safety tab, pick it under **Limits**. When you switch to Strict while overrides are active, a banner offers to revoke them too.
- From the CLI: `maestro-cli cue policy preset get` and `maestro-cli cue policy preset set <strict|balanced|power-user|custom>`.

A browser session (web interface) cannot change the preset. It shows a **Copy CLI** button with the command to run on the computer.

### Organization policy

An organization can install a managed policy that sets the highest preset you may use. The Safety tab then shows a lock with the managed policy revision. A preset above the maximum is refused. A new policy revision ends every override granted before it.

## The four rule tiers

Each rule has a tier. The tier decides what Cue does when the rule applies.

| Tier | Name       | What happens                                            | Can you override it?                 |
| ---- | ---------- | ------------------------------------------------------- | ------------------------------------ |
| 0    | Hard floor | The save or the run is refused                          | No                                   |
| 1    | Guardrail  | A warning when you save. At run time Cue waits or skips | Yes, with one click ("Flex")         |
| 2    | Risk       | Cue asks before it saves or runs                        | Yes, with a scoped approval          |
| 3    | Critical   | Cue asks before it saves or runs                        | Yes, for one job or for a short time |

Some examples of each tier:

- **Hard floors:** files that leave the project, secret redaction, webhook authentication, a `:` in a subscription name, `shell_arg_mode: posix-quoted` on Windows, and a value outside its allowed range (for example `settings.timeout_minutes` above 480).
- **Guardrails:** heartbeat intervals under 1 minute, poll intervals under 5 minutes, concurrency, queue size, chain depth, run timeout, and payload and debounce sizes.
- **Risks:** a shell command on an external trigger (`github.*`, `webhook.received`), `shell_arg_mode: raw-legacy`, a webhook listener on a non-loopback address, an outbound webhook to a private address, a bundle import with shell commands, more than 5 fan-out targets, higher run or spend caps, `max_notifications: 0`, an Auto Run document outside the project, and broad file-watcher changes.
- **Critical:** `permission_mode: full` on an external trigger, and turning off all rate and budget caps together. The list also names two rules, `cue.critical.destructive-action` and `cue.critical.raw-env-passthrough`, that no check enforces yet: do not rely on them.

To list every rule with its ID, tier, and allowed scopes, run `maestro-cli cue policy list` (add `--tier <0-3>` to filter).

## When you save

When you save `cue.yaml` from the YAML editor or the Pipeline Graph, Cue checks it against the rules first.

- **YAML editor.** A panel under the editor counts **Hard Floors (blocks save)**, **Risks (consent on save)**, and **Guardrails**. Each finding has **Jump** (to its line), a one-click safe fix when one exists, **Flex** for a guardrail, and **Review...** for a risk.
- **Pipeline Graph.** A node with a finding shows a small badge (Floor, Critical, Risk, or Guardrail). When your changes break a hard floor, a notice under the toolbar names it, with a one-click safe fix when one exists. Guardrails are advisory and do not block a save. The findings for everything you have saved are on the [Safety tab](#open-the-safety-tab).
- A **Hard Floor** blocks the save until you fix it.
- A **Risk** or **Critical** opens one consent dialog for all of them when you click **Save**. It shows what the change can affect (agents, subscriptions, shell commands). Pick a scope for each approval. Full access for one subscription needs no reason and no phrase. Any other critical rule needs a reason of 8 characters or more and the exact confirmation phrase the dialog shows.
- If the check itself fails, **Save** stays off. The Pipeline Graph shows the error under the toolbar with a **Retry**.

The same check runs on `maestro-cli cue config validate`, `cue settings set`, `cue trigger`, `cue schedule`, `bundle import`, and `cue engine start`. See [From the CLI](#from-the-cli).

## What Cue enforces at run time

These limits apply to each run. Where `cue.yaml` sets no value, the preset's value applies (the Balanced value is shown):

| Limit                           | Default                          | Set it with                                                              |
| ------------------------------- | -------------------------------- | ------------------------------------------------------------------------ |
| Failures in a row               | Preset (5)                       | `settings.circuit_breaker_failures`                                      |
| Pause after those failures      | 15 minutes                       | `settings.circuit_breaker_cooldown_minutes` (1-1440)                     |
| Runs per chain                  | Preset (25 per triggering event) | `settings.max_chain_runs`                                                |
| Chain depth                     | Preset (10 hops)                 | `settings.max_chain_depth`                                               |
| Runs per hour, per subscription | Preset (120)                     | `settings.max_runs_per_hour`, or `max_runs_per_hour` on one subscription |
| Runs at once, all agents        | Preset (6)                       | `settings.max_global_concurrent`                                         |
| Runs at once, per agent         | 1                                | `settings.max_concurrent`                                                |
| Spend per day (rolling 24 h)    | Preset (none)                    | `settings.max_cost_usd_per_day`                                          |
| Tokens per day (rolling 24 h)   | Preset (none)                    | `settings.max_tokens_per_day`                                            |

On Strict, the preset's token cap counts only runs whose provider reports no cost, since the spend cap already covers the rest. A `max_tokens_per_day` you set counts every token.

When more than one `cue.yaml` sets `max_global_concurrent`, `max_cost_usd_per_day`, or `max_tokens_per_day`, the lowest value applies to all of Cue.

None of these limits asks you. A run that hits one does not start, and Cue continues by itself:

- **Failures in a row.** The subscription waits after the set number of failed or timed-out runs, for 15 minutes unless `settings.circuit_breaker_cooldown_minutes` sets another length. The Dashboard lists it as failing. A heartbeat tick in that time is skipped. A run from any other trigger stays in the queue and starts when the wait ends. **Run Now** and `maestro-cli cue trigger` still run it, so you can test a fix. A successful run resets the count.
- **Runs per hour.** A heartbeat tick past the limit is skipped, and the next tick runs when the hour has room. A run from any other trigger stays in the queue until then.
- **Daily spend and tokens.** A heartbeat tick is skipped. Any other run stays in the queue until the last 24 hours are below the limit.
- **Runs per chain.** The next step of the chain does not run. The Activity Log shows it as **Blocked by Policy**. A new event starts a new chain.
- **Chain depth.** A chain step past the limit does not run, and the log shows an error.

When the queue is full (`queue_size`), Cue skips new events for the held subscription and says so in the log. The time a limit holds a run does not count toward the queue timeout. On a [headless server](./maestro-cue-server) a limit blocks the run at once instead, and sends a notice (see [Held runs](#held-runs)).

A shell command on an external trigger (`github.*`, `webhook.received`, `plugin.event`), and any shell command with `shell_arg_mode: raw-legacy`, is checked again just before it runs, not only when you save. A `cue.yaml` edited outside Maestro therefore cannot skip the approval: without an override for `cue.risk.shell-untrusted-payload` the run fails before it starts, and the log names the rule. An override with the **Just Once** scope covers one run.

A `file.changed` subscription also ignores changes in its project while a Cue run is active there, and for 2 seconds after the run ends (`self_edit_cooldown_ms`). This stops a run that edits a watched file from starting itself again. `allow_self_retrigger: true` turns this off. Both `allow_self_retrigger: true` and a cooldown below the default are risks that need your approval.

## Held runs

A run that needs your answer shows on the Dashboard under **Waiting for you**. It holds no run slot while it waits. The card says why, and what happens if you allow it.

- **A job that needs full access.** All of its waiting runs share one card. **Allow This Job** approves the job and starts every run that waits. Cue asks again only when the trigger or the access of the job changes. A prompt edit does not end the approval.
- **A webhook delivery with no injection verdict.** **Review & Allow...** opens the drawer with what the run would do. An approval covers that delivery only.
- **Keep Blocked** drops what is held. Nothing runs.

A run you do not answer leaves the list after 7 days and does not run.

A **headless server** never holds a run, because nobody is there to approve it. It blocks the run at once, records it as blocked, and sends a `cue.policy_blocked` notice to `--notify-webhook` when you set one. To let such a run happen on a server, grant the override first with `maestro-cli cue policy waive --data-dir <dir>`.

## Overrides and scopes

When you approve a rule, Cue records an override (a waiver). The scope decides how far it reaches:

| Scope          | Covers                                     |
| -------------- | ------------------------------------------ |
| `once`         | One run or one save                        |
| `duration`     | Everything the rule covers, for a set time |
| `subscription` | One subscription                           |
| `pipeline`     | One pipeline                               |
| `project`      | One project folder                         |
| `global`       | Every project on this computer             |

Not every rule allows every scope. Time limits:

- A `duration` override for a guardrail or a risk lasts up to 7 days.
- A critical override lasts up to 24 hours. A `subscription` override for full access on an external trigger has no time limit, unless an organization policy sets one. Destructive actions allow `once` only.

An override also ends when the thing it covers changes. For most rules that is any edit to the subscription, its prompt included. The full-access override is about who can start the job and what the job may do, so it ends only when you change the trigger, the access, or the injection check (for example the repository, the filter, the target agent, `permission_mode`, or a `susfactor_*` setting), and a prompt edit keeps it. Anyone who can edit the prompt of an approved job can therefore change what it does with full access, so protect a shared project's `cue.yaml` and prompt files like code. An approval with no time limit must name the project and a subscription that is in its `cue.yaml`.

Revoke an override on the Safety tab (**Revoke**, or **Revert All**), from the Command Palette (**Maestro Cue: Revert All Safety Overrides**), or with `maestro-cli cue policy revoke <waiver-id>` or `revoke --all`.

## Who can approve

- **Desktop app and `maestro-cli` on the same computer:** every action.
- **Browser session (web interface):** can stop a held run, flex a guardrail, and revoke one override. It cannot approve a risk or a critical rule, change the preset, revoke all, or allow or dismiss a stopped event. Those buttons show **Copy CLI** with the command to run on the computer.

## Permission mode for external events

Each prompt run has a permission mode, set with `permission_mode` on the subscription:

| Mode       | What the agent may do                                         |
| ---------- | ------------------------------------------------------------- |
| `readonly` | Read only. The agent runs in its provider's read-only mode    |
| `standard` | The provider's normal permissions, without skipping approvals |
| `full`     | All tools, with approvals skipped                             |

- **Internal triggers** (files, timers, schedules, tasks, agent completions, startup, presence, `cli.trigger`) use `permission_mode` when you set it, and `full` when you do not.
- **External triggers** (`github.*`, `webhook.received`, plugin events) carry text that someone else wrote. They use the preset's mode when you do not set one: `readonly` on Strict, `standard` on Balanced and Power User. `full` on an external trigger needs your approval once for that subscription. Without it, the run waits for you on the desktop and is blocked on a server.

## Stopped events

The [prompt-injection screen](./maestro-cue-advanced#screening-for-prompt-injection) scores GitHub and webhook text before an agent sees it. An event it stops waits on the Cue **Dashboard**, under **Waiting for you**:

- **Quarantined:** the text scored at or above the threshold.
- **Held:** nothing could score the text, for example because a model did not load.

Text that you wrote on GitHub is not scored. "You" is the account `gh` is signed in as on this computer (`gh api user`), and Cue decides for each part of the event:

| Text                                            | Scored                                             |
| ----------------------------------------------- | -------------------------------------------------- |
| Title, branch, and body of an item you opened   | No                                                 |
| A new comment that you wrote                    | No                                                 |
| Somebody else's comment on your item            | Yes                                                |
| Somebody else's item that you commented on      | Yes, without your comment                          |
| Labels, and the body of a review                | Yes, because the event does not say who wrote them |
| Text from a bot, or from an author GitHub hides | Yes. For Greptile and CodeRabbit, see below        |
| `webhook.received`                              | Yes, because a sender can put any name in the body |

If `gh` is not signed in, or GitHub does not answer, everything is scored. The Activity Log says what was left out. An event that you wrote all of shows **Your own text: not scored**. After you switch accounts with `gh auth switch`, Cue can take 10 minutes to notice.

<Note>
Your account also covers what your agents post with it. If an agent quotes a contributor's text in a comment, that comment counts as yours. People with write access can edit your text on GitHub, and it still counts as yours.
</Note>

Comments by Greptile and CodeRabbit are scored, but a score on this computer alone does not stop a run on them. These bots quote code and prompts all day, and the classifiers often flag that. The Activity Log then shows **Review bot comment: a local hit alone does not stop it**. If you turn on the [second opinion](#second-opinion) and it confirms the hit, the run stops, because both bots also quote text that a contributor can write. Three limits apply:

- Cue goes by the account id and type that GitHub gives, not by the name. A person can hold a bot's name.
- Bot comments are scored apart from the comments of people. A person's comment beside one keeps the full rule, and so do the title, branch, and body.
- When GitHub does not confirm the account, or the item is not on github.com, the comment is treated like any other.

### Second opinion

The classifiers sometimes flag ordinary text with the highest score, so a higher threshold does not remove the false alarms. With the second opinion on, Cue shows a flagged text to your [System One](./local-models#system-one) engine before it stops the run. The run starts only if the answer is a clear no.

It is off by default, because the flagged text then goes to that engine. Turn on **Second opinion** in Settings > Plugins > Maestro Cue, under **Prompt-Injection Screen**, or run:

```bash
maestro-cli cue settings set --injection-second-opinion true
maestro-cli cue settings get     # read it back
```

| Answer                                                                | What happens                                                             |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Nothing is wrong                                                      | The run starts. The Activity Log shows **Cleared by the second opinion** |
| It confirms the hit                                                   | The run stops, also on a review bot's comment                            |
| No answer: System One is off, over its daily budget, or did not reply | The hit stands. A review bot's comment goes ahead                        |
| Part of the text looked like a secret and was not sent                | The hit stands. A review bot's comment goes ahead                        |

The Activity Log and the card show both scores, or why there is only one.

- **What leaves your computer.** Jev and OpenJev are sent only text from a repository on github.com that GitHub says is public. Cue asks each time. Text from a private repository, a webhook, or a file in your workspace is never sent, so a hit on it stands.
- **Which engine.** Jev or OpenJev. The local judge gives no calibrated probability, so it cannot clear a hit.
- **What it costs.** It uses the daily System One budget, and only when a text is flagged.
- **What it does not do.** It never stops a text the classifiers passed, and it does not look again at events that already wait for you.

While anything waits here, a shield with a count shows with the other icons at the top of the Left Bar, open or collapsed. It stays until you decide on each item or the item is 7 days old, and no notification setting turns it off. Click it to open this list. A stopped event also raises a toast, if you have toasts on.

Each stopped text has one card: why it was stopped, a link to the pull request or issue, and every automation it was held back from. **Read the full text** shows the whole event, new comments first, with hidden characters marked. A text you do not answer leaves the Dashboard after 7 days and stays blocked; `cue quarantine list` still shows it. **Allow once** runs the event one time, for that automation and that exact text. If one character changes, the text is screened again. **Dismiss** keeps it from running, and **Dismiss All** does so for every automation on the card. From the CLI:

```bash
maestro-cli cue quarantine list
maestro-cli cue quarantine allow <subscription-id> <content-hash> --reason "Reviewed by hand" --dispatch
maestro-cli cue quarantine dismiss <subscription-id> <content-hash>
maestro-cli cue quarantine status   # which screen is in force now
```

The **External events** card under **Limits** says which of these applies now: **Screened**, **Held for you**, or **Not screened** (no classifier is installed).

In `standard` mode the provider asks before a tool call its own rules do not allow, and an unattended run has nobody to answer. Claude then refuses the call and carries on. Cue records such a run as **failed** and names the refused tool, so it counts toward [`failure_alert_threshold`](./maestro-cue-configuration#failure_alert_threshold). A call that a deny rule or a hook blocked does not fail the run, and neither does a file write that a `readonly` run refused.

## SusFactor screening

SusFactor, from 0DIN.ai, is a second, hosted check of the same text. It is off by default. Turn it on with `settings.susfactor_enabled: true` in a project's `cue.yaml`, or with `maestro-cli cue settings set --susfactor-enabled true`. The local screen still runs after it.

**Connect it.** Set `ODIN_API_TOKEN` in the environment. The desktop app also reads the token from the OS credential store (service `ODIN_API_TOKEN`, account = your OS user name). SusFactor sends the scored text, private repositories included, to `defense.0din.ai`.

**What it does when it is on:**

- A score at or above `settings.susfactor_threshold` (default `0.95`) blocks the item. The item goes to quarantine and you get a notice. This always applies, whatever the fail mode.
- Text longer than `settings.susfactor_max_chars` (default 20,000) is cut before it is scored, and the agent gets only the scored part.
- When SusFactor is not connected (no token, 0DIN refuses the token, or the service cannot be reached), the event goes on without a SusFactor verdict. The log says so, and the run's event data carries `susfactorUnscreened` with the reason. A managed policy that requires the scan blocks the event instead.
- When SusFactor is connected but gives no usable score, `settings.susfactor_fail_mode` decides: `closed` blocks the item, `escalate` holds it (a server blocks it), and `open` lets it run with a loud warning. The default comes from the preset.

With `escalate`, a GitHub item needs nothing from you: Cue checks it again at the next poll and runs it when it has a score. A webhook delivery is held for you, because its sender does not send it again.

An item SusFactor blocks waits with the other [stopped events](#stopped-events).

Lowering `susfactor_threshold` below about 0.9 starts to block ordinary security text.

## Bundles

A bundle import is safe by default: it refuses shell commands, MCP servers, and executable files, and imports every trigger paused. See [Before you import](./maestro-cue-bundles#before-you-import).

## The audit trail

Every override, revoke, preset change, approval, and block writes a receipt. Receipts are hash-chained, so a change to an old record shows. They live in `<data directory>/policy-receipts/policy-receipts.sqlite`. The receipt ID shows on each override in the Safety tab. In the Activity Log, a run that a rule held or blocked shows **Paused by Guardrail** or **Blocked by Policy** with the rule ID. Click **View in Safety Audit** to find its receipt in the History.

```bash
maestro-cli cue policy audit --limit 20
maestro-cli cue policy audit --policy cue.risk.shell-untrusted-payload --since 2026-12-01
```

A critical override needs a signing key. The desktop uses the OS credential store. A headless host with no credential store can use `--policy-key-file <path>`, a key file with mode `0400` or `0600`.

## From the CLI

```bash
# Rules, preset, overrides
maestro-cli cue policy list --tier 2
maestro-cli cue policy preset get
maestro-cli cue policy preset set strict
maestro-cli cue policy waivers --all

# Grant an override
maestro-cli cue policy waive cue.guard.timeout-minutes --scope project --project ~/code/app --reason "Long builds"
maestro-cli cue policy waive cue.critical.unattended-full-access --scope subscription \
  --project ~/code/app --subscription pr-fixer

# Held runs
maestro-cli cue policy escalations
maestro-cli cue policy resolve <escalation-id> --token <token> --approve
maestro-cli cue policy resolve <escalation-id> --token <token> --abort

# Revoke
maestro-cli cue policy revoke <waiver-id>
maestro-cli cue policy revoke --all --tier 3
```

With the desktop app running, these commands go through the app. With the app closed, or with `--data-dir`, they work on the data directory directly. Add `--json` for scripts.

**Exit code 6.** A CLI command that a safety rule refuses exits with code `6` (`PolicyBlocked`). The output names the rule, and it prints the exact confirmation phrase when the rule needs one. To continue in one step, add these flags to `cue trigger`, `cue schedule`, `cue settings set`, `bundle import`, or `cue engine start`:

| Flag                             | Use                                                                      |
| -------------------------------- | ------------------------------------------------------------------------ |
| `--override <policy-id=value>`   | Override a guardrail or a risk with a value (repeatable)                 |
| `--acknowledge-risk <policy-id>` | Approve a risk or a critical rule (repeatable)                           |
| `--scope <scope>`                | Scope of the override (default `once`)                                   |
| `--ttl <duration>`               | Time for `--scope duration`, for example `15m`, `1h`, `24h`, `7d`        |
| `--reason <text>`                | Reason in the audit trail (8 characters or more when the rule needs one) |
| `--confirm-phrase <exact>`       | The exact confirmation phrase, when the rule needs one                   |

`--force` never approves a safety rule. It only resolves bundle conflicts.

## Troubleshooting

| What you see                                      | Why                                                                                            | What to do                                                                                         |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Save is off, "Hard Floor (blocks save)"           | A value is out of range or a rule cannot be waived                                             | Use **Jump** and the safe fix, or change the value                                                 |
| A consent dialog opens on Save                    | The file has a risk or a critical rule                                                         | Approve with a scope, or apply the safe fix                                                        |
| A run waits for you                               | Its job needs full access, or a webhook got no injection verdict                               | Allow it or keep it blocked on the Dashboard                                                       |
| A run stays in the queue                          | A limit holds it (runs per hour, daily spend, or failures in a row)                            | Nothing; it starts by itself. To run more, raise the limit                                         |
| A subscription stops running after failures       | The failure limit holds it for 15 minutes                                                      | Fix the cause, then use **Run Now**; a successful run resets it                                    |
| A GitHub or webhook event never reaches the agent | The prompt-injection screen or SusFactor stopped it, or SusFactor gives no score               | Check the Dashboard or `cue quarantine list`; allow once or dismiss. The log names a missing score |
| A server run is blocked, never held               | Headless hosts block instead of asking                                                         | Grant the override first with `cue policy waive --data-dir <dir>`                                  |
| A CLI command exits `6`                           | A safety rule refused it                                                                       | Read the rule in the output; add `--acknowledge-risk` or `--override`, or change the config        |
| An approval stopped working                       | The subscription changed, the override expired, or a new managed policy revision was installed | Approve the new version                                                                            |
