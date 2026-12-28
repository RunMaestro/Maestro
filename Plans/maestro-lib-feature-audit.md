# Maestro-lib feature audit: what is still outside the library

Audited 2026-12-26 on `acappella`. The companion to `maestro-lib-migration-audit.md`, which covers the paths that start an agent. This one covers the features built on top of a turn.

A feature is **in the library** when its engine (the rules, the order of steps, what each outcome means) is under `src/shared/maestro-lib/`, and the desktop supplies only ports: read a tab, ask a model, send, notify, record. A pure rule module in `src/shared/` that the library can import is fine where it is. A decision made in `src/renderer/` or `src/main/` is not.

Being in the library does not by itself make a headless host (`maestro-cli host`) run a feature. The host must also supply the ports. The last column says whether it does.

| Feature                                                   | Engine today                                                                 | In the library                                                                     | A headless host runs it                                                 |
| --------------------------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Turns, queue, provider-wall retries, group chat, consults | `maestro-lib/{run,turns,runtime,groupchat,agents}`                           | Yes                                                                                | Yes                                                                     |
| Auto Drive: loop, decision, filters                       | `maestro-lib/auto-drive/`                                                    | Yes, 2026-12-26                                                                    | Yes, when switched on: `maestro-cli host auto-drive on`. Off by default |
| Declined-step check                                       | `maestro-lib/refusal/check-reply.ts`                                         | Yes, 2026-12-26                                                                    | No                                                                      |
| Turn routing: how much model a turn needs                 | `maestro-lib/routing/route-turn.ts`                                          | Policy yes, 2026-12-26. The three routers are the app's                            | No                                                                      |
| Refusal side step: ask again on the Refusal model         | `maestro-lib/refusal/side-step.ts`, `maestro-lib/resilience/retry-engine.ts` | Yes, 2026-12-26. The offer after a declined step (`declinedStep.ts`) is desktop UI | No                                                                      |
| Agent Resilience on the desktop                           | `maestro-lib/resilience/{retry-engine,outage}.ts`                            | Yes, 2026-12-26. `retryStore.ts` is its binding                                    | Its own smaller engine, `runtime/turn-retries.ts`: queue retries only   |
| Auto Run on the desktop                                   | `renderer/hooks/batch/`                                                      | A second engine beside `autorun/`                                                  | Yes, on the library's                                                   |
| Quick Chat routing                                        | `maestro-lib/quick-chat/`, `renderer/services/quickChatEngine.ts`            | Choosing the tab, 2026-12-28. Reopening it, sending and queueing are the app's     | No                                                                      |
| Cue                                                       | `main/cue/`                                                                  | No. See `maestro-lib-cue-migration.md`                                             | Own engine, run by the CLI                                              |
| Pianola                                                   | `main/pianola/`, `shared/pianola/`                                           | No                                                                                 | Partly, through the CLI                                                 |
| Local Models and System One                               | `main/local-models/`                                                         | Decided 2026-12-26: only the decision logic belongs in the library                 | No                                                                      |
| A Cappella (voice, Conductor)                             | `main/acappella/`                                                            | Decided 2026-12-26: only the decision logic belongs in the library                 | No                                                                      |
| Sketch Book                                               | `main/sketch/`, renderer canvas                                              | Decided 2026-12-26: only the decision logic belongs in the library                 | No                                                                      |

## Decided: voice, Sketch Book and Local Models

The library takes only their decision logic: which agent and tab an utterance meant, what may change a sketch, which source answers a task. The microphone, the audio and model runtimes, the canvas and the downloads stay in the desktop app, because only a desktop has them. Nothing has moved yet.

## Order

1. The rest of Quick Chat: reopening a closed conversation, then the sending and queueing in `quickChatEngine.ts`.
2. Desktop Auto Run onto `autorun/`.
3. Cue and Pianola.
4. The decision logic of voice, Sketch Book and Local Models.
5. On a headless host: the refusal side step, the declined-step check and turn routing. `runtime/helper-models.ts` is the model port they need.
