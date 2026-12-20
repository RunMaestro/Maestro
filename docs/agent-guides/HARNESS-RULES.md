# Harness Rules

Signed Claude TUI dialog rules downloaded from runmaestro.ai, so a Claude Code release that adds or rewords a startup dialog can be fixed without a Maestro release. This file is the source of truth for the wire contract shared by Maestro (rc) and RunMaestro.ai. Change it here first, then on both sides.

# Wire contract

Decided 2026-12-08 by Pedram: option O3. Signed rule packs downloaded from runmaestro.ai may add or replace Claude TUI dialog rules and may pick ANY row. Mitigations that do not limit that capability are mandatory.

## Endpoint

- `GET https://runmaestro.ai/harness-rules/claude-code/v1/rules.json`
- `GET https://runmaestro.ai/harness-rules/claude-code/v1/rules.json.sig` (base64 Ed25519 detached signature over the exact bytes of rules.json)
- Served with `ETag`, `Cache-Control: public, max-age=300`, `Content-Type: application/json`. 304 on `If-None-Match`.
- Publishing must take seconds and must NOT need a site build (R2 or KV behind a Pages Function, RunMaestro.ai's choice). RunMaestro.ai provides one command:
  `~/Projects/RunMaestro.ai/scripts/publish-harness-rules.sh <harness> <schema-major> <rules.json> <rules.json.sig>`
  It uploads both files, purges the cache for those two URLs, then fetches them back and exits non-zero unless the served bytes match.
- The path carries the schema major (`v1`). Old majors stay served forever, so old Maestro builds keep working.
- No query string, no cookies, no identifiers. The only request header Maestro adds is `If-None-Match` and its normal User-Agent.

## rules.json (schema 1)

```json
{
	"schema": 1,
	"harness": "claude-code",
	"serial": 42,
	"issuedAt": "2026-12-08T18:00:00Z",
	"expiresAt": "2026-12-22T18:00:00Z",
	"keyId": "k1",
	"rules": [
		{
			"id": "account-switch",
			"kind": "select-dialog",
			"claude": ">=2.1.339",
			"minMaestro": "1.1.4",
			"replaces": "account-switch",
			"heading": "^[\\s│]*This session belongs to another account",
			"option": "^[\\s│]*(?:[›❯]\\s*)?(?:\\d+\\.\\s*)?(?:Exit\\s+Claude\\s+Code|Change\\s+login|Copy\\s+to\\s+.+\\s+and\\s+continue)[\\s│]*$",
			"target": "^[\\s│]*(?:[›❯]\\s*)?(?:\\d+\\.\\s*)?Copy\\s+to\\s+.+\\s+and\\s+continue[\\s│]*$",
			"flags": "i",
			"note": "why this rule exists"
		}
	]
}
```

- `kind`: `select-dialog` (move the selector to `target`, press Enter) and `dismiss-dialog` (press Esc). Unknown kinds and unknown fields are skipped PER RULE, never the whole pack.
- `heading` / `option` / `target` map 1:1 onto `DialogShape` in `src/maestro-p/dialog-shape.ts`.
- `claude`: semver range of Claude Code versions the rule applies to. Users who do not update Claude Code keep the rules for their version.
- `replaces`: optional id of a built-in rule this rule overrides for matching versions. Without it, the rule only adds.
- `minMaestro` / `maxMaestro`: optional per-rule Maestro version bounds.

## Trust and safety (keep all of these)

- Ed25519. Public keys ship in the app keyed by `keyId` (two slots, for rotation). Private key lives ONLY in Pedram's macOS login Keychain (service `maestro-harness-rules`, account `k1`), never in a repo, CI, or log.
- Anti-rollback: the app stores the highest `serial` it has applied and refuses a lower one.
- `expiresAt` is a dead-man switch: an expired pack is dropped and the app falls back to built-in rules. The publisher loop re-signs well before expiry.
- Regex safety: max 512 chars per pattern, must compile, reject nested quantifiers like `(a+)+`, run only against the replayed screen (a few KB).
- A bad signature, bad JSON, or expired pack leaves the last good pack in force (if unexpired) or the built-ins.

# Maestro implementation

## Rules and the driver

- Built-in rules: `src/shared/harness-rules/builtInRules.ts`, ids `workspace-trust`, `add-dir`, `account-switch`, `account-switch-copy`, `lsp-recommendation`. They are ordinary rules in the wire format, compiled at load. The prompt modules in `src/maestro-p/` read their shapes from there.
- `src/maestro-p/tui-driver.ts` answers every rule, built-in or downloaded, through the one held-dialog path. `select-dialog` reads the selector row on the replayed screen (`readDialogSelection()` in `src/maestro-p/dialog-shape.ts`), presses Up or Down, whichever heads toward `target` (`readDialogTargetDirection()`), until it sits on `target`, then Enter. `dismiss-dialog` presses Esc. A loose form of `heading` (`looseHeadingRegex()`) runs first on the ANSI-stripped output, so the screen is replayed only when a dialog may be up. That cue is not enough on its own: claude (2.1.353) repaints only the cells that change, so a dialog drawn over the one just answered (the next add-dir dialog) never writes its heading again. Before `ready`, after a dialog answer, a chunk that paints a selector is read off the grid too (`waitingDialogOnScreen()`), and a dialog parked on a refusing option is never called unknown (`startup_dialog_blocked`) while a rule reads it on the grid.
- Merge (`mergeHarnessRules()`): built-ins first, then each downloaded rule whose `claude`, `minMaestro` and `maxMaestro` ranges match. `replaces` swaps one built-in (once). A rule without it adds, and an id already present is skipped.
- `claude` uses semver `satisfies` with prereleases included. Maestro bounds compare the coerced version (prerelease dropped).
- Verification: `verifyHarnessRulesPack()` in `src/shared/harness-rules/verify.ts` checks, in order: size (256 KB), JSON, schema, harness, keyId, signature, serial, rollback, timestamps, expiry, then each rule (64 at most). A rule that fails is skipped on its own.

## Handoff to maestro-p

maestro-p does no network I/O and trusts nothing it is handed. It verifies the pack again with the compiled public keys.

| Spawn                                               | Env var                      | Value                                                        |
| --------------------------------------------------- | ---------------------------- | ------------------------------------------------------------ |
| Local (desktop, CLI spawner, canary, usage sampler) | `MAESTRO_HARNESS_RULES_FILE` | path of the stored pack; the `.sig` sits beside it           |
| SSH remote                                          | `MAESTRO_HARNESS_RULES_PACK` | base64 of `{"pack": "<rules.json text>", "sig": "<base64>"}` |

Both are set by `harnessRulesSpawnEnv()` (`src/shared/harness-rules/handoff.ts`) from `applyClaudeSpawnDecision()` / `buildRemoteInteractiveSpawn()` and `buildMaestroPProbeEnv()`, and stripped from claude's own env (`MAESTRO_P_PRIVATE_ENV_VARS`). The handoff is opt-in per process (`setHarnessRulesDir()`): the desktop sets `userData/harness-rules`, `maestro-cli` sets the default data dir, tests and library users get built-ins only.

maestro-p stamps `harness_rules_serial` (number, or null for built-ins only) on its `result` envelope. That is a Maestro extension to the stream-json envelope.

## Service, setting, recovery

- `src/main/harness-rules/harness-rules-service.ts` fetches 20 s after launch, then every 4 h with up to 30 min jitter, with `If-None-Match`. It writes the `.sig` and then the pack to `userData/harness-rules/claude-code.json` atomically. `state.json` holds the highest serial applied, the ETag and the last fetch.
- Setting `harnessRuleUpdates` (default on; Settings, General, Updates, "Claude dialog fixes"). It is effectively off, with no network calls, when no Claude Code agent can run in TUI mode (`harnessRulesEffectiveState()`). Turning it off deletes the folder (zero footprint).
- Recovery: a TUI turn that ends on `ready_timeout`, `tui_exited` or `startup_dialog_blocked` forces a check (at most one per 2 min, `harnessRules:recoverFromTuiFailure`). When the pack now in force is newer than the serial the turn ran with, `src/renderer/services/harnessRulesRecovery.ts` retries the turn once through Agent Resilience (`scheduleHarnessRulesRetry()`). A failing TUI canary forces a check too, and its result records `harnessRulesSerial`.
- Publisher trigger: setting `harnessRulesFailureCue` (default empty, no UI) names the Cue subscription that runs the publisher cycle. When a TUI turn's recovery or a failing canary brings no newer pack, main fires it at once (`onUncuredFailure`, at most once per 15 min) instead of waiting for its schedule. Set only on the publisher's machine: `maestro-cli settings set harnessRulesFailureCue <subscription name>`.
- CLI: `maestro-cli harness-rules status|check|enable|disable [--json]`.

## Publishing

`node scripts/harness-rules/run.mjs <command>` bundles `scripts/harness-rules/cli.ts`, so every check is the app's own code. Packs live in `~/.local/share/maestro-harness-rules/claude-code/`.

| Command                | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `keygen [--key-id k1]` | new Ed25519 key into the login Keychain (service `maestro-harness-rules`, written through `security -i` on stdin); prints only the public key                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `pubkey [--key-id k1]` | public key of a Keychain key, for `HARNESS_RULES_PUBLIC_KEYS` in `src/shared/harness-rules/contract.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `build`                | `rules.json` from `scripts/harness-rules/rules.source.json`, serial = max(last built, live) + 1, `expiresAt` = now + 14 d                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `sign`                 | signs with the Keychain key after checking it matches the app's compiled key, then verifies                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `verify [pack sig]`    | the app's verifier with the compiled keys; refuses a pack this build would partly skip                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `publish`              | verify, then `~/Projects/RunMaestro.ai/scripts/publish-harness-rules.sh claude-code 1 <pack> <sig>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `refresh`              | re-signs the live pack (same serial and rules) with a new `issuedAt` and expiry; publish afterwards                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `preflight`            | step 0 of the scheduled cycle: `git pull --ff-only` on rc. Exit 1 when the checkout is not on rc or cannot fast-forward; the first stalled run dispatches the Maestro agent and raises a toast (again every 12 h while it stands). State in `publisher-state.json`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `cycle`                | newest Claude Code (npm vs `~/.local/share/claude/versions/`; a newer one is installed beside the others, the `claude` symlink is left to the daily harness-update job), then the TUI canary, a `--resume` of that conversation on the same account, a resume of it under a second signed-in `~/.claude-*` dir logged in to another account (carried the way an account switch carries it, or found in place when both dirs share one `projects/` folder; skipped with a `checks` line when there is none), the maestro-p dialog cases (`T16,T17,T25` of `scripts/maestro-p-suite.mjs`), and a replay of every Claude TUI failure screen (`tui_exited`, `ready_timeout`, `startup_dialog_blocked`, from the agents' tab logs) since the last cycle through the maestro-p dialog readers. A select dialog no rule explains fails the cycle and is reported by its dialog rows only. Prints a JSON verdict, exit 0 pass, 1 fail with `screenPaths` |

`rules.source.json` holds only downloaded rules. An entry with `"from": "<built-in id>"` copies that built-in, takes the entry's fields over it, and replaces it (its id defaults to the built-in's). Built-ins are never republished.

Key rotation: generate `k2`, ship its public key in the `k2` slot, wait for that build to reach users, publish with `--key-id k2`, then retire `k1`.
