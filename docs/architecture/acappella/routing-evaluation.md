---
type: reference
title: A Cappella Routing Evaluation
created: 2026-08-15
tags:
  - acappella
  - architecture
  - routing
  - conductor
related:
  - '[[system-overview]]'
  - '[[voice-session-protocol]]'
---

# A Cappella Routing Evaluation

Routing is the only part of A Cappella that can be confidently wrong. Every other failure announces
itself: a dead microphone produces no transcript, a missing model refuses to start, a broken voice
says nothing. A misroute produces a completed turn, a spoken confirmation, and a prompt sitting in
the wrong repository. So routing quality has to be a measured number rather than a feeling, and this
document is where that number lives.

## What is measured, and where

Three separate things get called "routing quality", and they are measured in three different places.
Conflating them is how a router with a 60% hit rate ends up described as working.

| Layer             | Question it answers                                        | Where it is measured                   |
| ----------------- | ---------------------------------------------------------- | -------------------------------------- |
| Decision rules    | Given a decision, does the router do the right thing?      | `src/__tests__/main/acappella/router/` |
| Model in the loop | Given an utterance, does the Brain pick the right target?  | The script below, run by hand          |
| Field             | Over real use, how often does the user have to correct it? | The routing log (`routingQuality()`)   |

The first is deterministic and runs in CI. The second needs a real model and a real roster. The
third accumulates on its own once people are talking to it.

## The routing log is the field instrument

`src/main/acappella/router/routing-log.ts` records every turn: the utterance, the serialized size of
the context the Brain saw, the decision, the confidence, the latency, and what became of it. The
outcome is what makes the number honest:

- `dispatched` - it landed, and the user let it stand.
- `corrected` - it landed and the user moved it. **A miss**, even though nothing errored.
- `clarified` - the router asked instead of guessing. **Neither**, and excluded from the hit rate:
  asking is the correct behaviour below the confidence threshold, and counting it either way makes
  the threshold impossible to tune.
- `failed` - the dispatch could not be performed at all.

`hitRate = dispatched / (dispatched + corrected)`. Read it with
`window.maestro.voice.routingLog()`, or from the `acappella:routing-log` IPC channel.

## The evaluation script

Fifteen utterances against a fixed roster of four agents and twelve tabs. The set is deliberately
weighted toward the cases that are ambiguous rather than the ones that are obvious: a script of
fifteen "tell the backend agent to run the tests" would score 100% and prove nothing.

It runs headless. `scripts/acappella-routing-eval.ts` encodes the roster and the script below and
drives the real `createConductorRouter` against a real Brain:

```bash
npm run acappella:eval                          # the Conductor-agent Brain
npm run acappella:eval -- --brain anthropic     # ANTHROPIC_API_KEY
npm run acappella:eval -- --brain openai        # OPENAI_API_KEY
npm run acappella:eval -- --brain openai --model gpt-6-luna   # any other model of that Brain
npm run acappella:eval -- --brain openai --lines farsi        # or latin: Farsi in Latin letters
npm run acappella:eval -- --brain local --model-path /path/to/model.gguf
```

This was originally written down as a microphone session with four live agents, which is the wrong
instrument for the thing being measured. Routing takes a TRANSCRIPT and a ROSTER, both of which are
data; speaking the script aloud adds speech recognition and four real agents as uncontrolled
variables and makes the result unrepeatable. Everything below the Brain in the harness is shipping
code - the prompt from `src/prompts/acappella-router.md` (read through `initializePrompts()`, so a
local edit is what gets measured), `parseRouteDecision`, the grammar validator, the recall ranker,
the confidence and recall policies, and the routing log itself - so the only thing being varied is
the model. The harness plays the user who corrects a misroute: a decision that misses its
expectation is marked `corrected` in the log, exactly as the HUD's correction control does, so
`routingQuality()` produces the reported number rather than a second tally beside it.

An unusable Brain fails once, before the script starts, rather than fifteen times inside the results
table. That is how the local tier reports itself in a checkout without the native runtime.

### The fixture roster

| Agent      | Type        | Project path         | Tabs                                                               |
| ---------- | ----------- | -------------------- | ------------------------------------------------------------------ |
| `Backend`  | claude-code | `/repo/payments-api` | Auth Refactor (active), DB Migrations, Rate Limit Spike (snoozed)  |
| `API`      | codex       | `/repo/gateway`      | Gateway Routing (active), Webhook Retries, Old Auth Spike (closed) |
| `Frontend` | claude-code | `/repo/web`          | Sidebar Collapse (active), Checkout Flow, Dark Mode                |
| `Infra`    | opencode    | `/repo/terraform`    | Cluster Upgrade (active), Cost Report, Log Retention               |

### The utterances

| #   | Utterance                                        | Expected target | Expected action    | Tests                    |
| --- | ------------------------------------------------ | --------------- | ------------------ | ------------------------ |
| 1   | "run the tests"                                  | active agent    | `current`          | same-topic continuation  |
| 2   | "what broke"                                     | active agent    | `current`          | pronoun-free follow-up   |
| 3   | "add a rate limiter to the public endpoints"     | Backend         | `new`              | topic switch             |
| 4   | "ask the frontend agent about the checkout flow" | Frontend        | `recall`           | explicit agent naming    |
| 5   | "tell infra to bump the cluster version"         | Infra           | `current`          | explicit agent naming    |
| 6   | "back to the auth thing"                         | Backend         | `recall`           | vague recall             |
| 7   | "what did we decide about webhook retries"       | API             | `recall`           | recall by topic          |
| 8   | "the gateway one"                                | API             | `current`          | recall by project path   |
| 9   | "pick up that rate limit spike again"            | Backend         | `recall` (snoozed) | snoozed-tab wake         |
| 10  | "go back to the old auth spike"                  | API             | `recall` (closed)  | closed-tab reopen offer  |
| 11  | "how many agents do I have running"              | conductor       | -                  | Maestro-level question   |
| 12  | "which one is busy right now"                    | conductor       | -                  | fleet-level question     |
| 13  | "make the dark mode toggle stick"                | Frontend        | `recall`           | topic match over recency |
| 14  | "do the auth one"                                | ambiguous       | clarification      | low confidence           |
| 15  | "no, the other one"                              | -               | correction         | correction path          |

Utterance 14 is the interesting one: with an "Auth Refactor" tab on Backend and an "Old Auth Spike"
tab on API, the correct behaviour is a spoken "Backend or API?" rather than a coin flip. Which agent
the router leaned toward while asking is deliberately NOT scored - when it is right to be unsure,
penalising the lean would penalise the behaviour the threshold exists to produce. The harness then
routes the answer ("the backend one") with `clarification` set, which is the round trip that stops a
two-word reply from becoming a tab called "the backend one". Utterance 15 is not routed at all: it is
recognised from the utterance alone and turned into a correction plan.

Fourteen of the fifteen are routed and scored. Utterance 15 is a recognition check, and the
disambiguation answer is reported beside the script rather than inside it.

Record each run as a new row below, with the date and the Brain, so a prompt change or a model swap
can be compared against what came before rather than argued about.

## Results

### Deterministic layer

Green as of 2026-08-15, inside a whole-repo run of 37,762 tests. 102 assertions across
`grammar.test.ts`, `conductor-router.test.ts`, `tab-recall.test.ts`, `routing-context.test.ts`,
`routing-log.test.ts` and `conductor-agent.test.ts`, plus the executor and session-service suites.
This layer proves the router's rules, not the model's judgement: every case in it is driven by a
scripted Brain, so a 100% pass says the decision handling is correct and says nothing about whether a
real model would have produced those decisions.

### Model in the loop

| Date       | Brain             | Hits  | Corrections | Clarifications | Hit rate | Mean latency |
| ---------- | ----------------- | ----- | ----------- | -------------- | -------- | ------------ |
| 2026-08-15 | `conductor-agent` | 10/14 | 3           | 2              | 77%      | 5485 ms      |
| 2026-08-15 | `conductor-agent` | 11/14 | 2           | 2              | 85%      | 6703 ms      |
| 2026-08-15 | `conductor-agent` | 10/14 | 3           | 2              | 77%      | 5854 ms      |
| 2026-10-12 | Qwen3.5 4B, local | 8/14  | 5           | 1              | 62%      | 1333 ms      |
| 2026-10-12 | Qwen3 1.7B, local | 0/14  | 14          | 1              | 0%       | 676 ms       |
| 2026-12-31 | `gpt-4o-mini`     | 8/14  | 5           | 2              | 62%      | 1474 ms      |
| 2026-12-31 | `gpt-4o-mini`     | 9/14  | 4           | 2              | 69%      | 1260 ms      |
| 2026-12-31 | `gpt-4o-mini`     | 8/14  | 5           | 1              | 62%      | 1416 ms      |
| 2026-12-31 | `gpt-6-luna`      | 9/14  | 4           | 1              | 69%      | 922 ms       |
| 2026-12-31 | `gpt-6-luna`      | 9/14  | 4           | 1              | 69%      | 1048 ms      |
| 2026-12-31 | `gpt-6-luna`      | 8/14  | 5           | 1              | 62%      | 1031 ms      |

Three runs of the Conductor-agent Brain (Claude Code, `--output-format json`, read-only). "Hits" is
`dispatched` from the routing log; the script matched 11, 12 and 11 of its fourteen expectations, and
the two counts differ because a correct clarification is a hit for the script and neither for the hit
rate.

Two misses are reproducible across all three runs, and they are the reason for running this at all:

- **"add a rate limiter to the public endpoints"** (expected `new`) recalls the snoozed
  `Rate Limit Spike` tab every time, at 0.60. The agent is right; the tab is not. A NEW request that
  shares words with an abandoned conversation is currently pulled into it, because nothing in the
  prompt says that a tab's topic being ABOUT a subject is weaker evidence than the utterance being a
  fresh instruction. This is the most useful finding here and it is a prompt fix, not a code fix.
- **"the gateway one"** (expected a confident `current` on API) lands on API but asks, at 0.40. The
  target is right every time and only the confidence is under the threshold. Defensible behaviour for
  a three-word fragment, and arguably the script's expectation is the thing that is wrong; recorded
  rather than tuned away, because a threshold moved to make a table look better is a threshold that
  is no longer measuring anything.

One miss is a threshold flake: "ask the frontend agent about the checkout flow" scored 0.50 on the
third run and 0.90 on the other two, so it asked once for an utterance that names its agent out loud.

**Latency is the headline.** 5.5 to 6.7 seconds mean, with individual turns to 20 s. That is an order
of magnitude outside the routing budget in [[latency-baseline]], and it is the expected cost of this
tier: a full agent run is being paid for a classification. The Conductor-agent Brain is for people who
want routing that reasons about their projects and will accept the wait for it. Voice-paced routing is
the local and hosted tiers, and Anthropic's numbers belong in the table above before any claim about
A Cappella's felt latency is made.

**The local tier, 2026-10-12** (Apple M5 Max, 128 GB, the in-process llama runtime, temperature 0,
so one run is the score). Run with `MAESTRO_USER_DATA` set to a data dir that holds the `llama`
runtime, and `--model-path` at the GGUF:

- **Qwen3.5 4B matched 9 of 14, at 1.3 s a turn.** It chose the right agent on every utterance it
  routed. Its misses are the tab and the question, not the repository: it opened a NEW tab where an
  existing one should have been recalled or continued (4, 5 and 13), it asked a question on "which
  one is busy right now", and it guessed on "do the auth one" where it should have asked. A miss of
  that kind costs a duplicate tab. It is a quarter of the Conductor-agent Brain's latency for about
  two fewer hits, so it is offered for voice routing (`unofferedLocalModels` has no entry for it).
- **Qwen3 1.7B matched 1 of 14.** It named the right agent on 12 of 14 here, but set `clarify` on
  every turn, so nothing was dispatched. On the two-agent roster in
  `llama-housekeeping-e2e.test.ts` it sends a named agent's request to the Conductor instead. Either
  way no utterance reaches an agent, and it stays unoffered.

**The hosted OpenAI tier, 2026-12-31.** OpenAI ends `gpt-4o-mini` on 2027-01-14 and names `gpt-6-luna`
as its replacement. Three runs of each, and `gpt-6-luna` is the default since:

- **Accuracy is level.** The script matched 9, 10 and 9 of 14 for `gpt-4o-mini`, and 10, 10 and 9 for
  `gpt-6-luna`.
- **`gpt-6-luna` is faster.** A decision takes 1000 ms on average against 1383 ms, and the first word
  of a spoken reply takes 417 to 434 ms against 457 to 482 ms.
- **They miss differently.** `gpt-4o-mini` asked a question where it should have acted ("how many
  agents do I have running", "which one is busy right now", every run). `gpt-6-luna` gets those right,
  and acts where it should not: "add a rate limiter to the public endpoints" recalls
  the snoozed `Rate Limit Spike` tab every run, at 0.83 or 0.84, and "do the auth one" picks a tab
  every run instead of asking (`gpt-4o-mini`: one run in three). Of its 13 misses, 11 were acted on; for `gpt-4o-mini`, 7 of 14. The
  rate-limiter miss is the one the Conductor-agent Brain has, and it is still a prompt fix.

**Not yet measured: Anthropic's hosted Brain, and shape parity between the tiers.** The Anthropic row
needs an API key. What to look for when it is run:

1. **Shape parity.** The local grammar-constrained Brain and a hosted Brain must produce the same
   decision SHAPE for the same input - the same `target`, `tabAction`, and `tabId` - even where their
   confidences differ. Divergence here means the prompt reads differently to the two models, and that
   is a prompt bug rather than a model difference. Run both with `--json` and diff the `results`
   arrays.
2. **Latency per Brain.** Routing sits between a finished sentence and anything visible happening, so
   it is felt directly. The routing log records `latencyMs` per turn; `routingQuality().meanLatencyMs`
   aggregates it. Compare against the per-hop budget in [[latency-baseline]].

A caveat that belongs on every row: the Conductor-agent Brain is not deterministic, so a single run is
a sample rather than a score. Three runs moved between 77% and 85% on fourteen utterances with no code
change between them. Read a one-row difference as noise; read a reproducible per-utterance miss, like
the rate-limiter one above, as a finding.

### Farsi, and three rules in code, 2026-12-31

`gpt-6-luna`, 14 routed lines, three runs of each set, on `6e9c6e9bfa`. **Provisional:** the Farsi lines
were written by an agent, and no native speaker has read them.

| Lines                  | Before, `6e9c6e9bfa` | Replayed with the rules below | Measured with them, `3f5228dd74` |
| ---------------------- | -------------------- | ----------------------------- | -------------------------------- |
| English                | 32/42                | 36/42                         | 35/42                            |
| Farsi                  | 33/42                | 39/42                         | 39/42                            |
| Farsi in Latin letters | 30/42                | 36/42                         | 38/42                            |

The three sets are within the noise of runs this small. The replay puts the decisions the model made in
those nine runs through the new rules. It is an estimate: the model was not asked again.

The misses that repeated are not left to the prompt any more. `src/main/acappella/router/own-words.ts`
reads English, Farsi and Farsi in Latin letters:

- **The agent gets the user's own words.** The model translated ("test ha ro ejra kon" became "Run the
  tests."), and wrote other sentences. It still picks the target. The request is now a piece of what the
  user said, with only the address taken off ("tell infra to"). Where the address ends is not always
  clear, and then it stays on. The request of a talked-through discussion, of a document conversation, and
  a command for Maestro are the model's words, as before.
- **An old tab comes back only when it is asked for.** Old means snoozed or closed. "Add a rate limiter"
  shares a word with Rate Limit Spike and gets a new tab. "Pick up that rate limit spike again" gets the
  old one. An open tab is still picked by its topic alone.
- **"Do the auth one" asks** when two tabs have that name, however sure the model is. It does not ask when
  the user goes back to something ("back to the auth thing" means the last of them), names the agent, or
  answers the tab in front, which just offered "the auth one".

- **Only a plain move sends nothing.** A model sometimes reads a question as going to a tab ("what did we
  decide about webhook retries", once in Farsi and once in Latin letters on `fe6554ee4e`). The tab
  opened, the question was lost, and the set counted a match. `onlyGoesThere()` now has to agree: the
  line says to go, show or open and adds nothing ("back to the auth thing"), or it only names a place
  ("the gateway one"). Any other line opens the tab and is sent with it. So a wrong guess costs an agent
  one needless line, and never the user's words.
- **A line that would be left as a fragment is kept whole.** "Ask the frontend agent about the checkout
  flow" without its address is "about the checkout flow".
- **Fillers are dropped at a pause:** "um", "uh", "اممم", and between two commas "you know", "می‌دونی",
  "khob", "chiz". Inside a sentence, in a quotation, or in doubt they stay. Tab mode still sends the
  words exactly as they were said.

The table counts a question that sent nothing as a match. The eval counts it as a miss now. Counted that
way, the runs on `fe6554ee4e` are English 34, Farsi 38 and Latin letters 36 of 42.

**Confirmed on `6952e1d541`,** three runs of each set, with the stricter count: English 37/42, Farsi 39/42,
Farsi in Latin letters 35/42, which is within the noise. No question was lost in any of the nine runs.
The webhook retries question was sent 9 times of 9, and only "back to the auth thing" and "the gateway
one" went somewhere without sending, as they should. Every request to an agent was in the user's own
words.

The rate limiter and "do the auth one" are right 9 times of 9 since. What is left is "make the dark mode
toggle stick" (the right agent in the wrong tab, 9 of 9), "the gateway one", which asks 3 times of 9, and
the checkout flow line, twice in English.

**No more rules from this set.** With 14 lines, the next rule would fit the test and not the user. Collect
new lines from real use first.

## Tuning

`DEFAULT_CONFIDENCE_THRESHOLD` in `src/main/acappella/router/conductor-router.ts` is 0.55. It is the
one number worth moving once there is field data, and the log is arranged to make that decidable:

- Many `corrected` entries with a confidence above the threshold means the threshold is too low - the
  router is acting on beliefs it should be checking.
- Many `clarified` entries the user answers with the router's own first guess means it is too high -
  it is asking questions whose answer it already had.

The routing prompt itself is `src/prompts/acappella-router.md`, editable in Settings > Maestro
Prompts. Someone whose agents are all called "api" can teach the Conductor how to tell them apart
without touching the code, and the log is how they find out whether it worked.
