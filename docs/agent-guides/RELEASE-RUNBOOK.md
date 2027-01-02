# Release Runbook

How the agents cut a Maestro release with no one watching. The conductor starts it
with `/maestro-release-main`, `/maestro-release-rc`, or `/maestro-release-all`.
Each command runs `node scripts/release.mjs kickoff --scope <scope>`,
which opens a group chat whose moderator follows this document, and schedules a
Cue task (`release-finish-<chat id prefix>`, every 20 minutes) on the calling
agent that runs `finish` until the release has shipped.

**A release waits for the branch cascade.** When a cascade is running, or rc
lacks main commits, `kickoff` opens no chat. It queues the release and triggers
`maestro-cascade` if none is running. The cascade starts the queued release once
every branch is in step, and drops it with a toast if it stops and nobody
retries. `release.mjs queued` shows the waiting release, `queued --cancel`
drops it. On 2026-12-26 v1.0.7 was kicked off while a cascade was still
running, with 6 main commits missing from rc.

The process was worked out live during the v0.17.5 / v0.18.6-RC release on
2026-09-24. Every rule below exists because something went wrong that night or
in an earlier release.

A security release follows this runbook with the changes in
[SECURITY-RUNBOOK.md](SECURITY-RUNBOOK.md) (release order, notes that lead with
the fix, and an advisory published before the announcement).

## Standing rules

- **The minor's parity names the line.** `main` ships `X.EVEN.z`, `rc` ships
  `X.ODD.z-RC` (1.0.x stable, 1.1.x-RC). Pre-1.0 it was reversed (0.17.x stable,
  0.18.x-RC). `preflight`, `tag`, and `bump` refuse a version on the wrong line.
- **No human approval gate.** Draft, dedup, tag, verify, bump, announce. Ask the
  conductor only when a step fails in a way this runbook does not cover, or when
  a decision comes up that nobody has made before. "Are these notes OK?" is not
  such a decision.
- **The moderator's read-only mode is not a gate.** A group chat moderator
  always runs read-only (plan mode); that is why it delegates. Participants have
  full write access, so tag, bump, and announce are routed the moment the step
  before passes. On 2026-10-20 a moderator held v1.0.1 for an hour waiting for
  someone to turn plan mode off and say "go".
- **Stop on failure.** A failed build, a missing file, or a failing check stops
  everything downstream. Report the run URL and the failing step.
- **Keep turns short.** Agent turns end at 30 minutes. Never poll CI to the
  limit. Every waiting command below takes a bound (`--wait-min`, `--max-min`)
  and exits `3` when work is still running: report that and get asked again.
- **Evidence, not memory.** Versions, tags, file counts, and which branch a
  feature lives on are read from git and GitHub, never recalled.

## Roles

| Role          | Agent (resolved by working directory) | Owns                                           |
| ------------- | ------------------------------------- | ---------------------------------------------- |
| Moderator     | The group chat moderator              | Sequencing, the dedup check, the final report  |
| Stable owner  | The agent on the `main` checkout      | `main` notes, tag, verify, bump, privacy audit |
| RC owner      | The agent on the `rc` worktree        | `rc` notes, tag, verify, bump                  |
| Announcements | The agent on `RunMaestro.ai`          | Discord, email, release art, X, privacy page   |

## The mechanics, one command each

All from the Maestro repo root (`node scripts/release.mjs <cmd>`):

| Command                                               | What it does                                                                                                                                                                                                                                                            |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `preflight --scope main\|rc\|all`                     | Read-only: version, tag, draft, previous two releases per channel, checks, whether rc lacks main commits                                                                                                                                                                |
| `draft --tag vX --show`                               | Print the draft (or published release) for a tag, with its id and URL                                                                                                                                                                                                   |
| `draft --tag vX --title "vX \| Title" --notes-file f` | Write the notes into the draft. `--create` makes the draft if none exists. Never hand-edit an `untagged-...` URL                                                                                                                                                        |
| `queued [--cancel]`                                   | Show, or cancel, the release that waits for the branch cascade                                                                                                                                                                                                          |
| `tag --branch main\|rc [--wait-min 15]`               | Refuses unless the version is untagged, exactly one draft with notes exists, rc contains main, every check passed, and no cascade is running (exit `3`). Then pushes the tag, which publishes                                                                           |
| `watch --tag vX [--max-min 20]`                       | Follows the release run, cancels duplicate runs, then runs `verify`                                                                                                                                                                                                     |
| `verify --tag vX [--repair]`                          | One published release, prerelease flag, "latest", all 16 files by name, sizes, `latest-mac.yml` version, one Full Changelog line, tag commit                                                                                                                            |
| `bump --branch main\|rc`                              | After a release ships: next patch version (rc starts the line above main once main catches up), committed and pushed without touching any working tree. On main the commit also regenerates `docs/releases.md`                                                          |
| `jump --branch main\|rc [--dry-run]`                  | Start a new A.B line a draft asks for: moves that draft to the new tag and package.json (+ lockfile) to the new version, pushed the same way as `bump`                                                                                                                  |
| `finish [--chat <id>] [--wait-min n]`                 | The supervisor. Done means every tag published and verified, every branch bumped past it, and a live tweet URL in a moderator message. Then it archives the chat and cancels its schedule. An idle chat with work left gets a message naming what is missing (exit `3`) |

Exit codes: `0` done, `1` a check failed, `2` precondition not met (nothing
changed), `3` still running (run it again later).

## Facts that shape the order

- **Pushing a tag publishes.** `.github/workflows/release.yml` builds four
  platforms and publishes the curated draft on the tag push. There is no "tag
  now, publish later".
- **Stable goes first.** RC notes link to the stable release page, which 404s
  until it exists.
- **16 files per release**: 4 macOS, 3 Windows, 3 Linux x64, 3 Linux arm64, plus
  4 `latest*.yml` updater manifests. A release is only public once all 16 are
  attached; a failed platform leaves the draft unpublished and fails the run.
- **An rc tag runs rc's copy of the workflow.** Until rc has merged the main
  commit that rewrote the publish step, an RC can still publish an empty
  duplicate release. `verify --tag vX-RC --repair` swaps it back safely.
- **`docs/releases.md` reaches the docs site with main's bump.** `bump` and
  `jump` on main regenerate it from the published stable releases and put it in
  the version commit. Notes edited after that show up at the next stable bump.
- **`main` and `rc` may have a merge queue.** Repository admins can push past it, so
  `release.mjs` runs under an admin's `gh` and git login. That login is not
  permission: the only direct pushes are the ones `release.mjs` makes (`bump`,
  `jump`, `tag`), the branch cascade (`main` into `rc`), and one the maintainer
  asks for. Every other change lands through a PR and the queue. A workflow cannot push
  to either branch: never add a job that does. Merge a PR with
  `scripts/merge-pr.mjs`, because `gh pr merge` fails on a queued branch while
  the repository has auto-merge off.
- **Versions are bumped after a release ships**, so at release time
  `package.json` already holds the version to release. If `preflight` says the
  tag already exists, the last release was never bumped: run `bump` first.
- **The pre-push hook skips the test suite for tag-only pushes** of commits that
  are already on a pushed branch, and `release.mjs` pushes tags and bumps with
  `--no-verify`. Neither should ever wait on the full suite.

## Starting a new line

Normal releases move C in A.B.C. To move B (or A), the conductor writes the
first version of the new line into the draft: its tag (`v1.2.0`) or the
version its title leads with (`v1.2.0 | Title`). Nothing else is needed.

- `preflight` reports the request as a line jump and lists the version the
  release will ship. `tag` refuses to publish the old version while a draft
  asks for a new line.
- The owner runs `jump --branch <b>`. It moves the asking draft onto the new
  tag, then commits the new version to `package.json` (and the lockfile's
  root fields), which is what the app shows as its version. A draft still
  holding notes for the old version stops it: fold those notes into the new
  draft or delete it, then run `jump` again.
- The new line follows the channel parity and starts at patch 0: main
  `1.0.6 -> 1.2.0` or `2.0.0`, rc `1.1.5-RC -> 1.3.0-RC`. Anything else is
  refused with the reason.
- rc must stay on a line above main, or the updater offers RC users the
  stable build. Once main reaches rc's line, rc's preflight asks for
  `jump --branch rc` to the line above main, and `bump --branch rc` lands
  there by itself. For a promotion, release both (`/maestro-release-all`) so
  RC users are not parked on stable.
- Moving the line does not move code. Promoting rc's features to stable is
  still the separate rc-into-main merge with `[release-promotion]` in its
  message, which `guard-main-not-rc` requires.

## Phase 0: Preflight (moderator)

Read the snapshot in the kickoff message, or re-run `preflight`. Route any
problem to its owner before Phase 1:

| Preflight says                 | Owner does                                                                               |
| ------------------------------ | ---------------------------------------------------------------------------------------- |
| tag already exists, bump first | `bump --branch <b>`, then re-run preflight                                               |
| run `jump --branch <b>`        | `jump --branch <b>` (see "Starting a new line"), then wait for CI on the version commit  |
| main commits are not in rc     | Merge `origin/main` into rc the usual way (`/maestro-sync-with-main`), push, wait for CI |
| failing checks                 | See "Recovery"                                                                           |
| no draft                       | Nothing yet: Phase 1 creates it                                                          |

## Phase 1: Notes (owners in parallel)

Each owner, for their branch only:

1. Read the previous two published releases on the same channel
   (`preflight` lists them; `draft --tag <prev> --show` prints each).
2. Collect what changed: `git log <previous tag>..origin/<branch>` and the
   existing draft body, if any. Read `docs/agent-guides/release-framing/<tag>.md`
   if it exists (see "Approved framing").
3. Write the notes into the draft with `draft --tag vX --title "vX | <Title>" --notes-file <file>`.
4. Report to the moderator: version, draft URL, and the list of user-facing
   features in the notes. The RC owner adds branch evidence for each feature.
   Include the ranked headline table from "Picking the headline": every
   candidate, its four scores and total, and a one-line reason.

### Notes style (both channels)

- Marketing copy that makes users want to update, not a changelog. Only changes
  a user saw. Cut refactors, type changes, tests, dependency bumps, docs syncs,
  and fixes nobody experienced. No source file paths or function names.
- Never mention dormant, disabled, internal, or dev-only work, in any version.
  A feature that ships switched off gets no entry until a release turns it on
  for users. Release notes are for users, not for the maintainer and developers.
- The audit runs both ways: also find user-visible features that shipped and
  never got written up, and promote them over weaker entries.
- Significant prompt changes are user-facing, even though they are markdown.
  Check `git log <previous tag>..origin/<branch> -- src/prompts`: any change
  that alters what agents do, refuse, report, or ask gets an entry that says
  what agents now do, and that a prompt customized in Settings > Maestro
  Prompts keeps the user's version (compare it with the new default there).
  Skip pure wording or formatting edits. The daily Release Notes Digest Cue
  pipeline applies the same rule, so the drafts should already carry them.
- One emoji per highlight or bullet. Light, direct tone.
- No stock closer. No line (opener, transition, heading, or closer) that appeared
  in either of the previous two releases on the same channel. Never "go poke at
  it", "yell if something breaks", or "rough edges live".
- No em dashes or en dashes anywhere.
- End with `**Full Changelog**: https://github.com/RunMaestro/Maestro/compare/<previous tag>...<this tag>`.

### Voice: write the email someone forwards

The notes feed the subscriber email, Discord, and X. Write every highlight so a
reader could forward it to a friend with "you have to see this", and so the
friend gets it without any background.

- **The bold lead is a quotable promise in the user's words.** "Say 'the file
  I just saved' and your agent knows which one", not "Agent timeline". Someone
  should be able to repeat it out loud.
- **Pain, then scene, then proof.** One sentence on what used to hurt, one on
  what the reader now does, then the facts that make it believable (where it
  lives, what it costs, what stays private). The reader who feels the pain is
  the one who forwards it.
- **Specific verbs, short sentences.** Excitement comes from concrete detail,
  not adjectives. Never "game-changer", "supercharge", "seamless", "powerful",
  "unleash", "revolutionary", "next level", or stacked exclamation marks.
- **A highlight is three or four sentences.** The full mechanics live in the
  docs; a paragraph that lists every flag, badge, and edge case loses the
  reader before the payoff. Calibration: the 1.1.1-RC draft's Federation
  paragraph ran past 350 words.
- **`Also in` bullets are one sentence with a bold lead**, and the list is
  curated, not accumulated: aim for 35 or fewer. Drafts grow all cycle; before
  tagging, cut what main already shipped, fixes few users felt, and anything
  only a developer would notice.
- **The release title is a hook for the lead.** Two or three words that name
  the payoff ("Right on Cue", "Press Run"), never an internal codename.
  Calibration: 1.1.0-RC shipped as "Maestro Lib Refactor", and the 1.1.1-RC
  draft carried the same title.
- **Behavior a user must act on goes under `## Before you upgrade`**: a default
  that changes what Maestro does on its own, a moved or removed control, or a
  feature that now needs something installed. Trust is part of the pitch.

**Stable layout:** `# X.Y.Z Highlights`, three to five highlight paragraphs
(emoji, bold lead sentence, then the detail), then `## Before you upgrade` when
it applies, then `## Also in X.Y.Z` bullets.

**RC layout:** `# X.Y.Z-RC Highlights`, a line saying the RC carries
everything in the current stable release with a link to that release, then the
rc-only highlights that are new since the previous RC. Then `## Already in
X.ODD`: one line per rc-only feature from earlier RCs, reworded so no line
repeats the previous RC's notes (newcomers still see the whole line, returning
readers are not sold the same thing twice). Then `## Before you upgrade` when
it applies, then `## Also in X.Y.Z-RC` bullets. Calibration: the 1.1.1-RC draft
reprinted 1.1.0-RC's seven banner paragraphs nearly word for word and still
linked stable 1.0.0 after 1.0.3 shipped.

### Approved framing

Pedram sometimes approves a release's title and highlights before it is cut.
That decision lives in `docs/agent-guides/release-framing/<tag>.md` on the
release branch, and it overrides "Picking the headline" in every phase:

- Phase 1 keeps the approved title and highlight order. Add a new user-visible
  change as an `Also in` bullet; never re-rank, re-add, or drop a highlight.
- Phase 3 leads the email subject, Discord, and X with the approved lead and
  uses only the approved headlines. Skip the re-scoring in Phase 3 step 2.
- Report the file in the Phase 1 report instead of a headline table.

Never put the framing in the notes as an HTML comment: `scripts/release.mjs`
copies the notes into `docs/releases.md`, where a comment is not valid MDX.

### Picking the headline

The headline is the feature that will excite the most users, not the one that
took the most work. Score every user-visible candidate 0 to 2 on each of:

| Score          | 2                                               | 1                                         | 0                                                    |
| -------------- | ----------------------------------------------- | ----------------------------------------- | ---------------------------------------------------- |
| **Reach**      | Every user                                      | Most users                                | Only opt-in, Encore, CLI-only, or one-platform users |
| **Visibility** | Seen without being told                         | Found when looked for                     | Invisible                                            |
| **Pull**       | A new ability users wanted, or a pain many felt | Nice to have                              | Minor                                                |
| **Showable**   | One screenshot or one sentence explains it      | Needs a short paragraph or a before/after | Needs background before it makes sense               |

Rules:

- **The lead (#1) must be on by default and reachable from the UI.** A
  setting any user can flip in Settings counts. An Encore Feature, a provider
  mode, or a CLI flag does not.
- **Highlights go in score order.** On a tie, a new ability beats a fix.
- **A fix earns a highlight only if many users felt the pain.** A crash few
  people hit is an `Also in` bullet, however hard it was to find.
- **Describe what the user gets, never a flag name.** "Agents can check back
  later in the same tab", not `cue schedule --here`.

**Calibration, v1.0.3.** The notes led with `cue schedule --here`: a CLI flag
inside Cue, which is an Encore Feature most users have off (Reach 0). A crash
fix for huge transcripts, which few users hit, took a highlight slot. Starred
sessions and Reopen Closed Tab in Cmd+K, which every user would notice, were
bullets. The better lead was 🌗 themes following the device's light and dark
mode, with Settings search flipping settings in place and starred sessions and
Reopen Closed Tab in Cmd+K as the next highlights:

| Candidate                                          | Reach | Visibility | Pull | Showable | Total |
| -------------------------------------------------- | ----- | ---------- | ---- | -------- | ----- |
| 🌗 Themes follow the device's light and dark mode  | 2     | 1          | 2    | 2        | 7     |
| ⚙️ Settings search flips settings in place         | 2     | 2          | 1    | 2        | 7     |
| ⭐ Starred sessions and Reopen Closed Tab in Cmd+K | 2     | 1          | 1    | 2        | 6     |
| ⏰ `cue schedule --here` (the lead that shipped)   | 0     | 0          | 1    | 1        | 2     |
| 🧠 Huge transcripts no longer crash                | 0     | 0          | 1    | 1        | 2     |

Themes wins the tie because it is a new ability users asked for. It is off
until you turn it on, but it is one switch in Settings > Themes, so it passes
the lead rule.

### RC notes are a delta

A feature that is on `main` belongs in the stable notes only, even though rc
contains it too. Prove rc-only with git, per feature: the file or setting does
not exist on `origin/main`, or no commit on `origin/main` has a matching
**subject** (`git log origin/main --format=%s | grep -i ...`). Do not compare
SHAs: main squash-merges and rc merge-commits, so the same change has
different SHAs on each branch. Match subjects, not bodies.

### Dedup check (moderator)

Compare the two feature lists. Anything in both goes to the stable notes only;
tell the RC owner to cut it. Two items about the same area are not duplicates
if they describe different behavior.

Before clearing Phase 1, challenge each owner's #1 against "Picking the
headline": does it pass the lead rule, and does any lower candidate outscore it
on Reach or Pull? If the pick is wrong, send the owner the better candidate and
have the notes reordered. This is the moderator's own check, not a human gate.
Then move on; there is no approval step.

## Phase 2: Publish (sequential)

1. **Stable owner:** `tag --branch main --wait-min 15`. On `3`, report and run
   it again when asked. Then `watch --tag vX --max-min 20` until it exits `0`.
   Report the release URL, the run URL, and the verify output.
2. **RC owner** (only after the stable release verifies, or straight away for an
   rc-only release): the same with `--branch rc`. If `verify` reports an empty
   public release and a loaded draft, run `verify --tag vX-RC --repair`.
3. **Both owners:** `bump --branch <b>` once their release verifies, then report
   the new tip SHA. Nothing else is pushed to a branch between its tag and its
   bump.

## Phase 3: Announce (RunMaestro.ai)

Start only after every release in scope verifies.

1. Re-read the published notes (`gh release view <tag> -R RunMaestro/Maestro`).
   The copy comes from the published text, never from a draft.
2. **Do not repeat the last announcement.** Read the previous email template
   and Discord post. Lead with what is new since then; anything the last email
   already covered gets one short line at most.
   **An approved framing wins.** If `docs/agent-guides/release-framing/<tag>.md`
   exists on the release branch (`gh api repos/RunMaestro/Maestro/contents/docs/agent-guides/release-framing/<tag>.md?ref=<branch> -q .content | base64 -d`),
   use its lead and headlines and skip the re-scoring below.
   **Otherwise, score the published highlights again for this audience** with the rubric
   in "Picking the headline". Email, Discord, and X readers did not read the
   notes, so the notes' order is input, not a rule: lead with the top scorer
   among published features, even when the notes lead with something else, and
   report any change of lead. The email subject names the #1 in user words,
   never a flag name.
   **Write it to be forwarded.** The "Voice" rules in Phase 1 apply to every
   channel. Open on the reader's pain or the scene the lead changes, not on the
   version number. Give the #1 a screenshot or a one-line demo the reader can
   picture. End the email with a direct ask to pass it on to someone it fits
   (for example, someone running several agents in several terminals), written
   fresh for this release's lead.
3. Discord: `--preview` first, then post one message to #announcements with
   `--everyone`. Report the message ID. CI no longer posts releases to Discord,
   so this is the only announcement.
4. Email: run `node scripts/email-templates/must-include.cjs` (in RunMaestro.ai) <!-- doc-refs-ignore -->
   first. It lists the subjects queued for the next email, and each one goes into
   the copy with the emphasis its ask calls for: `--send` refuses an email that
   misses one, and an RC-only email leaves the queue for the next full-list one.
   `/maestro-email-topic` adds to that queue. Then build the template, send the
   draft to `pedram@runmaestro.ai`, confirm every link returns 200, and broadcast. Report the broadcast ID and the
   recipient count.
   **Every email carries one blog spotlight**, placed after the release
   content: a short line telling readers the blog has techniques for getting
   more out of Maestro, then the most recent post nobody has emailed yet.
   `node scripts/blog-spotlight.mjs pick` (in RunMaestro.ai) chooses it: the
   newest published post that is not a Release post and is not in the ledger
   (`scripts/email-templates/blog-spotlight.jsonl`). Never pick it by hand and <!-- doc-refs-ignore -->
   never reuse a post: `send-announcement.cjs --send` refuses a spotlight the
   ledger already holds and records the slug on a successful broadcast. When
   `pick` exits `2`, every post has been emailed: send the email without a
   spotlight and say so in the report.
5. **Report the Resend contact count every time.** The plan allows 5,000
   contacts. At 4,500 or more, say so in a `> [!WARNING]` so the conductor can
   reconsider the plan before a broadcast gets refused.
6. **Art: one new painting per release.** Generate it in the Artlist AI Toolkit
   the way the site's art is made (the RunMaestro.ai agent's
   `maestro-art-source-artlist` memory): a fresh session from
   `https://toolkit.artlist.io/new?mode=image`, Nano Banana 2, 16:9 at 2K, royal
   purple velvet, the house style suffix. The scene is drawn from the step 2
   lead, and every version in scope is lettered in gold where it can be read
   (`1.0.3` and `1.1.4 RC` on banners, for example). List `art/artlist/release-*`
   first and pick a different subject than the last release. Make up to three
   takes and reject any that misspells a version. Archive every take as
   `art/artlist/release-<versions>-<subject>-v<n>.png`, and export the pick as a
   2048px JPEG, `release-<versions>-<subject>-share.jpg`.
7. **X: the last announcement out.** One post as @RunMaestroAI with the share
   JPEG: `node scripts/x-post.mjs --text-file <f> --image <share.jpg>`, with
   `--dry-run` first. The text file holds the post, a line of exactly `---`,
   then the follow-up: one short line plus the release page URL (both pages for
   `all`, if they fit). Each part is at most 280 weighted characters (a URL
   counts 23). The post carries no URL and must make sense alone: name each
   version and lead with the step 2 top scorer in user words. The script posts
   the first part and queues the second, and the RunMaestro.ai Cue command
   `x-followups` sends it as a reply 30 minutes later. Do not wait for that reply
   or post it by hand. The notes style rules apply: one emoji per item, no
   em or en dashes, and no line from the previous release post (read the last <!-- doc-refs-ignore -->
   `scripts/announce-drafts/*-x.md`). Report the tweet URL.
8. Commit the template, the Discord draft, the art, and the X text
   (`scripts/announce-drafts/<versions>-x.md`) to RunMaestro.ai.

## Phase 3b: Privacy ledger (stable releases only)

Every stable release refreshes https://runmaestro.ai/privacy, even when nothing
changed: the page's "Last reviewed" line names the date and the Maestro version,
and that line is part of the claim. RC-only releases skip this phase; the page
describes what `main` ships.

1. **Stable owner audits.** Read the version the page was last reviewed against
   (the "Last reviewed ... against Maestro X" line), then audit every outbound
   call between that tag and the new one. The search that found every call in
   the 1.0.4 audit: every `https://` host in `src/main`, `src/shared`, `src/cli`
   and `src/renderer` (tests excluded), then each `fetch` / `fetchWithTimeout`
   call site. For each call, check its payload, its gate, and the default of that
   gate. Also check that every Settings path the page names still exists.
   Compare against the code at the tag (`git show vX:<path>`), never against a
   working tree.
2. **Hand off to RunMaestro.ai** with `dispatch --new-tab --notify-on-complete`.
   The brief lists what is unchanged, every change with its `file:line`, and the
   new review date and version. The page is
   `src/components/v3/pages/V3PrivacyPage.tsx` in RunMaestro.ai. The site agent <!-- doc-refs-ignore -->
   re-verifies each claim at the tag, follows the code where the brief is wrong,
   then commits, pushes, and deploys.
3. **Confirm live.** Fetch `https://runmaestro.ai/privacy/` and grep for the new
   review date and version string.

## Phase 4: Report (moderator)

One message to the conductor, ending with a BLUF. The tweet URL in it is what
`finish` reads to confirm the announcement went out, so write it in full
(`https://x.com/RunMaestroAI/status/<id>`):

| Item                          | Evidence                         |
| ----------------------------- | -------------------------------- |
| Each release                  | Release URL, run URL, verify ✅  |
| Each bump                     | New tip SHA, CI status           |
| Discord                       | Message ID                       |
| Email                         | Broadcast ID, recipients         |
| Queued email subjects         | Ids covered, or "queue empty"    |
| Blog spotlight                | Post slug, or "none left"        |
| Resend contacts               | Count (warn at 4,500)            |
| Release art                   | Share JPEG path, Artlist session |
| X                             | Tweet URL                        |
| Privacy ledger (stable only)  | Site commit, live review date    |
| Anything that needed recovery | What happened, what fixed it     |

## Recovery

| Symptom                                                                     | Response                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A check failed in a test unrelated to the release                           | Re-run the failed jobs once (`gh run rerun <id> --failed`). A second failure stops the release: report the test name and error                                                                                                                                  |
| A check failed in something the release changed                             | Stop. The branch owner fixes it on main (merged into rc for rc), then `tag` again                                                                                                                                                                               |
| A platform build failed                                                     | The draft stays unpublished with the files that built. Re-run the failed build job; the publish step attaches the rest and publishes                                                                                                                            |
| Empty public release, curated draft holds the files                         | `verify --tag vX --repair`                                                                                                                                                                                                                                      |
| Two release runs for one tag                                                | `watch` cancels the twin; nothing to do                                                                                                                                                                                                                         |
| An agent's turn hit the 30-minute limit                                     | Ask it to check state first (`preflight`, `watch`, `verify` are all safe to repeat) and not redo work that landed                                                                                                                                               |
| Resend refuses the broadcast                                                | Stop. Report the error; the broadcast stays a draft and can be sent later without rebuilding                                                                                                                                                                    |
| Artlist hangs or every Interceptor verb goes stale                          | Retry once in a fresh `INTERCEPTOR_GROUP`. A second failure: post nothing to X, report the session URL. The conductor decides                                                                                                                                   |
| `x-post.mjs` refuses (wrong account, no compose, link above the `---` line) | Nothing was posted. For a link, move it below `---` and run it again. Otherwise report the error; the post can go out later from the committed text and the share JPEG                                                                                          |
| `x-post.mjs` exits with an error after the post went up                     | Do not run it again. Find the post on https://x.com/RunMaestroAI, then run `node scripts/x-followup.mjs list` in RunMaestro.ai to see whether its link is queued. If it is not: `node scripts/x-followup.mjs add --key <name> --post <url> --text-file <draft>` |
