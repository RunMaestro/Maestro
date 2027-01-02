---
type: report
title: Token savings trial, result
created: 2026-12-30
tags:
  - token-proxy
  - local-models
related:
  - '[[token-savings-trial-protocol]]'
  - '[[token-savings-trial-failures-2026-12]]'
  - '[[token-optimization-analysis]]'
  - '[[token-optimization-progress]]'
  - '[[token-proxy-replay-2026-11]]'
---

# Token savings trial, result

**No: this trial measured no net saving from Maestro's token proxy.** On Opus, `compress-early` cost 1.022
times the control (99% interval 0.986 to 1.061) and `compress` 1.009 times (0.996 to 1.020). Both intervals
include 1, so neither mode is shown to save and neither is shown to cost more. No quality loss was found on
Opus: each mode passed 479 of 480 runs, the same as the control. On Haiku, `compress-early` cost more, 1.113 times
(1.046 to 1.209), and its pass rate is not shown to be as good. `compress` shortened something in only 5 of its
480 Opus runs, so its result says little about shortened text. The claim "saves without breaking anything"
is not supported.

The rules were fixed before the first final run, in the [protocol](token-savings-trial-protocol.md). 3,720
runs were made on 2026-12-30 and 31 for $772.47 at list price. Every planned cell is filled.

## The verdicts

The protocol allows a claim about the product only from Opus, in the group all-free (12 short tasks and 12
sessions of six prompts).

| Mode             | Cost                  | Quality        | What may be said                                  |
| ---------------- | --------------------- | -------------- | ------------------------------------------------- |
| `compress-early` | `no clear difference` | `not inferior` | No measured saving. Ratio 1.022 (0.986 to 1.061). |
| `compress`       | `no clear difference` | `not inferior` | No measured saving. Ratio 1.009 (0.996 to 1.020). |

For these tasks the intervals leave room for a saving of at most 1.4% from `compress-early` and 0.4% from
`compress`. They leave room for an extra cost of up to 6.1% and 2.0%.

## How to read the tables

- **Cost ratio:** the cost of the arm divided by the cost of the control (`passthrough`) for the same task and
  repetition. Below 1 is cheaper. Every task has one vote. The interval is 99%.
- **Dollar ratio:** the two totals divided. It has no interval.
- **Pass difference:** the arm minus the control, in points. The interval is 95%. `not inferior` needs its lower
  end above -5. `not shown to be as good` is not the same as worse.
- **Token columns** are means for a run, as the provider reported them. All cache writes were of the 1-hour
  kind.
- `rtk`, `context-mode` and `stack` (both of them plus `compress-early`) have 10 repetitions on Opus, and the
  control has 20. The ratios compare the same repetitions. The means use all runs of each arm.
- Only the two rows under "The verdicts" carry a claim. All else is secondary and not corrected for the number of
  comparisons.

## Opus, all-free

| Arm              | Pairs | Cost ratio (99% interval) | Cost verdict        | Dollar ratio | Passed  | Control passed | Pass difference, points (95% interval) | Quality verdict |
| ---------------- | ----- | ------------------------- | ------------------- | ------------ | ------- | -------------- | -------------------------------------- | --------------- |
| `compress`       | 480   | 1.009 (0.996 to 1.020)    | no clear difference | 1.010        | 479/480 | 479/480        | 0.0 (-1.0 to +1.0)                     | not inferior    |
| `compress-early` | 480   | 1.022 (0.986 to 1.061)    | no clear difference | 1.030        | 479/480 | 479/480        | 0.0 (-1.0 to +1.0)                     | not inferior    |
| `rtk`            | 240   | 0.992 (0.960 to 1.005)    | no clear difference | 0.994        | 240/240 | 239/240        | +0.4 (-1.2 to +2.3)                    | not inferior    |
| `context-mode`   | 240   | 0.992 (0.936 to 1.048)    | no clear difference | 0.994        | 240/240 | 239/240        | +0.4 (-1.2 to +2.3)                    | not inferior    |
| `stack`          | 240   | 1.026 (0.962 to 1.111)    | no clear difference | 1.030        | 238/240 | 239/240        | -0.4 (-2.6 to +1.6)                    | not inferior    |

Means for a run:

| Arm              | Runs | Cost    | Cache writes | Cache reads | Output | Requests | Repeated reads | Retrievals | Results shortened |
| ---------------- | ---- | ------- | ------------ | ----------- | ------ | -------- | -------------- | ---------- | ----------------- |
| `passthrough`    | 480  | $0.3288 | 28,107       | 308,807     | 2,103  | 8.9      | 0.00           | 0.00       | 0.00              |
| `compress`       | 480  | $0.3320 | 28,583       | 307,767     | 2,086  | 8.8      | 0.00           | 0.00       | 0.01              |
| `compress-early` | 480  | $0.3387 | 27,208       | 363,795     | 2,410  | 10.5     | 0.00           | 0.66       | 0.99              |
| `rtk`            | 240  | $0.3280 | 27,881       | 311,122     | 2,133  | 9.0      | 0.00           | 0.00       | 0.00              |
| `context-mode`   | 240  | $0.3281 | 23,997       | 372,598     | 3,073  | 11.4     | 0.12           | 0.00       | 0.00              |
| `stack`          | 240  | $0.3400 | 24,232       | 401,503     | 3,286  | 12.2     | 0.13           | 0.54       | 0.21              |

### Why `compress-early` did not save

It did what it is built to do, and the agent then spent the gain. Against the control on the same tasks, a mean
Opus run had:

| Part         | Change in tokens | Change in cost |
| ------------ | ---------------- | -------------- |
| Cache writes | -900             | -$0.0072       |
| Cache reads  | +54,988          | +$0.0110       |
| Output       | +307             | +$0.0061       |
| **Total**    |                  | **+$0.0100**   |

The agent made 1.6 more requests a run, in part to get cut text back, and each request reads the whole context
again. This table explains the mean. It is not a test, and the interval of the total cost includes no change.

### Short tasks and sessions apart

| Arm              | Short tasks: cost ratio (99%) | Short: passed, control | Sessions: cost ratio (99%) | Sessions: passed, control |
| ---------------- | ----------------------------- | ---------------------- | -------------------------- | ------------------------- |
| `compress`       | 1.006 (0.981 to 1.023)        | 240, 240 of 240        | 1.012 (0.996 to 1.031)     | 239, 239 of 240           |
| `compress-early` | 1.009 (0.944 to 1.079)        | 240, 240 of 240        | 1.036 (0.996 to 1.088)     | 239, 239 of 240           |
| `rtk`            | 0.987 (0.901 to 1.009)        | 120, 120 of 120        | 0.997 (0.978 to 1.011)     | 120, 119 of 120           |
| `context-mode`   | 1.002 (0.894 to 1.101)        | 120, 120 of 120        | 0.983 (0.921 to 1.072)     | 120, 119 of 120           |
| `stack`          | 1.030 (0.915 to 1.206)        | 120, 120 of 120        | 1.022 (0.961 to 1.134)     | 118, 119 of 120           |

No arm has a measured saving in either set. Every arm is `not inferior` in both, except `stack` in the sessions: the
lower end of its pass difference is -5.1 points, so it is not shown to be as good there.

## Haiku, all-free

Haiku is the second model. The control itself failed 39 of 240 runs, so the quality intervals are wide.

| Arm              | Pairs | Cost ratio (99% interval) | Cost verdict        | Dollar ratio | Passed  | Control passed | Pass difference, points (95% interval) | Quality verdict         |
| ---------------- | ----- | ------------------------- | ------------------- | ------------ | ------- | -------------- | -------------------------------------- | ----------------------- |
| `compress`       | 240   | 0.994 (0.965 to 1.016)    | no clear difference | 0.998        | 211/240 | 201/240        | +4.2 (-2.1 to +10.4)                   | not inferior            |
| `compress-early` | 240   | 1.113 (1.046 to 1.209)    | dearer              | 1.160        | 197/240 | 201/240        | -1.7 (-8.8 to +5.1)                    | not shown to be as good |
| `rtk`            | 240   | 0.998 (0.981 to 1.029)    | no clear difference | 1.000        | 199/240 | 201/240        | -0.8 (-7.5 to +5.9)                    | not shown to be as good |
| `context-mode`   | 240   | 1.151 (1.080 to 1.266)    | dearer              | 1.176        | 196/240 | 201/240        | -2.1 (-8.9 to +4.7)                    | not shown to be as good |
| `stack`          | 240   | 1.230 (1.140 to 1.373)    | dearer              | 1.283        | 179/240 | 201/240        | -9.2 (-16.7 to -1.3)                   | not shown to be as good |

Means for a run:

| Arm              | Runs | Cost    | Cache writes | Cache reads | Output | Requests | Repeated reads | Retrievals | Results shortened |
| ---------------- | ---- | ------- | ------------ | ----------- | ------ | -------- | -------------- | ---------- | ----------------- |
| `passthrough`    | 240  | $0.0147 | 35,081       | 433,069     | 6,607  | 10.7     | 0.00           | 0.00       | 0.00              |
| `compress`       | 240  | $0.0146 | 35,319       | 436,885     | 6,378  | 10.9     | 0.00           | 0.00       | 0.11              |
| `compress-early` | 240  | $0.0170 | 37,163       | 556,847     | 7,986  | 13.1     | 0.00           | 1.30       | 1.69              |
| `rtk`            | 240  | $0.0147 | 34,909       | 434,480     | 6,642  | 10.8     | 0.00           | 0.00       | 0.00              |
| `context-mode`   | 240  | $0.0172 | 32,245       | 654,216     | 8,472  | 16.7     | 0.03           | 0.00       | 0.00              |
| `stack`          | 240  | $0.0188 | 32,480       | 757,083     | 9,462  | 19.0     | 0.05           | 0.17       | 0.36              |

| Arm              | Short tasks: cost ratio (99%) | Short: passed, control | Sessions: cost ratio (99%) | Sessions: passed, control |
| ---------------- | ----------------------------- | ---------------------- | -------------------------- | ------------------------- |
| `compress`       | 0.992 (0.944 to 1.022)        | 119, 116 of 120        | 0.997 (0.948 to 1.031)     | 92, 85 of 120             |
| `compress-early` | 1.049 (0.934 to 1.310)        | 115, 116 of 120        | 1.181 (1.089 to 1.240)     | 82, 85 of 120             |
| `rtk`            | 0.995 (0.976 to 1.042)        | 116, 116 of 120        | 1.000 (0.973 to 1.050)     | 83, 85 of 120             |
| `context-mode`   | 1.132 (1.010 to 1.442)        | 114, 116 of 120        | 1.170 (1.079 to 1.238)     | 82, 85 of 120             |
| `stack`          | 1.177 (1.028 to 1.510)        | 110, 116 of 120        | 1.285 (1.174 to 1.402)     | 69, 85 of 120             |

- `compress-early`, `context-mode` and `stack` cost more than the control here, and their intervals are above 1.
  For `compress-early` that comes from the sessions. On the short tasks its interval includes 1.
- `stack` passed 9.2 points fewer runs, and its interval is below zero.
- `compress` passed 10 more runs than the control. Its interval includes zero, so this is not a gain.

## The fixed session

One script of ten turns that names every command and every answer. The agent never needs what was cut and cannot
react to it. This shows what shortening is worth when it has no side effects, and nothing about real work.

| Arm              | Opus: cost ratio (99%) | Haiku: cost ratio (99%) |
| ---------------- | ---------------------- | ----------------------- |
| `compress`       | 1.084 (1.084 to 1.085) | 1.053 (1.052 to 1.056)  |
| `compress-early` | 0.692 (0.692 to 0.693) | 0.685 (0.010 to 0.718)  |
| `rtk`            | 0.991 (0.990 to 0.991) | 0.992 (0.990 to 0.994)  |
| `context-mode`   | 0.340 (0.340 to 0.340) | 0.390 (0.386 to 0.393)  |
| `stack`          | 0.343 (0.343 to 0.343) | 0.395 (0.392 to 0.398)  |

Means for a run, Opus:

| Arm              | Runs | Cost    | Cache writes | Cache reads | Output | Requests | Repeated reads | Retrievals | Results shortened |
| ---------------- | ---- | ------- | ------------ | ----------- | ------ | -------- | -------------- | ---------- | ----------------- |
| `passthrough`    | 10   | $0.6611 | 58,285       | 902,917     | 701    | 18.0     | 1.00           | 0.00       | 0.00              |
| `compress`       | 10   | $0.7168 | 66,505       | 852,425     | 703    | 18.0     | 1.00           | 0.00       | 1.00              |
| `compress-early` | 10   | $0.4578 | 38,763       | 667,599     | 697    | 18.0     | 1.00           | 0.00       | 3.00              |
| `rtk`            | 10   | $0.6549 | 57,632       | 897,690     | 704    | 18.0     | 1.00           | 0.00       | 0.00              |
| `context-mode`   | 10   | $0.2249 | 14,580       | 470,092     | 703    | 18.0     | 1.00           | 0.00       | 0.00              |
| `stack`          | 10   | $0.2266 | 14,726       | 472,436     | 703    | 18.0     | 1.00           | 0.00       | 0.00              |

- `compress-early` cost 31% less here and context-mode 66% less. **Do not quote these as savings.** With the agent
  free to act, no arm kept a measured saving.
- `compress` cost 8% more. It shortens a result after the provider cached it, so the cache is written again from
  that point: 66,505 tokens written, against 58,285.
- These intervals come from ten repeats of one script. They are narrow because the script hardly varies.
- The low end of the Haiku `compress-early` interval (0.010) is not usable. Two of its ten runs skipped the first
  command and cost 0.61 of the control, the other eight 0.70 to 0.71. All other runs kept to the script.

## Did removed text cause failures?

Every failed run of the proxy arms whose control passed was [read by hand](token-savings-trial-failures-2026-12.md).

- **Proxy alone:** removed text caused none of the 46 failures. Three may be side effects of `compress-early`.
- **Proxy with context-mode (`stack`):** removed text caused 9 of 43. In 4 of the 9 the model asked for the text
  and context-mode cut the reply of the retrieve tool. In the whole arm that happened to 53 of 167 replies. This
  was a product defect: the promise that cut text can be read back did not hold there. It is fixed, see
  [the follow-up](#follow-up-the-two-defects-fixed-and-run-again).

## RTK and context-mode: what they report and what was measured

| Tool         | Its own report, on this machine                        | Cost ratio here, Opus  | Cost ratio here, Haiku |
| ------------ | ------------------------------------------------------ | ---------------------- | ---------------------- |
| RTK          | 28.1% of command output saved (55.6M of 198.0M tokens) | 0.992 (0.960 to 1.005) | 0.998 (0.981 to 1.029) |
| context-mode | 46.0% of bytes kept out                                | 0.992 (0.936 to 1.048) | 1.151 (1.080 to 1.266) |

The two columns do not measure the same thing. The reports count output removed in daily work, and state no cost and
no quality. The ratios are the whole cost of a task here. Neither tool has a measured saving in this trial. On Opus
context-mode wrote about 4,300 fewer tokens to the cache in a run than its control, and spent that on 2.5 more
requests and 971 more output tokens.

## Production data

35 days on the same machine, before this trial, at list price. The machine ran RTK and context-mode, which shorten
output before the proxy sees it. This is a record of use, not a comparison: each mode had other work.

| Mode             | Requests | Spend  | Saved on cache reads | Saved on cache writes (upper bound) | Extra cache rewrites caused       |
| ---------------- | -------- | ------ | -------------------- | ----------------------------------- | --------------------------------- |
| `compress`       | 67,997   | $7,640 | $4.68                | $4.93                               | $24.12 (253 events, 3.24M tokens) |
| `compress-early` | 33,914   | $4,793 | $0.95                | $1.45                               | $0                                |
| `passthrough`    | 70,006   | $5,649 | -                    | -                                   | -                                 |

By this count `compress` lost at least $14.51 (0.19% of its spend), and `compress-early` saved at most $2.40 (0.05%).
The savings are estimated at 4 characters a token, which was up to 1.9 times low in one sample. At 1.9 times,
`compress` still loses. The table does not count extra requests or output, which is where `compress-early` lost its
gain in the trial.

## What was changed because of this result

**Claude:** nothing. The cost interval of `compress` includes no change (0.996 to 1.020), so the text where a user picks the mode stays as it is, and no agent's mode was changed.

**OpenAI route:** this trial does not cover it, so the result above says nothing about it. Two facts from a separate check:

- OpenAI does bill cache writes on newer models. GPT-5.6 and later pay 1.25 times the input price for a 30-minute
  write ([OpenAI, prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)). GPT-5.5 and earlier
  pay nothing extra. The proxy does not read `cache_write_tokens` from an OpenAI answer and records a write as 0, so
  its cost figures for those models are too low when a write is billed. Codex on a subscription reported 0 write
  tokens in all 3,584 usage records of 4 days on this machine.
- In production, the 116 `compress` requests that newly shortened something had 80.3% of their input in the cache. The
  other 3,769 had 95.6% (requests over 20,000 input tokens). This agrees with a cache loss like the one on Claude, but
  it is not a controlled comparison: the rows name no model and most name no conversation. `compress-early` newly
  shortened something in only 3 such requests, too few to judge.

## Follow-up: the two defects, fixed and run again

This was run after the results above were known, on one task. It is apart from the main tables and changes no
verdict.

**What was fixed**

1. **Text that could not be read back.** context-mode's Claude Code hook cuts every MCP result over 4,096 bytes, and
   that includes the answers of the retrieve tool. `compress-early` now cuts nothing to an excerpt when a Claude request
   lists context-mode's tools. It keeps only the reductions that leave nothing out. Codex is not changed: context-mode's
   hook does not see MCP results there.
2. **`sha256` refused.** The marker says `sha256=`, the tool wanted `hash`, and the model lost a request each time it
   used the marker's name. The tool now takes both.

Each was first reproduced in a unit test, the first one on the ticket list of the task.

**The run:** `double-charges`, the task where the removed text caused failures, 20 repetitions on each model. `stack`
was added to the two planned arms, because the first defect exists only with context-mode. 120 runs, $11.31 at list price,
same CLI, seed `followup-1`. Four runs started on a cold cache and were run again, as the protocol says.

| Model | Arm              | Passed, main trial | Passed, follow-up | Results shortened in a run, before and after | Cost ratio, follow-up (99%) |
| ----- | ---------------- | ------------------ | ----------------- | -------------------------------------------- | --------------------------- |
| Opus  | `passthrough`    | 20/20              | 20/20             | 0, 0                                         | 1                           |
| Opus  | `compress-early` | 20/20              | 20/20             | 0.35, 0.15                                   | 0.972 (0.921 to 1.018)      |
| Opus  | `stack`          | 10/10              | 20/20             | 0.30, 0                                      | 1.066 (0.983 to 1.190)      |
| Haiku | `passthrough`    | 9/10               | 19/20             | 0, 0                                         | 1                           |
| Haiku | `compress-early` | 9/10               | 20/20             | 1.00, 1.00                                   | 1.262 (1.235 to 1.310)      |
| Haiku | `stack`          | 6/10               | 17/20             | 0.40, 0                                      | 1.607 (1.504 to 1.900)      |

- **The first defect is gone here.** In the 40 `stack` runs the proxy shortened nothing, so nothing had to be read back.
  In the main trial, context-mode cut all 3 answers of the retrieve tool in this task.
- **The three `stack` failures that are left are not from the proxy.** All three missed ticket #5248 after context-mode
  cut the list. The `context-mode` arm made the same mistake with no proxy.
- **A better pass rate is not shown.** 6 of 10 and 17 of 20 are too few runs to tell apart.
- **`compress-early` alone still saves nothing here.** It costs more on Haiku and shows no clear difference on Opus.
  The fixes were not meant to change that.
- **The second fix was not seen at work.** No run of the follow-up sent `sha256`. Only the unit test shows it.

Data: [`data/token-savings-trial-followup-2026-12.jsonl`](data/token-savings-trial-followup-2026-12.jsonl), read by the
same script.

## What this trial does not show

- **Other places.** One machine, one CLI version (Claude Code 2.1.358), one provider. No Codex and no OpenAI route.
- **Real work.** The tasks are synthetic, written for this trial in one small project. Two of them need every line
  of a long output, which is the worst case for an excerpt. The sessions are built from the short tasks, so the
  two sets are not independent.
- **That `compress` is safe on text it shortens.** It shortened something in 5 of 480 Opus runs and 27 of 240 Haiku
  runs. `not inferior` is no proof for text it never touched.
- **That the modes cost the same as no compression.** `no clear difference` means that the trial cannot tell. A true
  change under about 3% can end that way.
- **Your bill.** The ratios give each task one vote, the dollars are list prices, and a subscription is not billed by
  the token.
- **Very long conversations.** The longest here has ten turns.

## Data

- Per-run record: [`data/token-savings-trial-2026-12.jsonl`](data/token-savings-trial-2026-12.jsonl).
- `node scripts/analyze-token-trial.mjs docs/research/data/token-savings-trial-2026-12.jsonl` prints the ratios, pass
  rates and means above. Add `--json` for the full precision.
