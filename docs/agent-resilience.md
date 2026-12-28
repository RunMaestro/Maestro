---
title: Agent Resilience
description: Maestro resends your prompt automatically when a provider is overloaded or your plan quota runs out.
icon: shield-check
---

Providers fail. Anthropic returns `529 Overloaded` for a minute, or you burn through a Max plan window at 11am and the next reset is three hours out. Without help, both look the same from your side: a turn that stops, a prompt you have to send again, and an autonomous run that quietly stalls until you notice.

Agent Resilience answers that failure for you. When a turn fails for a reason that time alone will fix, Maestro keeps the exact prompt, waits the right amount, and sends it again. You get a live status card in the transcript instead of an error dialog, and long Auto Run batches survive an outage that started while you were asleep.

It is on by default for every agent.

## What it does

When an agent turn fails, Maestro classifies the error and picks one of two strategies.

| Failure                  | What it looks like                                                                                    | What Maestro does                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| **Availability**         | `Overloaded`, HTTP 529/503/502/500, `429`, `too many requests`, rate-limit throttling, network errors | Backs off and resends: 30s, 1m, 2m, 4m, 8m, 16m, then every 30m     |
| **Plan quota exhausted** | `You've hit your session limit`, `usage limit reached`, `quota exceeded`, `out of credits`            | Keeps resending until it goes through: 15s, 30s, then once a minute |

The resend is your original prompt replayed through the same code path that sent it the first time, so attached images, slash commands, `@` file mentions, and your tab's model and effort settings all survive unchanged. This holds for every provider, not just Claude Code.

### It keeps trying until it goes through

A quota does come back on a clock, so the obvious thing to do is read the reset time and sleep until it. Maestro does read the reset time, but it does not sleep on it, because the provider's notice is not the only way the wait can end. You can point the agent at a different account or a different provider. The plan can roll over early. The message can name the five-hour window when the weekly one is what actually ran out. A single long sleep is blind to all of that.

So Maestro probes instead: 15 seconds after the limit hits, then 30, then once a minute for as long as it takes, and exactly on the reset moment when the error named one. Each probe is your real prompt resent, because that is the only honest test of whether the quota is back, and it costs nothing when it is not: the provider refuses before spending any tokens, and the outage card updates in place instead of adding a card per attempt. The **Retries** counter on the card is the count of probes so far.

Maestro reads the reset moment out of the error itself, in descending order of confidence, and uses it to make sure a known reset is met on the second rather than up to a minute late:

1. The provider's own quota block. Claude Code sends `quotaLimits.resetsAt` alongside the limit message, which is the exact reset second, so the retry lands the moment your window reopens rather than up to an hour late.
2. A top-level `retryAfter` / `resetAt` field, or a `retry after 30 seconds` / `try again in 5 minutes` phrase.
3. Claude Code's legacy `Claude AI usage limit reached|1755500000` epoch marker.
4. The banner text itself, which names its own timezone: `You've hit your session limit · resets 11:40am (America/Chicago)`. This is the fallback for paths that forward only the message.

If none of those parse, nothing is lost: the probes carry on at the same cadence, and the card simply has no **Resets** line to show you. A wall-clock phrase with no timezone (`resets at 3pm`) is deliberately ignored, since a wrong guess would only pull a probe forward to a moment that means nothing.

<Note>
Claude Code does not report a hit plan limit as an error. It sends an ordinary-looking assistant message whose text is the banner, which is why an unpatched build showed the notice as a normal reply and the turn appeared to succeed. Maestro recognizes that message specifically. It requires the banner to be the entire message, so an agent that merely writes *about* usage limits is never mistaken for one.
</Note>

### What it will never retry

Some failures need you, and retrying them either loops forever or hides a real problem. These always surface the normal error dialog instead:

- Expired or invalid credentials
- Permission denied
- Session not found
- A [human-in-the-loop gate](/autorun-playbooks) in an Auto Run document
- A full context window (`prompt is too long`) - resending the same oversized prompt cannot help
- An agent crash

## The status card

An outage collapses into a single live card in the transcript, not a wall of repeated error bubbles. While it is retrying, the card shows which failure mode you are in, how many retries have gone out, how long the outage has been running, and a live countdown to the next attempt.

Two buttons:

- **Try now** - skip the timer and resend immediately. Useful when you know the provider recovered, or you just switched accounts.
- **Stop** - give up on this outage. The card freezes into a summary, the failed prompt leaves the queue so it is not sent again, and the turn is yours to handle. Anything queued behind it stays held until you clear the error.

When a retry gets through, the card turns green and freezes as soon as the agent starts thinking or calling tools, not when the turn ends: _Connection recovered. Service overloaded cleared after 3 retries over 4m._ A quota outage reads _Quota restored._ instead. Every outage keeps its own card, so a transcript honestly records what the day was like.

<Note>
Pending retries do not survive quitting Maestro. This is deliberate: a closed app should not sit in the background burning quota on your behalf. Reopening the app leaves the outage card in place as a dim summary, and you send the prompt again yourself.
</Note>

## Queued messages

If you queued several messages behind a turn that then failed, the queue **holds**. It does not drain into a provider that just refused you, because every queued message would hit the same wall and fail in turn.

The retry goes out for the prompt that actually failed. Your queue then drains in order behind it, exactly as it would have if the outage had never happened. Nothing is dropped and nothing is reordered, so a batch of work you lined up before bed is still there in the morning.

While the outage lasts, the failed prompt also sits at the top of the **QUEUED** list with an **Awaiting retry** badge. That is its place in line, not a second copy. The retry takes it out of the queue as it resends it, so it goes out once.

Sending a **new** message while a retry is counting down is different: that is you moving on, so it takes over. The countdown stops, the outage card freezes into a stopped summary, and your new prompt goes out instead.

## Prompts that arrive from automation

A turn does not have to be typed to be covered. Prompts that arrive from `maestro-cli dispatch`, a Cue pipeline, or the web composer are ordinary desktop turns, and they retry on exactly the same rules as one you typed yourself.

This matters more for automation than for interactive use: when a scheduled pipeline hits a quota wall at 3am, nobody is watching to press **Try now**.

## When two turns meet in one conversation

A message can reach Claude Code while another turn is still writing the same conversation, for example when you send two messages in quick succession. Claude Code would then answer the wrong prompt, so Maestro stops the new turn before Claude acts on it.

Maestro then sends the message again after 2 seconds. If the other turn is still running, it tries again after 5 seconds, then 15 seconds, and then uses the availability backoff. The card reads _Conversation busy_, and only that tab waits. This follows the **Retry on availability errors** switch.

## After the computer sleeps

A turn can wait on the provider when the computer goes to sleep. On wake, its connection to the provider is often dead, but the provider CLI does not know it. The turn then stays silent, and the tab shows **Thinking** with no end.

Maestro checks for this. After a sleep of 60 seconds or more, it watches each chat and Auto Run turn that was waiting on the model when the computer slept:

- If the turn writes any output in the 3 minutes after wake, its connection is good, and Maestro does nothing.
- If the turn stays silent for those 3 minutes, Maestro stops it as a network error: _The connection to the provider was lost while the computer slept. Restarting the turn._

Agent Resilience then takes over:

- A chat turn is sent again after about 2 seconds, not after the usual 30. The resend carries a note to the agent (not shown in the transcript) that tells it to continue the work it already did, not to start again. If that resend also fails, the normal backoff applies.
- An Auto Run continues with its current task.
- With **Retry on availability errors** off, the tab shows the error, so you can send the prompt again yourself.

A turn that was running a local tool when the computer slept (a build or a test run, for example) is not stopped. Its tool continues on its own, and its next call to the model opens a new connection. A turn that failed with a connection error during the sleep needs no check: it is retried like any other network error.

## Hosted agents

A [hosted agent](./federation) runs its turns on its Maestro host, so a few rules differ:

- **A send while the host is not connected** is kept on this machine under the status card. Maestro sends it when the host is back. With **Retry on availability errors** off, the send fails with an error and your draft stays in the composer.
- **A turn cut off by a lost link to the host.** The tab does not show **Thinking** with no end: the turn ends here with an error, and its message is kept under the status card. When the host is back, Maestro reads the host's transcript before it sends anything. If the turn is still running there, the tab shows it as busy again and nothing is sent. If the turn finished, its answer appears. If the turn stopped with the host, Maestro sends the message once. Maestro never sends the message again while it cannot read the host's transcript.
- **A turn that fails on a host that runs the Maestro desktop app** is retried by that app's own Agent Resilience. This machine shows the host's status card and does not send the message again.
- **A turn that fails on a headless host** (`maestro-cli host`) is retried by the host in the same way: same errors, same schedule, same two switches of the agent's record on the host. The host saves the wait, so a restart of the host goes on with it. The card is a line of text with the error and the time of the next attempt.
- **The retry switches you set here are not sent to the host.** A host uses its own settings.

## Turning it on and off

Both toggles live in the **New Agent** dialog when you create an agent, and in **Edit Agent** afterwards. To reach Edit Agent, right-click the agent in the Left Bar and choose **Edit Agent...**, or press `Cmd+K` / `Ctrl+K` and pick **Edit Agent**.

- **Retry on availability errors** - overloaded, 529, and server errors. Backs off 30s to 30m, then keeps trying.
- **Retry on token exhaustion** - plan or quota limit reached. Keeps resending, about once a minute, until it goes through.

Both default to on, including for agents you created before the feature existed. Turn one off and that failure class goes back to opening the error dialog immediately.

### Codex: skip the wait entirely

Waiting out a quota window is the best Maestro can do for most providers. Codex is the exception: OpenAI grants those accounts **reset credits** that reopen a consumed window on demand. A Codex agent therefore has a third toggle, under **Codex Settings → Automatic Usage Resets**, off by default:

- **Redeem a reset credit when this agent hits its usage limit** - spends one credit instead of waiting, then lets the retry above carry on as usual.

It is off by default because credits are finite, expire, and cannot be refunded, and it only fires once per outage against an account that confirms the reset would take effect. See [Usage resets](/usage-dashboard#usage-resets) for the credit list, the manual **Reset now** button, and the full set of conditions.

## Auto Run

An Auto Run batch is where this matters most, because a stalled overnight run wastes the whole night.

An Auto Run task has no chat turn to resend, so the run recovers its own way. When a task fails, Maestro parks the loop rather than aborting it, then resumes it. The run continues from where it stopped, re-reading the document so any task you checked off in the meantime is respected. Which timer resumes it depends on the failure:

- **Rate limits, overload, and spent quotas** - [Auto-Resume on Limit](/autorun-playbooks#auto-resume-on-limit) checks the provider on its own interval.
- **Everything else** - [Auto-Resume After an Error](/autorun-playbooks#auto-resume-after-an-error) resumes after the wait you set for the run.

You can still take over at any time with the run's resume, skip, and abort controls.

A chat tab that fails while an Auto Run is active on the same agent is a separate turn. It gets its own status card and resend, and the run carries on.

<Note>
Auto Run batches that `maestro-cli` runs itself (`maestro-cli playbook`, `maestro-cli run-doc`) do not auto-retry. Resilience is a desktop feature, and the CLI's batch runner reports the failure instead. A run that `maestro-cli auto-run --launch` starts in the desktop app is different: it is a desktop run and retries like one. A prompt sent INTO the running desktop app with `maestro-cli dispatch` is a normal desktop turn and retries like any other.
</Note>

## Tracking it over time

The [Usage Dashboard](/usage-dashboard) (`Cmd+Alt+U` / `Ctrl+Alt+U`) keeps score under **Activity → Resilience**: how many outages Maestro carried your work through, how much downtime it bridged while you were away, the recovery rate, and a per-day timeline split into recovered vs. stopped. Only resolved outages are counted - a countdown still in progress shows on its transcript card, not here.

## See also

- [Provider Notes](/provider-notes) - Claude Code token sources, and what each one draws from when a plan window runs dry
- [Auto Run & Playbooks](/autorun-playbooks) - the batch runner, and how it resumes after a failure
- [Troubleshooting](/troubleshooting) - agent errors that resilience deliberately does not handle
