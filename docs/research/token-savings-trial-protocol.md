---
type: research
title: Token savings trial, protocol
created: 2026-12-30
tags:
  - token-proxy
  - local-models
related:
  - '[[token-optimization-analysis]]'
  - '[[token-optimization-progress]]'
  - '[[token-proxy-replay-2026-11]]'
---

# Token savings trial, protocol

This page fixes how the trial is run and judged. It was committed before the first final run. The
commit that adds it also adds `scripts/analyze-token-trial.mjs`, which holds the same rules as code.
From that commit on, nothing in this page, the harness, the tasks, the proxy or the analysis changes
to suit a result. A change that cannot be avoided goes under [Deviations](#deviations), with its reason
and what it touched.

## Questions

1. Does `compress-early` make a Claude Code task cheaper than no compression, and does the task still
   come out right? This is the primary question.
2. The same for `compress`. This is the second question.
3. What do RTK, context-mode, and RTK plus context-mode plus `compress-early` do to the same tasks?
   These arms are descriptive: they are reported and get no verdict on the product.

"It does not save" is a valid answer and is reported in the same place and as plainly as a saving.

## Arms

Every run goes through the product's own proxy service, so the control pays for the same path.

| Arm                     | Proxy mode     | Retrieve tool | RTK hook | context-mode plugin |
| ----------------------- | -------------- | ------------- | -------- | ------------------- |
| `passthrough` (control) | passthrough    | no            | no       | no                  |
| `compress`              | compress       | yes           | no       | no                  |
| `compress-early`        | compress-early | yes           | no       | no                  |
| `rtk`                   | passthrough    | no            | yes      | no                  |
| `context-mode`          | passthrough    | no            | no       | yes                 |
| `stack`                 | compress-early | yes           | yes      | yes                 |

The two proxy arms run as the product ships them, with the retrieve tool bound and no local model.
RTK is 1.1.0 and context-mode is 2.2.25.

## Models and CLI

- Opus (`opus`, `claude-opus-5-6`) is the primary model. Haiku (`haiku`, `claude-haiku-5-5`) is secondary.
- Claude Code 2.1.358 for the whole trial, held by `CLAUDE_REAL_BIN`. No user settings, hooks, plugins,
  connectors or `CLAUDE.md` are loaded. Bash runs in Claude Code's sandbox, the same in every arm.

## Tasks

25 tasks in one generated project (`src/__tests__/fixtures/token-trial/`), in three sets.

| Set       | Tasks | What one is                                                                                                  | What it measures                                      |
| --------- | ----- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| `free`    | 12    | One prompt, solved the agent's own way, about 3 requests on Opus                                             | Cost and quality of a short task                      |
| `session` | 12    | Six prompts in one conversation: five of the free tasks, then a question about an output read near the start | Cost and quality when old outputs stay in the context |
| `fixed`   | 1     | Ten turns that name each command and each answer                                                             | Cost with the model's choices held still              |

The free and session tasks together are the group **all-free**. Its result is the primary one. The two
sets are also reported apart, and the fixed session is always apart from both.

A check that the agent cannot see decides pass or fail after the agent ends. A session passes only when
all six of its steps do. Every check is proven to accept a right solution, and to refuse an untouched
project and a plausible mistake (`token-trial-tasks.test.ts`).

## Order

A block is one model, task and repetition. The arms of a block run next to each other in random order,
and the blocks of a repetition run in random order. Both are drawn from the seed `final-1`, so a restart
gives the same order. Six runs go at the same time. Each arm and model first gets warm-up turns until one
reads the prompt cache.

## Sample size

Fixed in advance:

| Model | Arms                                        | Tasks                | Repetitions | Runs      |
| ----- | ------------------------------------------- | -------------------- | ----------- | --------- |
| Opus  | `passthrough`, `compress`, `compress-early` | 12 free, 12 sessions | 20          | 1,440     |
| Opus  | `rtk`, `context-mode`, `stack`              | 12 free, 12 sessions | 10          | 720       |
| Opus  | all six                                     | the fixed session    | 10          | 60        |
| Haiku | all six                                     | all 25               | 10          | 1,500     |
|       |                                             |                      | **Total**   | **3,720** |

Why these numbers:

- **More tasks, not more repetitions.** The aim is a 99% cost interval no wider than plus or minus 5%.
  Twelve free tasks cannot give it for `compress-early` on Opus: the cost ratio differs from task to task,
  and no repetition removes that. The sessions double the number of tasks. They also test what the short
  tasks cannot, which is an output that was shortened many requests before it is needed.
- **Quality.** With 480 pairs on Opus and every run right, the bound on the loss is -0.8 points. It stays
  inside the margin with up to 14 more failures than a control that never fails, if they are spread over
  the tasks.
- **Haiku is too uneven for the quality margin.** It fails some runs, in the control arm too. With 240 pairs its
  bound sits about 8 points below the measured difference, so `not shown to be as good` is the likely
  result for an arm that changes nothing. Its pass rates are there to show a large loss, not to prove none.

The variance comes from the two pilots, 36 pairs of each set for each arm on Opus. "Within" is the
standard deviation of the log cost ratio between repetitions of one task, "between" is the one between
tasks. The half width is that of the 99% interval, from the t distribution.

| Arm              | Set          | Within | Between | Half width, 10 repetitions | 20       | 40   |
| ---------------- | ------------ | ------ | ------- | -------------------------- | -------- | ---- |
| `compress-early` | free         | 0.084  | 0.065   | 6.5%                       | 6.2%     | 6.1% |
| `compress-early` | session      | 0.059  | 0.042   | 4.2%                       | 4.1%     | 4.0% |
| `compress-early` | **all-free** |        |         | 3.5%                       | **3.3%** | 3.3% |
| `compress`       | free         | 0.090  | 0.015   | 2.9%                       | 2.3%     | 1.9% |
| `compress`       | session      | 0.065  | 0.029   | 3.3%                       | 3.0%     | 2.8% |
| `compress`       | **all-free** |        |         | 2.0%                       | **1.7%** | 1.5% |

So a true change smaller than about 3% can end as `no clear difference`. The set of free tasks on its own
stays wider than 5% for `compress-early`, and is reported so.

## Measures

For each run, from the usage the provider reports on every request: cost at list price
(`resolveModelPricing()`), input, cache writes with the 5-minute and 1-hour kinds apart, cache reads and
output. Also requests, tool calls, repeated reads of the same file or command, retrievals, results the
proxy shortened, wall time, and pass or fail with its reason. Token counts are the provider's own. The
proxy's estimate at 4 characters per token is stored and is not used for any result.

## Analysis

`node scripts/analyze-token-trial.mjs <results.jsonl>` does all of this. Its seed is fixed, so it gives
the same numbers each time.

### Cost

- Each run is paired with the control's run of the same model, task and repetition. The unit is the
  logarithm of the ratio of their costs.
- These are averaged for each task, and then over tasks. Every task has one vote, whatever it costs. The
  result is given as a ratio: 0.90 is 10% cheaper than the control.
- The 99% interval comes from a bootstrap that draws whole tasks, 100,000 times. In the group all-free
  the short tasks and the sessions are each drawn from their own kind. Each draw is divided by its own
  standard error (the bootstrap-t), because the plain bootstrap interval is too narrow with a dozen
  tasks.
- The verdict is `cheaper` when the whole interval is below 1, `dearer` when it is all above 1, and
  `no clear difference` otherwise.
- The ratio of the two dollar totals stands beside it, without an interval.
- The fixed session is one script, so its interval is drawn from its repetitions. It holds for that
  script and says nothing of others.

### Quality

- The measure is the arm's pass rate minus the control's, over the same pairs.
- Its lower 95% bound is the lower of two: a bootstrap that draws whole tasks, which sees failures that
  sit in one task, and Newcombe's score interval, which keeps its width when every run passes. Both are
  the lower end of a two-sided 95% interval.
- An arm is `not inferior` when that bound is above -5 points. Otherwise it is `not shown to be as good`,
  which is not the same as worse.
- The fixed session has no quality result. Its check says only whether the agent kept to the script. A
  run that did not stays in the cost data, and the report gives their number.

### What may be claimed

| Claim                             | Needs, on Opus, in the group all-free    |
| --------------------------------- | ---------------------------------------- |
| "Saves without breaking anything" | `cheaper` and `not inferior`             |
| "Costs more"                      | `dearer`                                 |
| "No measured saving"              | `no clear difference`, with the interval |

The same rule is applied to `compress-early` first and to `compress` second. Everything else (the sets
apart, Haiku, the other arms, the fixed session, every measure but cost and pass rate) is secondary. It
is reported with its interval, not corrected for the number of comparisons, and carries no claim on its own.

## Runs that are not comparable

- A run is not comparable when it ended in a provider error or a timeout (10 minutes a turn), when its arm
  was not in effect, when a request has no usage, or when it started on a cold cache. The harness decides
  this before it looks at the answer.
- Such a run is tried again at the next start of the harness, at most three times. A run that passed or
  failed is never run again.
- A cell that is still empty after that is listed with its reason, and its pair is left out.
- If an arm has 2% more empty cells than the control, the quality result is given a second time with the
  empty cells counted as failures.

## Stopping

- There is no stop on a good or a bad look. Cost ratios and pass rates by arm are not read until every
  planned cell is filled or listed. Progress is watched by the number of runs, their total cost and the
  reasons of runs that are not comparable.
- The trial pauses when the account passes 80% of its weekly use, or the provider refuses for a usage
  limit. It goes on from the results file after the reset.
- A fault in the harness stops the trial. It is repaired, written under Deviations, and every run it
  touched in any arm is run again.

## How to run it

Both starts write to the same folder. The second adds repetitions for three arms and skips what the first
did, and an interrupted start is repeated as it is.

```bash
npm run build:cli
export MAESTRO_TOKEN_TRIAL=1 MAESTRO_TOKEN_TRIAL_SEED=final-1 MAESTRO_TOKEN_TRIAL_CONCURRENCY=6
export MAESTRO_TOKEN_TRIAL_DIR=<one folder for the final data>
export MAESTRO_TOKEN_TRIAL_CONTEXT_MODE_DIR=<context-mode 2.2.25>
export CLAUDE_REAL_BIN=$HOME/.local/share/claude/versions/2.1.358
SHORT=fix-refund-rounding,fix-csv-quotes,fix-weekend-arrivals,add-gift-wrap,rename-percent-of,slowest-deploy-step,cold-room-pallets,reserved-stock,double-charges,skipped-migration,fix-seconds-timeout,review-rename
SESSIONS=$(printf 'session-%02d,' $(seq 1 12)); SESSIONS=${SESSIONS%,}
TRIAL=src/__tests__/main/local-models/proxy/token-savings-trial-e2e.test.ts

MAESTRO_TOKEN_TRIAL_MODELS=opus,haiku MAESTRO_TOKEN_TRIAL_REPETITIONS=10 \
  MAESTRO_TOKEN_TRIAL_TASKS=fixed-session,$SHORT,$SESSIONS npx vitest run $TRIAL
MAESTRO_TOKEN_TRIAL_MODELS=opus MAESTRO_TOKEN_TRIAL_REPETITIONS=20 \
  MAESTRO_TOKEN_TRIAL_ARMS=passthrough,compress,compress-early \
  MAESTRO_TOKEN_TRIAL_TASKS=$SHORT,$SESSIONS npx vitest run $TRIAL
```

## Known limits, before any result

- One machine, one CLI version, one provider, and tasks written for this trial in one small project. No
  Codex.
- **`compress` has little to act on here.** It shortens a result only once it is old, and of the outputs in
  these tasks it shortens the two JSON lists alone, without leaving anything out. An agent that filters such
  a list never gives it the chance. So its result on the free tasks is mostly the cost of carrying the
  retrieve tool. The report gives the number of results it shortened beside every figure, and must not
  present `not inferior` as proof for text it never touched.
- `compress-early` cuts a command's output to an excerpt from about 10,000 characters. File reads and
  `git diff` are never cut that way, and a failed command is left whole.
- The sessions are built from the free tasks, so the two sets are not independent evidence.
- Every task has one vote, so the ratio is not a forecast of a bill. The dollar ratio is closer to one, for
  this mix of tasks only.

## Pilot data

No pilot run enters the final data, and the final runs use another seed and folder. What the pilots were
used for: to repair the harness, to replace two tasks that were too easy (chosen on the control arm alone),
to add the sessions, and to size the trial. The control passed every task 3 of 3 times on Opus, so none was
dropped.

Their results are known to the author of this page and are given here so that a reader can judge the rules
with that in mind. They are three repetitions on Opus, and not a result.

| Arm              | Cost ratio, free | Session | All-free (99%)         | Passed | Runs with something shortened, sessions |
| ---------------- | ---------------- | ------- | ---------------------- | ------ | --------------------------------------- |
| `passthrough`    | 1                | 1       | 1                      | 72/72  | 0/36                                    |
| `compress`       | 1.025            | 1.011   | 1.018 (0.988 to 1.049) | 72/72  | 1/36                                    |
| `compress-early` | 1.039            | 1.020   | 1.030 (0.990 to 1.074) | 72/72  | 34/36                                   |

On the fixed session `compress-early` cost 0.693 of the control and `compress` 1.084. The agent there never
needs what was cut.

## Deviations

No change to the design, the tasks, the arms, or the analysis.

- **2026-12-31, 01:06 UTC, cleanup of the first start.** All 3,000 runs of the first start were done and
  written. Then the `afterAll` hook of the harness, which stops the proxy and deletes the temporary folders,
  went past its 10 second limit, so the start ended as a failure. The folders were gone and no process was
  left. The first start was repeated as it is, found nothing to run, and the second start followed. No run
  was touched, so none was run again and the harness was not changed. The second start ended normally at
  02:30 UTC.

All 3,720 planned cells are filled, each at its first try, and none is listed as not comparable. The per-run
record is [`data/token-savings-trial-2026-12.jsonl`](data/token-savings-trial-2026-12.jsonl). The full
file is larger than 5 MB and stays out of the repository. The analysis gives the same output from both.
