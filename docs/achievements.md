---
title: Achievements
description: Level up through 11 conductor-themed ranks based on your cumulative Auto Run time.
icon: trophy
---

Maestro features a conductor-themed achievement system that tracks your cumulative Auto Run time. The focus is simple: **longest run wins**. As you accumulate Auto Run hours, you level up through 11 ranks inspired by the hierarchy of orchestral conductors.

![Achievements](./screenshots/achievements.png)

## Conductor Ranks

| Level | Rank                          | Time Required | Example Conductor              |
| :---: | ----------------------------- | ------------- | ------------------------------ |
|   1   | **Apprentice Conductor**      | 15 minutes    | Gustavo Dudamel (early career) |
|   2   | **Assistant Conductor**       | 1 hour        | Marin Alsop                    |
|   3   | **Associate Conductor**       | 8 hours       | Yannick Nezet-Seguin           |
|   4   | **Resident Conductor**        | 24 hours      | Jaap van Zweden                |
|   5   | **Principal Guest Conductor** | 1 week        | Esa-Pekka Salonen              |
|   6   | **Chief Conductor**           | 30 days       | Andris Nelsons                 |
|   7   | **Music Director**            | 3 months      | Sir Simon Rattle               |
|   8   | **Maestro Emeritus**          | 6 months      | Bernard Haitink                |
|   9   | **World Maestro**             | 1 year        | Kirill Petrenko                |
|  10   | **Grand Maestro**             | 5 years       | Riccardo Muti                  |
|  11   | **Titan of the Baton**        | 10 years      | Leonard Bernstein              |

## Reaching the Top

Since Auto Runs can execute in parallel across multiple Maestro sessions, achieving **Titan of the Baton** (Level 11) is technically feasible in less than 10 calendar years. Run 10 agents simultaneously with worktrees and you could theoretically hit that milestone in about a year of real time.

But let's be real - getting to Level 11 is going to take some serious hacking. You'll need a well-orchestrated fleet of agents running around the clock, carefully crafted playbooks that loop indefinitely, and the infrastructure to keep it all humming. It's the ultimate test of your Maestro skills.

The achievement panel shows your current rank, progress to the next level, and total accumulated time. Each rank includes flavor text and information about a legendary conductor who exemplifies that level of mastery.

## About Maestro

Your achievements are in the **About Maestro** window. To open it, choose **About** at the foot of the Left Bar hamburger menu, run **About Maestro** from Quick Actions (`Cmd+K` / `Ctrl+K`), or run `maestro-cli open about`.

The window is a small theatre in a gold frame:

- The marquee at the top shows the version and the build commit. Click them to copy the version, commit, operating system and architecture for a bug report. `maestro-cli version` prints the same.
- The achievement card shows the conductor portrait for your current level, your progress to the next level, and your Auto Run totals. Each of the 11 levels has its own portrait. Hover over a level on the progress bar, or click it, to read about that rank. **Path to the Podium: Timeline** shows when you reached each level. Click its heading to show or hide it.
- **Global Statistics** is printed as a theatre ticket. It shows your lifetime totals across all agents (sessions, messages, tokens, hands-on time, and cost when it is known) and the date you started to use Maestro. Claude Code deletes old transcripts, so for a period with no transcripts left, Maestro estimates Claude usage from Claude Code's own usage counters (`stats-cache.json` in each Claude config folder). The estimate never counts a conversation twice, and its cost uses today's prices.
- After you register on the [Leaderboard](#leaderboard), a strip under your Auto Run totals shows your rank, the conductor directly ahead of you, the conductor directly behind you, and the time between you. A mark beside your rank (for example `▲3`) shows how many places you moved since your last visit, and the **Longest Run** tile shows your rank on that leaderboard. `maestro-cli leaderboard-standing` prints the same. If you are not registered, the strip is not shown and Maestro does not contact the leaderboard.
- The icons in the header open the Maestro website, Discord, the docs, the swag shop, and the privacy policy. Hover over an icon to see what it opens.
- **GitHub** opens the Maestro repository. **Join Leaderboard** (**Leaderboard** after you register) opens the [Leaderboard](#leaderboard) registration.

**Settings** -> **About** shows the version and the same five links as pills. The swag shop is also in Quick Actions as **Swag Shop**.

## Standing Ovation

When you reach a new rank, the Standing Ovation takes the stage: the new level's conductor portrait in a gold ring, in front of a house on its feet, with roses thrown onto the stage and a burst of confetti. The card shows the rank, its flavor text, its example conductor, your Auto Run totals, and the next rank to chase. **Take a Bow** closes it; **Share Achievement** copies or saves the share image. **Join Global Leaderboard** shows until you register for the [Leaderboard](#leaderboard). The shirt icon opens the Maestro swag shop.

| Setting                                                                  | Default | What it does                                                          |
| ------------------------------------------------------------------------ | ------- | --------------------------------------------------------------------- |
| **Settings > Display > Rendering Options > Disable confetti animations** | Off     | Skips the confetti.                                                   |
| **Settings > General > Applause > Applause on level-up**                 | Off     | Plays a short recording of real applause, once, as the ovation opens. |

With **Reduce motion** turned on in your operating system, the roses are not thrown and the house stands still.

The applause is a real curtain call: "2023-06-03 Ronacher Wien Schlussaplaus Publikum-Musical" by DrTrumpet, [Wikimedia Commons](https://commons.wikimedia.org/wiki/File:2023-06-03_Ronacher_Wien_Schlussaplaus_Publikum-Musical.ogg), licensed [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0). Maestro plays its first 13 seconds, in mono, with a fade in and out.

## Sharing Your Achievements

Generate a shareable image of your achievements to celebrate milestones or compare progress with other Maestro users. The share image captures **unique statistics not tracked anywhere else** in the app.

![Achievement Share Image](./screenshots/achievements-share.png)

**To generate a share image:**

1. Open [About Maestro](#about-maestro)
2. Click the share icon in the top-right corner of the achievement card
3. Pick a background: click the dots under the card, or press the left and right arrow keys. Each background is a theatre painting, and the card is hung in the gilt frame. The preview is the exact image you share, frame included. Maestro remembers your choice for the next share.
4. Choose **Copy to Clipboard** or **Save as Image**

From a script, `maestro-cli achievement-card --output card.png` saves the same image. Add `--background <number or name>` to pick the painting (`--list-backgrounds` lists them), or `--copy` to put the card on the clipboard.

### Stats Captured in Share Images

The share image includes comprehensive usage statistics:

| Stat                  | Description                                          |
| --------------------- | ---------------------------------------------------- |
| **Sessions**          | Total number of AI sessions created                  |
| **Total Tokens**      | Cumulative tokens processed across all sessions      |
| **Total AutoRun**     | Cumulative Auto Run execution time                   |
| **Longest AutoRun**   | Your personal record for longest continuous Auto Run |
| **Hands-on Time**     | Time spent actively interacting with Maestro         |
| **Registered Agents** | Peak number of agents you've configured              |
| **Parallel AutoRuns** | Peak simultaneous Auto Runs achieved                 |
| **Parallel Queries**  | Peak simultaneous AI queries in flight               |
| **Queue Depth**       | Peak message queue depth reached                     |

These peak usage stats are tracked automatically and persist across sessions. They represent your high-water marks - evidence of your most intensive Maestro orchestrations.

A peak only ever moves up. Nothing ages it out, prunes it, or recomputes it from your current setup, so a record you set months ago still stands even if you have since slimmed down to a handful of agents. Maestro enforces that when the value is written to disk rather than in the window that observed it, so a second window, or a window that is still starting up, cannot lower a record another one set.

## Keyboard Mastery

Separate from Conductor ranks, Maestro tracks your **keyboard mastery** based on shortcut usage. As you discover and use more keyboard shortcuts, you level up through 5 mastery levels:

| Level | Title            | Shortcuts Used |
| :---: | ---------------- | -------------- |
|   0   | Beginner         | 0-24%          |
|   1   | Student          | 25-49%         |
|   2   | Performer        | 50-74%         |
|   3   | Virtuoso         | 75-99%         |
|   4   | Keyboard Maestro | 100%           |

Mastery counts only the shortcuts that have a chord bound, so unassigned actions never hold you below 100%.

Your current keyboard mastery level and progress are shown in the **Keyboard Shortcuts panel** (press `?` or `Cmd/Ctrl+/` to open). The panel displays which shortcuts you've used (marked with a checkmark) and which remain to be discovered. See [Keyboard Shortcuts](./keyboard-shortcuts) for the full shortcut reference.

## Leaderboard

Opt-in to compete with fellow Maestro users on the global **Leaderboard** at [RunMaestro.ai](https://runmaestro.ai). Sign up to have your stats tracked and compete for top rankings.

![Leaderboard](./screenshots/leaderboard.png)

The leaderboard tracks two competitive categories:

| Category                     | Description                                      |
| ---------------------------- | ------------------------------------------------ |
| **Cumulative Auto Run Time** | Total time spent in Auto Run across all sessions |
| **Longest Single Auto Run**  | Personal record for longest continuous Auto Run  |

Each entry shows the user's conductor badge level, social links, and ranking. Your stats sync across devices when you're signed in, so your achievements follow you wherever you use Maestro.

Your leaderboard avatar is sourced from GitHub. Link your GitHub profile in the registration form, and update your picture on GitHub to change how it appears on the leaderboard.

### If the leaderboard falls behind your local time

Auto Run time is credited on your machine as it is earned and sent to the
leaderboard when the run finishes, so a run that lasts for days leaves the
leaderboard behind until it ends. To post its time sooner, open the leaderboard
panel and click **Push Up**. Time you push early is not counted again when the run
finishes. If you use several machines and the leaderboard is already ahead of this
one, Push Up has nothing to send, and the run's time is added when it finishes.

When a submission cannot go through (you are offline, the server is unreachable,
or you quit mid-run before the time was sent), Maestro keeps the unsent time in a
queue and ships it as soon as a later submission goes through, or at the next launch,
instead of dropping it. Each piece of time keeps the same id every time it is
sent, so the leaderboard counts it once even when the server took it before it
reported a failure. A
**Push Up** that fails is not queued: click it again, and it works out what is
missing afresh.

Occasionally time still goes missing - usually from a crash or a machine that
was offline for a long stretch. The leaderboard adds up the time it receives, so
it cannot backfill on its own: later runs only ever add their own time. When
Maestro detects a gap, it warns you. **Push Up** sends the missing time in one go
and tells you how much it sent. **Pull Down** compares the two totals first, and
offers **Push Difference** when your machine is ahead.
