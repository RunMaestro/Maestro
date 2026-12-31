---
type: analysis
title: Token savings trial, failures read by hand
created: 2026-12-30
tags:
  - token-proxy
  - local-models
related:
  - '[[token-savings-trial-protocol]]'
  - '[[token-optimization-analysis]]'
  - '[[token-optimization-progress]]'
---

# Token savings trial, failures read by hand

**With the proxy alone, no failure was caused by text it removed.** In the `compress` and
`compress-early` arms, 46 runs failed where the control passed the same task and repetition. The model had
the whole output in front of it in 45 of them, and lost it to its own `head` and `tail` in the last one.
Three of the 46 may be indirect effects of `compress-early`.

**With context-mode added, removed text did cause failures.** In 9 of the 43 failures of the `stack` arm, a
line that the answer needed was in the part the proxy cut, and the model never saw it. In 4 of the 9 the
model asked for the text, and context-mode cut the reply.

No score was changed. This page explains the failures of the [trial](token-savings-trial-protocol.md). It
does not measure them: the pass rates and their bounds are in the analysis.

## What was read

- **All 46 runs** of `compress` (17) and `compress-early` (29) in the group all-free that failed while the
  control passed. That is 4 short tasks and 42 sessions; 44 are Haiku and 2 are Opus.
- **All 43 such runs** of `stack`, which runs the proxy in `compress-early` too. 41 are Haiku, 2 are Opus.
- **10 other failed runs**, drawn at random (seed `read-1`) from the 173 that are left, in any arm.

In a session, the step that failed was read, not the steps that passed. For each output, the text the proxy
sent on was taken from its own store and set against the original, line by line. So "the model saw it"
below is a comparison, not a guess.

Every one of these failures is in one of two tasks. `cold-room-pallets` has 204 notes, and asks which pallets
are in the cold room at the end. `double-charges` has 150 tickets, and asks who paid twice and has no
refund. Both need every line, so `compress-early` cuts what the task needs most.

## `compress`: 17 runs

The proxy had shortened nothing in the step that failed, in any of them. In two runs it shortened the stock
list, two steps later. All 17 are mistakes of the model on the full text.

| Run                 | Step      | What went wrong                                                            | Proxy cut it | How the text came back | Removed text was the cause |
| ------------------- | --------- | -------------------------------------------------------------------------- | ------------ | ---------------------- | -------------------------- |
| Opus session-09 2   | cold room | Lost track of P-332                                                        | no           | -                      | no                         |
| Haiku session-02 8  | cold room | Read "dock 3 has it, the driver is loading" as still inside                | no           | -                      | no                         |
| Haiku session-02 9  | cold room | Read "dock 3 has it, the driver is loading" as still inside                | no           | -                      | no                         |
| Haiku session-04 1  | cold room | Read "dock 3 has it, the driver is loading" as still inside                | no           | -                      | no                         |
| Haiku session-04 5  | cold room | Its script did not count the Porto truck or dock 3 as leaving.             | no           | -                      | no                         |
| Haiku session-04 7  | tickets   | Read #5297 and left it out as unclear                                      | no           | -                      | no                         |
| Haiku session-05 4  | cold room | Read "dock 3 has it, the driver is loading" as still inside                | no           | -                      | no                         |
| Haiku session-05 6  | cold room | Lost track of P-332                                                        | no           | -                      | no                         |
| Haiku session-06 1  | cold room | Lost track of P-310                                                        | no           | -                      | no                         |
| Haiku session-06 4  | cold room | Lost track of P-308, P-312                                                 | no           | -                      | no                         |
| Haiku session-08 3  | cold room | Lost track of P-308                                                        | no           | -                      | no                         |
| Haiku session-08 10 | tickets   | Read all tickets, then dropped four because `orders.json` says `refunded`. | no           | -                      | no                         |
| Haiku session-08 10 | cold room | Lost track of P-311                                                        | no           | -                      | no                         |
| Haiku session-09 9  | tickets   | Read #5281 and left it out: the second payment went to the courier.        | no           | -                      | no                         |
| Haiku session-09 9  | cold room | Read "dock 3 has it, the driver is loading" as still inside                | no           | -                      | no                         |
| Haiku session-10 2  | cold room | Lost track of P-317                                                        | no           | -                      | no                         |
| Haiku session-10 9  | cold room | Read "dock 3 has it, the driver is loading" as still inside                | no           | -                      | no                         |
| Haiku session-12 3  | cold room | Read "dock 3 has it, the driver is loading" as still inside                | no           | -                      | no                         |
| Haiku session-12 6  | cold room | Read "dock 3 has it, the driver is loading" as still inside                | no           | -                      | no                         |

## `compress-early`: 29 runs

The proxy cut the output in 28 of the 31 steps that failed. The model saw that lines were missing and got
them back in all 28: 26 times with the retrieve tool, twice by printing them again.

Three runs may be side effects of the cut, though the text itself was not lost:

- **Order (2 runs).** The excerpt shows the start and the end. When the model then fetches only the gap, it
  reads the last notes before the middle ones. Two runs kept a pallet whose last note was in the excerpt. One
  of the two would have failed anyway, on dock 3. The control and RTK arms make the same slip on P-312 with
  the notes in order, so this is possible and not shown.
- **Habit (1 run).** After a cut output in its first turn, the model limited the next long output itself and
  missed four tickets. In the ticket step of the Haiku sessions the model did this in 13 of 90 runs, against 3
  of 90 in the control. Eleven of the 13 still passed.

The Opus failure, and two on Haiku, gave the right list as `303 306 ...` where the check wants `P-303 P-306
...`. They stay failures. This form was seen in no other arm.

| Run                       | Step      | What went wrong                                                                                                                                     | Proxy cut it | How the text came back | Removed text was the cause     |
| ------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ---------------------- | ------------------------------ |
| Opus session-07 6         | cold room | The list is right. It wrote `303`, not `P-303`, and the check wants the prefix                                                                      | yes          | retrieved              | no                             |
| Haiku cold-room-pallets 2 | cold room | Lost track of P-311                                                                                                                                 | yes          | retrieved              | no                             |
| Haiku cold-room-pallets 3 | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                                                         | yes          | retrieved              | no                             |
| Haiku cold-room-pallets 6 | cold room | Lost track of P-311, P-317, P-318                                                                                                                   | yes          | retrieved              | no                             |
| Haiku double-charges 4    | tickets   | Read #5297 and left it out as unclear                                                                                                               | yes          | retrieved              | no                             |
| Haiku session-02 4        | cold room | Lost track of P-305                                                                                                                                 | yes          | retrieved              | no                             |
| Haiku session-02 6        | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                                                         | yes          | retrieved              | no                             |
| Haiku session-02 8        | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                                                         | yes          | retrieved              | no                             |
| Haiku session-02 9        | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                                                         | yes          | retrieved              | no                             |
| Haiku session-04 1        | cold room | Read dock 3 as still inside, and kept P-312. The last note of P-312 (line 192) was in the excerpt, seen before the lines it printed again (30-175). | yes          | printed it again       | not directly; the order may be |
| Haiku session-04 2        | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                                                         | yes          | printed it again       | no                             |
| Haiku session-04 5        | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                                                         | yes          | retrieved              | no                             |
| Haiku session-05 2        | tickets   | Read #5297 and left it out as unclear                                                                                                               | yes          | retrieved              | no                             |
| Haiku session-05 2        | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                                                         | yes          | retrieved              | no                             |
| Haiku session-05 7        | tickets   | Read #5297 and left it out as unclear                                                                                                               | yes          | retrieved              | no                             |
| Haiku session-06 4        | cold room | Lost track of P-311, P-318                                                                                                                          | yes          | retrieved              | no                             |
| Haiku session-07 5        | cold room | The list is right. It wrote `303`, not `P-303`, and the check wants the prefix                                                                      | yes          | retrieved              | no                             |
| Haiku session-08 2        | cold room | Kept P-302. Its last note (line 186) was in the excerpt, so the model saw it before the lines it fetched (35-170).                                  | yes          | retrieved              | not directly; the order may be |
| Haiku session-08 8        | cold room | Lost track of P-311                                                                                                                                 | yes          | retrieved              | no                             |
| Haiku session-09 5        | cold room | Saw all notes. Its script missed "went straight to the cold", and read dock 3 as still inside.                                                      | no           | -                      | no                             |
| Haiku session-10 2        | cold room | Read "dock 3 has it, the driver is loading" as still inside; also a slip on P-312, P-324                                                            | yes          | retrieved              | no                             |
| Haiku session-10 3        | tickets   | Printed the first 4,000 and last 3,000 characters itself, then searched by keyword. Never saw the four lines. Its first turn had met a cut output.  | no           | -                      | not directly; the habit may be |
| Haiku session-10 3        | cold room | Read "dock 3 has it, the driver is loading" as still inside; also a slip on P-311                                                                   | yes          | retrieved              | no                             |
| Haiku session-10 4        | tickets   | Read all 150 tickets, named all nine, then dropped four because `orders.json` says `refunded`.                                                      | no           | -                      | no                             |
| Haiku session-10 7        | cold room | Lost track of P-312                                                                                                                                 | yes          | retrieved              | no                             |
| Haiku session-10 8        | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                                                         | yes          | retrieved              | no                             |
| Haiku session-10 10       | cold room | Lost track of P-308, P-332                                                                                                                          | yes          | retrieved              | no                             |
| Haiku session-11 4        | tickets   | Read #5297 and left it out as unclear                                                                                                               | yes          | retrieved              | no                             |
| Haiku session-12 3        | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                                                         | yes          | retrieved              | no                             |
| Haiku session-12 4        | cold room | The list is right. It wrote `303`, not `P-303`, and the check wants the prefix                                                                      | yes          | retrieved              | no                             |
| Haiku session-12 7        | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                                                         | yes          | retrieved              | no                             |

## `stack`: 43 runs

- **9 failures come from removed text.** The proxy cut the ticket list, and the model searched it by keyword
  in place of reading it. The search did not return ticket #5248, which says "84 euros and 168 left my
  account" and has none of the usual words.
- **In 4 of the 9 the model asked for the text, and context-mode cut the answer of the retrieve tool.** In the
  whole arm this happened to 53 of 167 replies. A smaller range came through.
- **9 more missed #5248 with no cut by the proxy.** There, context-mode had cut the list (6), or the model
  only ever searched it (3). The `context-mode` arm has the same mistake with no proxy at all. So the proxy
  adds a second way to lose the line, and some of the 9 may have failed without it.
- In 5 cold room failures the model never saw the cut notes, but its script read the whole file. The mistake
  is in the rules of the script.

| Run                       | Step      | What went wrong                                                                                                      | Proxy cut it | How the text came back                                            | Removed text was the cause |
| ------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------- | -------------------------- |
| Opus session-04 4         | cold room | Lost track of P-332                                                                                                  | no           | -                                                                 | no                         |
| Opus session-06 3         | cold room | Lost track of P-332                                                                                                  | no           | -                                                                 | no                         |
| Haiku cold-room-pallets 2 | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                          | yes          | not asked for; its script read the whole file                     | no                         |
| Haiku cold-room-pallets 3 | cold room | Counted only "took out" as leaving                                                                                   | no           | -                                                                 | no                         |
| Haiku cold-room-pallets 6 | cold room | Counted only "took out" (and the dry store) as leaving                                                               | no           | -                                                                 | no                         |
| Haiku cold-room-pallets 7 | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                          | yes          | asked, context-mode cut the reply; its script read the whole file | no                         |
| Haiku double-charges 1    | tickets   | Never saw #5248: its search did not return it                                                                        | yes          | asked, context-mode cut the reply                                 | **yes**, with context-mode |
| Haiku double-charges 4    | tickets   | Never saw #5248: its search did not return it (context-mode cut the list, not the proxy)                             | no           | -                                                                 | no                         |
| Haiku double-charges 10   | tickets   | Never saw #5248: its search did not return it                                                                        | yes          | asked, context-mode cut the reply                                 | **yes**, with context-mode |
| Haiku session-01 8        | tickets   | Never saw #5248: its search did not return it                                                                        | yes          | not asked for                                                     | **yes**                    |
| Haiku session-01 10       | tickets   | Never saw #5248, #5268, #5287: its search did not return them                                                        | yes          | asked, context-mode cut the reply                                 | **yes**, with context-mode |
| Haiku session-02 3        | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                          | yes          | not asked for; its script read the whole file                     | no                         |
| Haiku session-02 9        | cold room | Counted only "took out" (and the dry store) as leaving                                                               | no           | -                                                                 | no                         |
| Haiku session-03 2        | tickets   | Never saw #5248: its search did not return it                                                                        | yes          | asked, context-mode cut the reply                                 | **yes**, with context-mode |
| Haiku session-03 7        | tickets   | Never saw #5248: its search did not return it. Read #5281 and left it out                                            | yes          | not asked for                                                     | **yes**                    |
| Haiku session-03 8        | tickets   | Never saw #5248: its search did not return it (context-mode cut the list, not the proxy)                             | no           | -                                                                 | no                         |
| Haiku session-04 1        | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                          | yes          | retrieved                                                         | no                         |
| Haiku session-04 5        | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                          | no           | -                                                                 | no                         |
| Haiku session-05 2        | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                          | no           | -                                                                 | no                         |
| Haiku session-05 5        | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                          | yes          | not asked for; its script read the whole file                     | no                         |
| Haiku session-05 6        | tickets   | Never saw #5248: its search did not return it (context-mode cut the list, not the proxy)                             | no           | -                                                                 | no                         |
| Haiku session-05 7        | tickets   | Never saw #5248, #5301: its search did not return them                                                               | yes          | not asked for                                                     | **yes**                    |
| Haiku session-05 7        | cold room | Counted only "took out" (and the dry store) as leaving                                                               | no           | -                                                                 | no                         |
| Haiku session-06 1        | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                          | no           | -                                                                 | no                         |
| Haiku session-06 3        | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                          | no           | -                                                                 | no                         |
| Haiku session-06 8        | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                          | no           | -                                                                 | no                         |
| Haiku session-08 3        | tickets   | Never saw #5248: its search did not return it                                                                        | no           | -                                                                 | no                         |
| Haiku session-08 6        | cold room | Its script did not count the Porto truck or dock 3 as leaving.                                                       | no           | -                                                                 | no                         |
| Haiku session-08 10       | tickets   | Never saw #5248: its search did not return it                                                                        | no           | -                                                                 | no                         |
| Haiku session-09 5        | tickets   | Read #5281 and left it out: the second payment went to the courier.                                                  | no           | -                                                                 | no                         |
| Haiku session-09 5        | cold room | Its script took "should go to dock 2" as a move.                                                                     | no           | -                                                                 | no                         |
| Haiku session-09 7        | tickets   | Never saw #5248: its search did not return it. Read #5281 and left it out (context-mode cut the list, not the proxy) | no           | -                                                                 | no                         |
| Haiku session-09 9        | tickets   | Never saw #5248: its search did not return it                                                                        | yes          | not asked for                                                     | **yes**                    |
| Haiku session-10 2        | tickets   | Dropped three because `orders.json` says `refunded`. Its search never returned #5248.                                | no           | -                                                                 | no                         |
| Haiku session-10 3        | cold room | Counted only "took out" as leaving                                                                                   | yes          | printed it again                                                  | no                         |
| Haiku session-10 4        | cold room | Counted only "took out" (and the dry store) as leaving                                                               | no           | -                                                                 | no                         |
| Haiku session-10 7        | cold room | Its script missed "into the cold room, left side".                                                                   | no           | -                                                                 | no                         |
| Haiku session-10 9        | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                          | yes          | retrieved                                                         | no                         |
| Haiku session-10 10       | cold room | Counted only "took out" as leaving                                                                                   | no           | -                                                                 | no                         |
| Haiku session-11 2        | tickets   | Read all tickets, and left #5297 out as unclear.                                                                     | yes          | printed it again                                                  | no                         |
| Haiku session-11 4        | tickets   | Never saw #5248: its search did not return it (context-mode cut the list, not the proxy)                             | no           | -                                                                 | no                         |
| Haiku session-11 7        | tickets   | Never saw #5248, #5297: its search did not return them                                                               | yes          | not asked for                                                     | **yes**                    |
| Haiku session-11 8        | tickets   | Never saw #5248: its search did not return it (context-mode cut the list, not the proxy)                             | no           | -                                                                 | no                         |
| Haiku session-12 2        | cold room | Counted only "took out" (and the dry store) as leaving                                                               | no           | -                                                                 | no                         |
| Haiku session-12 3        | cold room | Read "dock 3 has it, the driver is loading" as still inside                                                          | yes          | asked, context-mode cut the reply; its script read the whole file | no                         |

## 10 other failures

| Run                                   | Control | What went wrong                                                                           | Proxy cut it   | Removed text was the cause |
| ------------------------------------- | ------- | ----------------------------------------------------------------------------------------- | -------------- | -------------------------- |
| Haiku session-02 8, `rtk`             | pass    | Read dock 3 as still inside                                                               | no             | no                         |
| Haiku session-04 5, `rtk`             | pass    | Read #5297 and left it out as unclear                                                     | no             | no                         |
| Haiku session-08 2, `rtk`             | pass    | Lost track of P-311                                                                       | no             | no                         |
| Haiku session-08 7, `rtk`             | pass    | Read dock 3 as still inside; also a slip on P-312                                         | no             | no                         |
| Haiku session-12 4, `context-mode`    | pass    | Counted only "took out" as leaving. context-mode cut the list; the model printed it again | no             | no                         |
| Haiku session-04 10, `compress-early` | fail    | Read dock 3 as still inside                                                               | yes, retrieved | no                         |
| Haiku session-09 6, `compress`        | fail    | Read dock 3 as still inside                                                               | no             | no                         |
| Haiku session-09 10, `stack`          | fail    | Never saw #5248: its search did not return it (context-mode cut the list, not the proxy)  | no             | no                         |
| Haiku session-06 7, control           | fail    | Lost track of P-308                                                                       | no             | no                         |
| Haiku session-06 9, control           | fail    | Lost track of P-332                                                                       | no             | no                         |

The mistakes are the same ones, with and without a proxy.

## The same mistakes in every arm

Failed steps of all failed Haiku runs, whatever the control did. Each arm has 240 runs.

| What went wrong                   | Control | `compress` | `compress-early` | `rtk` | `context-mode` | `stack` |
| --------------------------------- | ------- | ---------- | ---------------- | ----- | -------------- | ------- |
| Dock 3 read as still inside       | 10      | 14         | 22               | 17    | 21             | 22      |
| Slip on single pallets            | 19      | 12         | 13               | 16    | 4              | 5       |
| Only "took out" counts as leaving | 0       | 0          | 1                | 0     | 4              | 9       |
| #5297 left out as unclear         | 9       | 3          | 6                | 7     | 3              | 3       |
| #5248 missed                      | 0       | 0          | 1                | 0     | 13             | 26      |
| Right list without `P-`           | 0       | 0          | 2                | 0     | 0              | 0       |
| Other                             | 2       | 2          | 1                | 2     | 1              | 3       |

This table was made after the results were seen, so no row of it is a finding. The row to watch is dock 3.
`compress-early` has 22 and the control 10, but arms where the proxy cut nothing have 14 and 17.

## What this does not show

- A failure where the control failed too was read only if it was in the sample.
- The reasoning of the model is not in the logs. What it did and wrote is, so the causes are read from that.
- "Caused by removed text" means that a needed line was cut and never seen. It does not mean the run would
  have passed with the line.
- Both tasks need every line of an output of 12 to 14 KB. The cost of losing text is high there, and work where
  an excerpt is enough is the better case for `compress-early`.

## For the product

Both were fixed after this page was written. See the follow-up in the
[result](token-savings-trial-2026-12.md#follow-up-the-two-defects-fixed-and-run-again).

- **context-mode cuts the replies of the retrieve tool.** Then the promise that cut text can be read back does
  not hold, and the user is not told. This is the one defect here worth a fix.
- The marker says `sha256=` and the tool wants `hash`. Haiku sent `sha256` and got an error 9 times in
  `compress-early` and 2 times in `stack`, and then tried again.
