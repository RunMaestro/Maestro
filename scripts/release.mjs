#!/usr/bin/env node
/**
 * Mechanical steps of a Maestro release, one subcommand per step.
 *
 * The judgment work (release notes, deciding what is rc-only, announcement copy)
 * belongs to the agents in the release group chat. Everything that can be
 * checked by a machine lives here, so an agent makes one call and reads a
 * pass/fail instead of rediscovering the process. The process itself is
 * docs/agent-guides/RELEASE-RUNBOOK.md.
 *
 * Usage:
 *   node scripts/release.mjs preflight --scope main|rc|all [--json]
 *   node scripts/release.mjs kickoff   --scope main|rc|all [--dry-run]
 *                                              [--main-agent <id>] [--rc-agent <id>] [--site-agent <id>]
 *                                              [--supervisor <agent>] [--no-supervise]
 *   node scripts/release.mjs queued    [--cancel]
 *   node scripts/release.mjs finish    [--chat <id|name>] [--tag <tag>]... [--wait-min <n>] [--no-nudge]
 *   node scripts/release.mjs draft     --tag <tag> [--show] [--create] [--title <t>] [--notes-file <f>]
 *   node scripts/release.mjs tag       --branch main|rc [--sha <sha>] [--wait-min <n>]
 *   node scripts/release.mjs watch     --tag <tag> [--max-min <n>] [--notes-file <approved>]
 *   node scripts/release.mjs verify    --tag <tag> [--repair] [--notes-file <approved>]
 *   node scripts/release.mjs bump      --branch main|rc [--dry-run]
 *   node scripts/release.mjs jump      --branch main|rc [--dry-run]
 *
 * Exit codes:
 *   0  done / everything checks out
 *   1  a check failed (the output names it and links the run)
 *   2  misuse or a precondition was not met (nothing was changed)
 *   3  still in progress (checks or builds running); run the same command again
 *
 * Why it is written this way
 * -------------------------
 * - Agent turns end at 30 minutes. Waiting on CI inside a turn is what cut two
 *   agents off mid-release on 2026-09-25, so nothing here waits longer than the
 *   caller asks (`--wait-min`, `--max-min`, default well under the limit), and
 *   "still running" is its own exit code rather than a failure.
 * - Pushing a tag IS publishing: .github/workflows/release.yml builds and
 *   publishes on the tag push. So `tag` refuses unless the curated draft exists
 *   and every check on the commit passed.
 * - Tags and version bumps are pushed with --no-verify. The pre-push hook's only
 *   job for them is the full test suite, which already ran on the commit (tag)
 *   or cannot be affected by a version string (bump); its main-branch guards are
 *   re-checked here instead. CI still runs on the bump commit.
 * - Starting the chat is not the job; the release shipping is. `kickoff`
 *   schedules a Cue task that runs `finish` on an interval, and `finish` is
 *   the only thing that declares a release done: every tag published and
 *   verified, every branch bumped past it, the X post live. Then it archives
 *   the chat and cancels its own schedule. On 2026-10-20 a moderator stalled
 *   an hour waiting for a "go" nobody needed to give, and nothing noticed.
 * - A release never races the branch cascade. `kickoff` with a cascade running,
 *   or with main commits missing from rc, parks the release and makes sure a
 *   cascade runs; that cascade starts it when every branch is in step. `tag`
 *   waits for a running cascade too. On 2026-12-26 the two ran side by side.
 * - The bump is built with git plumbing (temporary index, commit-tree), so it
 *   never touches a working tree. The shared checkout usually has other agents'
 *   uncommitted work in it and must stay on main.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runningCascadePid } from './lib/cascade-lock.mjs';
import { agentsIn } from './lib/checkout-agents.mjs';
import {
	WINDOWS_SIGNATURE_ASSET,
	macUpdaterManifestProblem,
	truncatedAssetNames,
	windowsSignatureProblem,
} from './lib/release-assets.mjs';
import {
	cascadeReason,
	queueRelease,
	readQueuedRelease,
	takeQueuedRelease,
} from './lib/release-queue.mjs';
import { RELEASE_NOTES_PAGE, releaseNotesPage } from './lib/release-notes-page.mjs';
import {
	channelMismatch,
	findLineJumps,
	isRcVersion,
	nextVersion,
	parseVersion,
	rcBehindMainProblem,
} from './lib/release-versions.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = process.env.MAESTRO_RELEASE_REPO || 'RunMaestro/Maestro';
const DEFAULT_CLI = '/Applications/Maestro.app/Contents/Resources/maestro-cli.js';
const CLI = process.env.MAESTRO_CLI || DEFAULT_CLI;
const RUNBOOK = path.join(ROOT, 'docs', 'agent-guides', 'RELEASE-RUNBOOK.md');
const BAD_CONCLUSIONS = new Set([
	'failure',
	'timed_out',
	'cancelled',
	'action_required',
	'startup_failure',
	'stale',
]);

// ---------------------------------------------------------------------------
// Plumbing
// ---------------------------------------------------------------------------

class Exit extends Error {
	constructor(code, message) {
		super(message);
		this.code = code;
	}
}

const fail = (message) => {
	throw new Exit(1, message);
};
const misuse = (message) => {
	throw new Exit(2, message);
};
const pending = (message) => {
	throw new Exit(3, message);
};

function run(cmd, args, { input, env } = {}) {
	try {
		return execFileSync(cmd, args, {
			cwd: ROOT,
			encoding: 'utf-8',
			input,
			env: env ? { ...process.env, ...env } : process.env,
			stdio: ['pipe', 'pipe', 'pipe'],
			maxBuffer: 64 * 1024 * 1024,
		}).trim();
	} catch (error) {
		const detail = (error.stderr || error.stdout || error.message || '').toString().trim();
		throw new Error(`${cmd} ${args.join(' ')} failed: ${detail}`);
	}
}

const git = (...args) => run('git', args);
/** A file's exact contents at `rev`. `git()` trims, which drops the trailing newline. */
const gitFileAt = (rev, file) =>
	execFileSync('git', ['show', `${rev}:${file}`], {
		cwd: ROOT,
		encoding: 'utf-8',
		maxBuffer: 64 * 1024 * 1024,
	});
const gh = (...args) => run('gh', args);
const ghJson = (...args) => JSON.parse(gh(...args) || 'null');
/** `gh api --paginate --jq '.[]'` style output: one JSON value per line. */
const ghLines = (...args) =>
	gh(...args)
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** YYYY-MM-DD in the conductor's timezone, not UTC. */
const localDate = () => new Date().toLocaleDateString('en-CA');

function parseArgs(argv) {
	const opts = { _: [] };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg.startsWith('--')) {
			opts._.push(arg);
			continue;
		}
		if (arg.startsWith('--no-')) {
			opts[arg.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = false;
			continue;
		}
		const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
		const next = argv[i + 1];
		if (next === undefined || next.startsWith('--')) opts[key] = true;
		else {
			// A repeated flag (--tag a --tag b) collects every value.
			if (key in opts) opts[key] = [opts[key], next].flat();
			else opts[key] = next;
			i++;
		}
	}
	return opts;
}

function needBranch(opts) {
	if (opts.branch !== 'main' && opts.branch !== 'rc') misuse('--branch must be main or rc');
	return opts.branch;
}

function needTag(opts) {
	if (typeof opts.tag !== 'string' || !/^v\d+\.\d+\.\d+(-RC)?$/.test(opts.tag)) {
		misuse('--tag must look like v1.0.1 or v1.1.0-RC');
	}
	return opts.tag;
}

function scopeBranches(opts) {
	const scope = opts.scope;
	if (scope === 'all') return ['main', 'rc'];
	if (scope === 'main' || scope === 'rc') return [scope];
	misuse('--scope must be main, rc, or all');
}

const isRcTag = isRcVersion;
const versionOf = (tag) => tag.replace(/^v/, '');
const releaseUrl = (tag) => `https://github.com/${REPO}/releases/tag/${tag}`;

// ---------------------------------------------------------------------------
// Git and GitHub facts
// ---------------------------------------------------------------------------

function fetchOrigin() {
	git('fetch', '--quiet', 'origin', 'main', 'rc');
}

function packageVersionAt(ref) {
	return JSON.parse(git('show', `${ref}:package.json`)).version;
}

function remoteTagCommit(tag) {
	const out = git('ls-remote', '--tags', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`);
	if (!out) return null;
	const lines = out.split('\n').map((l) => l.split('\t'));
	const peeled = lines.find(([, ref]) => ref.endsWith('^{}'));
	return (peeled ?? lines[0])[0];
}

function listReleases() {
	return ghLines('api', '--paginate', `repos/${REPO}/releases?per_page=100`, '--jq', '.[]');
}

function releasesForTag(tag, all = listReleases()) {
	const forTag = all.filter((r) => r.tag_name === tag);
	return {
		published: forTag.filter((r) => !r.draft),
		drafts: forTag.filter((r) => r.draft),
	};
}

const draftsOf = (releases) => releases.filter((r) => r.draft);

/**
 * main's version once the line jump its drafts ask for (if any) is made. rc
 * must stay above this line, so rc checks read it rather than package.json.
 */
function mainLineVersion(releases) {
	const current = packageVersionAt('origin/main');
	const { candidates } = findLineJumps('main', current, draftsOf(releases), null);
	return candidates.length === 1 ? candidates[0].to : current;
}

const draftLabel = (draft) =>
	`${draft.tag_name} (id ${draft.id}${draft.name ? `, "${draft.name}"` : ''})`;

function describeJump(jump) {
	if (jump.via === 'follow') return `rc must move above main's line, to ${jump.to}`;
	return `draft ${draftLabel(jump.draft)} asks for ${jump.to} in its ${jump.via}`;
}

function previousReleases(channel, count, all = listReleases()) {
	return all
		.filter((r) => !r.draft && (channel === 'rc') === isRcTag(r.tag_name))
		.sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at))
		.slice(0, count);
}

/** Check runs on a commit, latest attempt per check. */
function checkRuns(sha) {
	return ghLines(
		'api',
		'--paginate',
		`repos/${REPO}/commits/${sha}/check-runs?per_page=100&filter=latest`,
		'--jq',
		'.check_runs[] | {name, status, conclusion, url: .html_url}'
	);
}

/**
 * Checks that vouch for a commit. A commit pushed by a workflow (as the docs
 * sync was, up to v1.0.7) triggers no workflows, so it has no checks of its
 * own; walk back to the nearest ancestor that does, and
 * accept it only if everything since then is docs.
 */
function checksVouchingFor(sha) {
	let candidate = sha;
	for (let depth = 0; depth < 10; depth++) {
		const runs = checkRuns(candidate);
		if (runs.length > 0) {
			if (candidate !== sha) {
				const changed = git('diff', '--name-only', candidate, sha).split('\n').filter(Boolean);
				const nonDocs = changed.filter((f) => !f.startsWith('docs/'));
				if (nonDocs.length > 0) {
					fail(
						`${sha.slice(0, 9)} has no checks, and the nearest checked ancestor ` +
							`${candidate.slice(0, 9)} differs in non-docs files: ${nonDocs.join(', ')}`
					);
				}
			}
			return { commit: candidate, runs };
		}
		candidate = git('rev-parse', `${candidate}^`);
	}
	fail(`No checks found on ${sha.slice(0, 9)} or its last 10 ancestors`);
}

function summarizeChecks(runs) {
	const failed = runs.filter((r) => r.status === 'completed' && BAD_CONCLUSIONS.has(r.conclusion));
	const running = runs.filter((r) => r.status !== 'completed');
	return { failed, running, total: runs.length };
}

/** The 16 files every release carries (4 platforms, plus the 4 updater manifests). */
function expectedAssets(version) {
	return [
		`maestro-${version}-arm64-mac.dmg`,
		`maestro-${version}-arm64-mac.zip`,
		`maestro-${version}-x64-mac.dmg`,
		`maestro-${version}-x64-mac.zip`,
		'latest-mac.yml',
		`Maestro-Setup-${version}-x64.exe`,
		`Maestro-Portable-${version}-x64.exe`,
		'latest.yml',
		`maestro-${version}-x86_64.AppImage`,
		`maestro-${version}-amd64.deb`,
		`maestro-${version}-x86_64.rpm`,
		'latest-linux.yml',
		`maestro-${version}-arm64.AppImage`,
		`maestro-${version}-arm64.deb`,
		`maestro-${version}-aarch64.rpm`,
		'latest-linux-arm64.yml',
	];
}

function releaseRuns(tag) {
	return ghJson(
		'run',
		'list',
		'-R',
		REPO,
		'--workflow',
		'release.yml',
		'-L',
		'30',
		'--json',
		'databaseId,headBranch,status,conclusion,createdAt,url,event'
	)
		.filter((r) => r.headBranch === tag)
		.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

function worktreeFor(branch) {
	const blocks = git('worktree', 'list', '--porcelain').split('\n\n');
	for (const block of blocks) {
		const dir = block.match(/^worktree (.+)$/m)?.[1];
		if (block.includes(`\nbranch refs/heads/${branch}`)) return dir;
	}
	return null;
}

// ---------------------------------------------------------------------------
// preflight
// ---------------------------------------------------------------------------

function preflightBranch(branch, releases, mainVersion) {
	const ref = `origin/${branch}`;
	const sha = git('rev-parse', ref);
	const current = packageVersionAt(ref);
	const problems = [];

	// A line jump changes which version this release ships, so it is resolved
	// first and every check below looks at the version the release will carry.
	const { candidates, rejected } = findLineJumps(
		branch,
		current,
		draftsOf(releases),
		branch === 'rc' ? mainVersion : null
	);
	for (const r of rejected) {
		problems.push(`draft ${draftLabel(r.draft)} asks ${branch} for ${r.to}, refused: ${r.problem}`);
	}
	if (candidates.length > 1) {
		problems.push(
			`${candidates.length} drafts ask ${branch} for a new line (${candidates.map((c) => c.to).join(', ')}); keep one`
		);
	}
	const jump = candidates.length === 1 ? candidates[0] : null;
	if (jump) {
		problems.push(
			`${branch} is at ${current}; ${describeJump(jump)}. Run \`jump --branch ${branch}\`, then let CI pass on the version commit`
		);
	}

	const version = jump?.to ?? current;
	const tag = `v${version}`;
	const { published, drafts } = releasesForTag(tag, releases);

	const mismatch = jump ? null : channelMismatch(branch, version);
	if (mismatch) {
		problems.push(
			`${branch} carries version ${version}, which is on the wrong channel: ${mismatch}`
		);
	}
	const tagCommit = remoteTagCommit(tag);
	if (published.length > 0 || tagCommit) {
		problems.push(`${tag} is already tagged or released; bump ${branch} first`);
	}
	// `jump` moves the asking draft onto the new tag, so it counts as this tag's draft.
	if (drafts.length === 0 && !jump?.draft) {
		problems.push(`no draft release for ${tag}; write the notes first`);
	}
	if (drafts.length > 1) {
		problems.push(
			`${drafts.length} drafts carry ${tag} (ids ${drafts.map((d) => d.id).join(', ')})`
		);
	}

	let checks;
	try {
		const vouch = checksVouchingFor(sha);
		checks = { ...summarizeChecks(vouch.runs), commit: vouch.commit };
		if (checks.failed.length > 0) {
			problems.push(`failing checks: ${checks.failed.map((c) => c.name).join(', ')}`);
		}
	} catch (error) {
		problems.push(error.message);
	}

	let mainMissing;
	if (branch === 'rc') {
		mainMissing = mainCommitsMissingFrom(sha);
		if (mainMissing.length > 0) {
			problems.push(`${mainMissing.length} origin/main commit(s) are not in rc; merge main first`);
		}
	}

	const previous = previousReleases(branch, 2, releases).map((r) => r.tag_name);
	const draft = drafts[0] ?? jump?.draft;
	return {
		branch,
		sha,
		version,
		tag,
		current,
		jump: jump ? { from: current, to: jump.to, via: jump.via, draftId: jump.draft?.id } : null,
		draft: draft
			? {
					id: draft.id,
					name: draft.name,
					url: draft.html_url,
					bodyChars: (draft.body || '').length,
				}
			: null,
		previous,
		checks: checks
			? {
					total: checks.total,
					failed: checks.failed.map((c) => `${c.name} ${c.url}`),
					running: checks.running.map((c) => c.name),
					commit: checks.commit,
				}
			: null,
		mainMissing: mainMissing?.length,
		problems,
	};
}

/** Commits on origin/main that `sha` lacks, ignoring any that only sync docs/releases.md. */
function mainCommitsMissingFrom(sha) {
	const commits = git('log', '--format=%H', `${sha}..origin/main`).split('\n').filter(Boolean);
	return commits.filter((c) => {
		const files = git('diff-tree', '--no-commit-id', '--name-only', '-r', c).split('\n');
		return files.some((f) => f && f !== 'docs/releases.md');
	});
}

function preflight(opts, { quiet = false } = {}) {
	const branches = scopeBranches(opts);
	fetchOrigin();
	const releases = listReleases();
	const mainVersion = branches.includes('rc') ? mainLineVersion(releases) : null;
	const results = branches.map((b) => preflightBranch(b, releases, mainVersion));
	if (opts.json) console.log(JSON.stringify(results, null, 2));
	else if (!quiet) console.log(formatPreflight(results));
	return results;
}

function formatPreflight(results) {
	const lines = [];
	for (const r of results) {
		lines.push(`## ${r.branch}: ${r.tag}  (${r.sha.slice(0, 9)})`);
		if (r.jump) {
			const why =
				r.jump.via === 'follow' ? "rc moves above main's line" : `the draft's ${r.jump.via}`;
			lines.push(`- Line jump: ${r.jump.from} -> ${r.jump.to} (${why}); not made yet`);
		}
		lines.push(
			`- Draft: ${r.draft ? `${r.draft.name || '(untitled)'} ${r.draft.url} (${r.draft.bodyChars} chars)` : 'none'}`
		);
		lines.push(`- Previous releases on this channel: ${r.previous.join(', ') || 'none'}`);
		if (r.checks) {
			const state = r.checks.failed.length
				? `${r.checks.failed.length} failing`
				: r.checks.running.length
					? `${r.checks.running.length} still running`
					: `all ${r.checks.total} passed`;
			const on = r.checks.commit === r.sha ? '' : ` (on ancestor ${r.checks.commit.slice(0, 9)})`;
			lines.push(`- Checks: ${state}${on}`);
		}
		if (r.mainMissing !== undefined) lines.push(`- main commits missing from rc: ${r.mainMissing}`);
		lines.push(
			r.problems.length
				? r.problems.map((p) => `- ⚠️ ${p}`).join('\n')
				: '- ✅ Ready to tag once notes are final'
		);
		lines.push('');
	}
	return lines.join('\n').trim();
}

// ---------------------------------------------------------------------------
// kickoff
// ---------------------------------------------------------------------------

function cli(args) {
	return run(process.execPath, [CLI, ...args]);
}

function resolveAgents(opts, branches) {
	const agents = JSON.parse(cli(['list', 'agents', '--json']));
	const byId = (id) =>
		agents.find((a) => a.id === id || a.id.startsWith(id)) ?? misuse(`No agent ${id}`);
	const one = (label, matches, flag) => {
		if (matches.length === 1) return matches[0];
		misuse(
			`${matches.length === 0 ? 'No' : matches.length} agent(s) match the ${label} role; pass ${flag} <agent-id>`
		);
	};
	const roles = {};
	if (branches.includes('main')) {
		roles.main = opts.mainAgent
			? byId(opts.mainAgent)
			: one('main', agentsIn(worktreeFor('main'), agents).runners, '--main-agent');
	}
	if (branches.includes('rc')) {
		roles.rc = opts.rcAgent
			? byId(opts.rcAgent)
			: one('rc', agentsIn(worktreeFor('rc'), agents).runners, '--rc-agent');
	}
	roles.site = opts.siteAgent
		? byId(opts.siteAgent)
		: one(
				'announcement',
				agents.filter((a) => path.basename(a.cwd) === 'RunMaestro.ai'),
				'--site-agent'
			);

	// Participants join by @mention, so each name must pick out one agent.
	for (const agent of Object.values(roles)) {
		const namesakes = agents.filter((a) => a.name.toLowerCase() === agent.name.toLowerCase());
		if (namesakes.length > 1)
			misuse(`${namesakes.length} agents are named "${agent.name}"; rename one`);
	}
	return roles;
}

function buildBrief(scope, roles, results) {
	const today = localDate();
	const mention = (role) => (roles[role] ? `@${roles[role].name.replace(/\s+/g, '-')}` : null);
	const owners = [
		roles.main &&
			`- ${mention('main')} owns the stable release from \`main\` (worktree ${roles.main.cwd}).`,
		roles.rc &&
			`- ${mention('rc')} owns the release candidate from \`rc\` (worktree ${roles.rc.cwd}).`,
		`- ${mention('site')} owns the announcement: Discord #announcements, the subscriber email with every item in the must-include queue and its blog spotlight (one post no earlier email featured), then the release art and the X post as the last step.`,
	].filter(Boolean);
	return [
		`# Maestro Release (${scope}), ${today}`,
		'',
		'You are moderating a fully delegated Maestro release. The conductor handed releases to this',
		'group permanently. **There is no human approval gate**: draft, dedup, tag, verify, announce,',
		'and only stop to ask the conductor on a failure you cannot resolve or a decision nobody has',
		'made before.',
		'',
		'**Your own read-only (plan) mode is not a gate.** A moderator always runs read-only; that is',
		'why you delegate. Tagging, bumping and announcing are done by participants with full write',
		'access, so route each step the moment the one before it passes. Never stop to ask for a "go",',
		'and never wait for plan mode to be turned off: nobody is watching this chat to give one.',
		'',
		`A supervisor runs \`node ${path.join(ROOT, 'scripts/release.mjs')} finish\` on a schedule. It treats the`,
		'release as done only when every tag is published and verified, every branch is bumped past it,',
		'and your Phase 4 report carries the live tweet URL; then it archives this chat. An idle chat',
		'with anything missing gets a message naming what is missing.',
		'',
		`**Read the runbook before you route anything; it is the process:** \`${RUNBOOK}\``,
		'',
		'## Who owns what',
		...owners,
		'',
		'## Preflight (read-only snapshot taken at kickoff)',
		'',
		formatPreflight(results),
		'',
		`Re-run it any time with \`node ${path.join(ROOT, 'scripts/release.mjs')} preflight --scope ${scope}\`.`,
		'',
		'Start Phase 1 of the runbook now.',
	].join('\n');
}

function activeReleaseChat() {
	let chats;
	try {
		chats = JSON.parse(cli(['group-chat', 'list', '--json'])).chats ?? [];
	} catch (error) {
		if (/does not support|unknown command|group-chat/i.test(error.message)) return undefined;
		throw error;
	}
	return chats.find((c) => c.topic.startsWith(RELEASE_CHAT_PREFIX) && c.isActive) ?? null;
}

async function kickoff(opts) {
	const branches = scopeBranches(opts);
	const results = preflight({ scope: opts.scope }, { quiet: true });
	const roles = resolveAgents(opts, branches);
	const brief = buildBrief(opts.scope, roles, results);
	// The tags ride in the name so `finish` can tell what "shipped" means for this
	// chat without any state file.
	const name = `${RELEASE_CHAT_PREFIX} ${results.map((r) => r.tag).join(' + ')} ${localDate()}`;
	const briefFile = path.join(os.tmpdir(), `maestro-release-${opts.scope}-${Date.now()}.md`);
	const participants = Object.values(roles);
	const startArgs = [
		'group-chat',
		'start',
		name,
		...participants.flatMap((a) => ['-p', a.id]),
		'--moderator',
		opts.moderator || 'claude-code',
		'--message-file',
		briefFile,
		'--json',
	];

	if (opts.dryRun) {
		console.log(brief);
		console.log(
			`\n---\nWould run: maestro-cli ${startArgs.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ')}`
		);
		return;
	}

	const running = activeReleaseChat();
	if (running) misuse(`A release chat is already running: "${running.topic}" (${running.id})`);
	if (!opts.afterCascade && waitForCascade(opts, results)) return;
	fs.writeFileSync(briefFile, brief);
	if (running === undefined) {
		console.log(`This Maestro build cannot start group chats from the CLI yet.`);
		console.log(`Brief written to ${briefFile}.`);
		console.log(
			`Start a group chat by hand (moderator: claude-code) and paste the brief; participants: ${participants
				.map((a) => a.name)
				.join(', ')}.`
		);
		throw new Exit(2, 'group-chat start unavailable in the running app');
	}

	const result = JSON.parse(cli(startArgs));
	if (!result.success) fail(`group-chat start failed: ${result.error}`);
	console.log(
		`Started "${name}" (${result.chatId}) with ${participants.map((a) => a.name).join(', ')}.`
	);
	const blocked = results.filter((r) => r.problems.length);
	if (blocked.length)
		console.log(`Preflight flagged: ${blocked.flatMap((r) => r.problems).join('; ')}`);
	if (opts.supervise !== false) scheduleSupervisor(result.chatId, opts);
}

/**
 * Park the release when the branches are not in step, and make sure a cascade is
 * on its way. `--after-cascade` skips this: a commit pushed to main during the
 * cascade's last stage must not start another one, and `tag` still checks rc.
 */
function waitForCascade(opts, results) {
	const mainMissing = results.find((r) => r.branch === 'rc')?.mainMissing;
	const reason = cascadeReason({ cascadePid: runningCascadePid(), mainMissing });
	if (!reason) return false;
	queueRelease(ROOT, {
		...opts,
		supervisor: opts.supervisor || process.env.MAESTRO_CALLER_AGENT_ID,
	});
	// Read the lock again now that the release is parked. A cascade that ended in
	// between may have looked for it too early.
	const pid = runningCascadePid();
	if (!pid) cli(['cue', 'trigger', CASCADE_SUBSCRIPTION]);
	console.log(`Queued the ${opts.scope} release: ${reason}.`);
	console.log(
		`${pid ? 'The running cascade' : `Triggered ${CASCADE_SUBSCRIPTION}; it`} starts the release when every branch is in step.`
	);
	console.log('Cancel it with: node scripts/release.mjs queued --cancel');
	return true;
}

/** Show the release that waits for a cascade, or cancel it. */
function queuedCommand(opts) {
	const queued = opts.cancel ? takeQueuedRelease(ROOT) : readQueuedRelease(ROOT);
	if (!queued) {
		console.log('No release is queued.');
		return;
	}
	const { options, queuedAt } = queued;
	console.log(
		`${opts.cancel ? 'Cancelled' : 'Queued'}: ${options.scope} release from ${queuedAt}.`
	);
}

const CASCADE_SUBSCRIPTION = 'maestro-cascade';
const RELEASE_CHAT_PREFIX = 'Maestro Release';
const SUPERVISE_EVERY = '20m';
const superviseTaskName = (chatId) => `release-finish-${chatId.slice(0, 8)}`;

/**
 * A Cue interval task that runs `finish` until it reports the release done.
 * It goes to the agent that ran kickoff (Maestro stamps MAESTRO_CALLER_AGENT_ID
 * on every agent it spawns), or to --supervisor.
 */
function scheduleSupervisor(chatId, opts) {
	const agent = opts.supervisor || process.env.MAESTRO_CALLER_AGENT_ID;
	const command = `node ${path.join(ROOT, 'scripts/release.mjs')} finish --chat ${chatId}`;
	if (!agent) {
		console.log(`No supervisor agent; run \`${command}\` until it exits 0.`);
		return;
	}
	const prompt = [
		`Supervise the Maestro release in group chat ${chatId}. Run exactly:`,
		'',
		`    ${command}`,
		'',
		'Exit 0: it shipped and the chat is archived; relay the summary to the conductor.',
		'Exit 3: still in progress (or it nudged a stalled chat); report one line and stop.',
		'Exit 1: relay its output verbatim. Do no release work yourself and do not join the chat.',
	].join('\n');
	cli([
		'cue',
		'schedule',
		'--every',
		SUPERVISE_EVERY,
		'--agent',
		agent,
		'--name',
		superviseTaskName(chatId),
		'--label',
		`Supervise release ${chatId.slice(0, 8)}`,
		'--prompt',
		prompt,
	]);
	console.log(
		`Supervising every ${SUPERVISE_EVERY} from agent ${agent} (${superviseTaskName(chatId)}).`
	);
}

// ---------------------------------------------------------------------------
// finish
// ---------------------------------------------------------------------------

function groupChats() {
	return JSON.parse(cli(['group-chat', 'list', '--all', '--json'])).chats ?? [];
}

function chatState(chatId, tail = 0) {
	return JSON.parse(cli(['group-chat', 'status', chatId, '--tail', String(tail), '--json'])).chat;
}

const isBusy = (chat) => (chat.state ?? (chat.isActive ? 'busy' : 'idle')) !== 'idle';

function resolveReleaseChat(ref) {
	const chats = groupChats().filter((c) => c.topic.startsWith(RELEASE_CHAT_PREFIX));
	if (ref) {
		const hits = chats.filter((c) => c.id === ref || c.id.startsWith(ref) || c.topic === ref);
		if (hits.length !== 1) misuse(`${hits.length} release chats match ${ref}`);
		return hits[0];
	}
	const live = chats.filter((c) => !c.archived);
	if (live.length !== 1) misuse(`${live.length} unarchived release chats; pass --chat <id>`);
	return live[0];
}

const TWEET_URL = /https:\/\/(?:x|twitter)\.com\/RunMaestroAI\/status\/(\d+)/gi;

/** The newest tweet URL the moderator reported, if fxtwitter shows it is live. */
async function liveTweet(messages) {
	const moderator = messages.filter((m) => m.participantName === 'moderator');
	for (const m of moderator.reverse()) {
		const ids = [...m.content.matchAll(TWEET_URL)].map((x) => x[1]);
		for (const id of ids.reverse()) {
			const res = await fetch(`https://api.fxtwitter.com/RunMaestroAI/status/${id}`).catch(
				() => null
			);
			if (res?.ok) return `https://x.com/RunMaestroAI/status/${id}`;
		}
	}
	return null;
}

/** What is still missing before this release counts as shipped. */
async function releaseGaps(tags, messages) {
	fetchOrigin();
	const gaps = [];
	for (const tag of tags) {
		const branch = isRcTag(tag) ? 'rc' : 'main';
		if (!releasesForTag(tag).published.length) {
			gaps.push(`${tag} is not published`);
			continue;
		}
		let verified;
		try {
			verified = !verifyCommand({ tag, quietFailure: true }).some((r) => r.startsWith('❌'));
		} catch (error) {
			verified = false;
			console.log(error.message);
		}
		if (!verified) gaps.push(`${tag} does not verify`);
		if (packageVersionAt(`origin/${branch}`) === versionOf(tag))
			gaps.push(`${branch} is not bumped past ${tag}`);
	}
	const tweet = await liveTweet(messages);
	if (!tweet)
		gaps.push('no live @RunMaestroAI tweet URL in a moderator message (Phase 3 step 7 / Phase 4)');
	return { gaps, tweet };
}

async function finishCommand(opts) {
	const chat = resolveReleaseChat(typeof opts.chat === 'string' ? opts.chat : undefined);
	const tags = [opts.tag ?? chat.topic.match(/v\d+\.\d+\.\d+(?:-RC)?/gi) ?? []].flat();
	if (!tags.length) misuse(`Cannot read a tag from "${chat.topic}"; pass --tag <tag>`);
	for (const tag of tags) needTag({ tag });

	const deadline = Date.now() + Number(opts.waitMin ?? 0) * 60_000;
	let state = chatState(chat.id, 50);
	while (isBusy(state) && Date.now() < deadline) {
		await sleep(30_000);
		state = chatState(chat.id, 50);
	}

	const { gaps, tweet } = await releaseGaps(tags, state.messages);
	if (!gaps.length) {
		cli(['group-chat', 'archive', chat.id]);
		try {
			cli(['cue', 'schedule', '--cancel', superviseTaskName(chat.id)]);
		} catch {
			// Nothing scheduled (kickoff ran with --no-supervise); nothing to cancel.
		}
		console.log(
			[
				`Shipped: ${tags.map((t) => releaseUrl(t)).join(', ')}`,
				`Tweet: ${tweet}`,
				`Archived "${chat.topic}" (${chat.id}).`,
			].join('\n')
		);
		return;
	}

	const missing = gaps.map((g) => `- ${g}`).join('\n');
	if (isBusy(state)) pending(`"${chat.topic}" is still working. Missing so far:\n${missing}`);
	if (opts.nudge !== false) {
		const nudge = [
			'Supervisor check: this release is not finished, and the chat is idle. Still missing:',
			missing,
			'',
			'There is no approval gate and nobody will reply "go"; your own read-only mode never',
			'gates participants. Route the next runbook step now. If a step failed in a way the',
			'runbook cannot recover, say exactly what failed in your report.',
		].join('\n');
		cli(['group-chat', 'send', chat.id, nudge]);
		pending(`"${chat.topic}" was idle with work left; nudged it. Missing:\n${missing}`);
	}
	fail(`"${chat.topic}" is idle and unfinished:\n${missing}`);
}

// ---------------------------------------------------------------------------
// draft
// ---------------------------------------------------------------------------

// gh cannot take JSON input through the helpers above without a pipe, so
// requests with a body go through this.
function ghApiWithBody(method, endpoint, body) {
	return JSON.parse(
		run('gh', ['api', '-X', method, endpoint, '--input', '-'], { input: JSON.stringify(body) }) ||
			'null'
	);
}

function draftCommand(opts) {
	const tag = needTag(opts);
	const { published, drafts } = releasesForTag(tag);
	if (drafts.length > 1) {
		misuse(`${drafts.length} drafts carry ${tag}: ids ${drafts.map((d) => d.id).join(', ')}`);
	}

	if (opts.show) {
		const shown = drafts[0] ?? published[0];
		if (!shown) misuse(`No release or draft for ${tag}`);
		console.log(
			[
				`id: ${shown.id}`,
				`state: ${shown.draft ? 'draft' : 'published'}`,
				`name: ${shown.name}`,
				`url: ${shown.html_url}`,
				'',
				shown.body || '',
			].join('\n')
		);
		return;
	}
	if (published.length > 0) {
		misuse(`${tag} is already published; change it with gh release edit ${tag} if it must change`);
	}

	const patch = {};
	if (typeof opts.title === 'string') patch.name = opts.title;
	if (typeof opts.notesFile === 'string') patch.body = fs.readFileSync(opts.notesFile, 'utf-8');

	let target = drafts[0];
	if (!target) {
		if (!opts.create) misuse(`No draft for ${tag}; pass --create to make one`);
		target = ghApiWithBody('POST', `repos/${REPO}/releases`, {
			tag_name: tag,
			target_commitish: isRcTag(tag) ? 'rc' : 'main',
			name: patch.name ?? tag,
			body: patch.body ?? '',
			draft: true,
			prerelease: isRcTag(tag),
		});
		console.log(`Created draft ${target.id} for ${tag}: ${target.html_url}`);
		return;
	}
	if (Object.keys(patch).length === 0)
		misuse('Nothing to change: pass --title and/or --notes-file, or --show');
	// A draft's tag does not exist yet, and GitHub resets tag_name to an
	// `untagged-...` placeholder on any edit that leaves it out. The release run
	// then cannot find the draft, so the tag always rides along.
	patch.tag_name = tag;
	target = ghApiWithBody('PATCH', `repos/${REPO}/releases/${target.id}`, patch);
	console.log(`Updated draft ${target.id} for ${tag}: ${target.html_url}`);
}

// ---------------------------------------------------------------------------
// tag
// ---------------------------------------------------------------------------

async function tagCommand(opts) {
	const branch = needBranch(opts);
	fetchOrigin();
	const tip = git('rev-parse', `origin/${branch}`);
	const sha = typeof opts.sha === 'string' ? git('rev-parse', `${opts.sha}^{commit}`) : tip;
	try {
		git('merge-base', '--is-ancestor', sha, `origin/${branch}`);
	} catch {
		misuse(`${sha.slice(0, 9)} is not on origin/${branch}`);
	}

	const version = packageVersionAt(sha);
	const tag = `v${version}`;
	const mismatch = channelMismatch(branch, version);
	if (mismatch) misuse(`${branch} at ${sha.slice(0, 9)} carries ${version}: ${mismatch}`);

	// A draft that asks for a new line must never ship under the old version.
	const releases = listReleases();
	const mainVersion = branch === 'rc' ? mainLineVersion(releases) : null;
	const { candidates } = findLineJumps(branch, version, draftsOf(releases), mainVersion);
	if (candidates.length) {
		misuse(
			`${branch} is at ${version}, but ${candidates.map(describeJump).join('; ')}. Run jump --branch ${branch} first`
		);
	}

	const existing = remoteTagCommit(tag);
	if (existing) {
		if (existing === sha) {
			console.log(
				`${tag} already points at ${sha.slice(0, 9)}; nothing to push. Next: watch --tag ${tag}`
			);
			return;
		}
		misuse(
			`${tag} already exists on ${existing.slice(0, 9)}; bump ${branch} before releasing again`
		);
	}

	const cascadePid = runningCascadePid();
	if (cascadePid) {
		pending(
			`a cascade is running (pid ${cascadePid}) and may still move commits onto ${branch}; tag when it is done`
		);
	}

	const { published, drafts } = releasesForTag(tag, releases);
	if (published.length) misuse(`${tag} is already published`);
	if (drafts.length !== 1 || !(drafts[0].body || '').trim()) {
		misuse(
			drafts.length > 1
				? `${drafts.length} drafts carry ${tag}; keep only the curated one`
				: `The ${tag} draft needs its notes first: release.mjs draft --tag ${tag} --notes-file <file>`
		);
	}

	if (branch === 'rc') {
		const missing = mainCommitsMissingFrom(sha);
		if (missing.length)
			misuse(`${missing.length} origin/main commit(s) are not in rc yet; merge main into rc first`);
	}

	const deadline = Date.now() + Number(opts.waitMin ?? 0) * 60_000;
	for (;;) {
		const { runs, commit } = checksVouchingFor(sha);
		const { failed, running } = summarizeChecks(runs);
		if (failed.length) {
			fail(
				`Checks failed on ${commit.slice(0, 9)}:\n${failed.map((c) => `  ${c.name}: ${c.url}`).join('\n')}`
			);
		}
		if (running.length === 0) break;
		if (Date.now() >= deadline) {
			pending(
				`${running.length} check(s) still running on ${commit.slice(0, 9)}: ${running.map((c) => c.name).join(', ')}`
			);
		}
		await sleep(30_000);
	}

	// Pushing the tag starts the release workflow, which publishes. See header on --no-verify.
	git('push', '--no-verify', 'origin', `${sha}:refs/tags/${tag}`);
	console.log(`Pushed ${tag} on ${sha.slice(0, 9)}. The release workflow is starting.`);

	for (let i = 0; i < 12; i++) {
		const runs = releaseRuns(tag);
		if (runs.length) {
			console.log(`Release run: ${runs[0].url}`);
			break;
		}
		await sleep(5_000);
	}
	console.log(`Next: node scripts/release.mjs watch --tag ${tag}`);
}

// ---------------------------------------------------------------------------
// watch
// ---------------------------------------------------------------------------

async function watchCommand(opts) {
	const tag = needTag(opts);
	const deadline = Date.now() + Number(opts.maxMin ?? 20) * 60_000;
	let kept;
	for (;;) {
		const runs = releaseRuns(tag);
		if (runs.length === 0) {
			if (Date.now() >= deadline) pending(`No release run for ${tag} yet`);
			await sleep(15_000);
			continue;
		}
		// One tag push once started two identical runs, created in the same
		// second. The workflow now queues them (concurrency), but a twin would only
		// re-upload the same files. Follow the run that finished for real if there
		// is one, else the oldest live run, and cancel every other live run.
		const live = runs.filter((r) => r.status !== 'completed');
		const finished = runs.filter((r) => r.status === 'completed' && r.conclusion !== 'cancelled');
		kept = finished.at(-1) ?? live[0] ?? runs.at(-1);
		for (const twin of live) {
			if (twin === kept) continue;
			gh('run', 'cancel', String(twin.databaseId), '-R', REPO);
			console.log(`Cancelled duplicate release run ${twin.url}`);
		}
		if (kept.status === 'completed' || Date.now() >= deadline) break;
		await sleep(30_000);
	}

	const jobs = ghJson('run', 'view', String(kept.databaseId), '-R', REPO, '--json', 'jobs').jobs;
	const jobLines = jobs.map((j) => `  ${j.conclusion || j.status}: ${j.name}`).join('\n');
	if (kept.status !== 'completed') pending(`Release run still going: ${kept.url}\n${jobLines}`);
	console.log(`Release run ${kept.conclusion}: ${kept.url}\n${jobLines}`);
	if (kept.conclusion !== 'success') {
		verifyCommand({ tag, notesFile: opts.notesFile, quietFailure: true });
		fail(`Release run for ${tag} concluded ${kept.conclusion}`);
	}
	verifyCommand({ tag, notesFile: opts.notesFile });
}

// ---------------------------------------------------------------------------
// verify
// ---------------------------------------------------------------------------

function verifyCommand(opts) {
	const tag = needTag(opts);
	const version = versionOf(tag);
	const rc = isRcTag(tag);
	let { published, drafts } = releasesForTag(tag);
	const results = [];
	const check = (ok, label) => results.push(`${ok ? '✅' : '❌'} ${label}`);

	// The pre-fix workflow could publish an empty bot release and strand the
	// curated draft (with every file) behind it. Repair in the safe order:
	// unpublish the empty one, publish the real one, verify, and only then delete.
	const emptyPublished = published.filter((r) => r.assets.length === 0);
	const loadedDraft = drafts.find((d) => d.assets.length > 0);
	if (emptyPublished.length === 1 && published.length === 1 && loadedDraft) {
		if (!opts.repair) {
			fail(
				`${tag}: the public release ${emptyPublished[0].id} is empty and draft ${loadedDraft.id} holds the files. ` +
					`Re-run with --repair to swap them.`
			);
		}
		const empty = emptyPublished[0];
		ghApiWithBody('PATCH', `repos/${REPO}/releases/${empty.id}`, { draft: true });
		ghApiWithBody('PATCH', `repos/${REPO}/releases/${loadedDraft.id}`, {
			draft: false,
			prerelease: rc,
			make_latest: rc ? 'false' : 'true',
		});
		console.log(`Repaired: unpublished empty ${empty.id}, published ${loadedDraft.id}`);
		({ published, drafts } = releasesForTag(tag));
	}

	check(
		published.length === 1,
		`exactly one published release for ${tag} (found ${published.length})`
	);
	const release = published[0];
	if (release) {
		check(release.prerelease === rc, `marked ${rc ? 'prerelease' : 'full release'}`);
		const latest = ghJson('api', `repos/${REPO}/releases/latest`).tag_name;
		check(rc ? latest !== tag : latest === tag, `"latest" is ${latest}`);

		const expected = expectedAssets(version);
		const names = new Set(release.assets.map((a) => a.name));
		const missing = expected.filter((n) => !names.has(n));
		const extra = [...names].filter((n) => !expected.includes(n) && n !== WINDOWS_SIGNATURE_ASSET);
		check(
			missing.length === 0,
			`all ${expected.length} files attached${missing.length ? `; missing ${missing.join(', ')}` : ''}`
		);
		if (extra.length) results.push(`ℹ️ extra files: ${extra.join(', ')}`);
		const tiny = truncatedAssetNames(release.assets);
		check(
			tiny.length === 0,
			`no empty or truncated files${tiny.length ? `: ${tiny.join(', ')}` : ''}`
		);

		// Only signed builds carry the report, so its absence is not a failure.
		if (names.has(WINDOWS_SIGNATURE_ASSET)) {
			const report = gh(
				'release',
				'download',
				tag,
				'-R',
				REPO,
				'-p',
				WINDOWS_SIGNATURE_ASSET,
				'-O',
				'-'
			);
			const problem = windowsSignatureProblem(report, version);
			check(
				problem === null,
				`${WINDOWS_SIGNATURE_ASSET} ${problem ?? 'shows every Windows executable signed (Valid)'}`
			);
		}

		if (names.has('latest-mac.yml')) {
			const manifest = gh(
				'release',
				'download',
				tag,
				'-R',
				REPO,
				'-p',
				'latest-mac.yml',
				'-O',
				'-'
			);
			const macProblem = macUpdaterManifestProblem(manifest, version);
			check(
				macProblem === null,
				`latest-mac.yml ${macProblem ?? `reads ${version} and lists x64 and arm64 builds`}`
			);
		}

		const body = release.body || '';
		const changelogLines = body.split('\n').filter((l) => l.includes('Full Changelog'));
		if (changelogLines.length > 1 && opts.repair) {
			let kept = false;
			const deduped = body
				.split('\n')
				.filter((l) => {
					if (!l.includes('Full Changelog')) return true;
					if (kept) return false;
					kept = true;
					return true;
				})
				.join('\n');
			ghApiWithBody('PATCH', `repos/${REPO}/releases/${release.id}`, { body: deduped });
			results.push('🔧 removed a duplicate Full Changelog line');
		} else {
			check(
				changelogLines.length === 1,
				`one Full Changelog line (found ${changelogLines.length})`
			);
		}
		check(body.trim().length > 200, 'curated notes present');
		if (typeof opts.notesFile === 'string') {
			// The approved notes, compared exactly. Anything that edits a tagged draft
			// (a scheduled digest job did, for v0.17.6) would otherwise ship bullets
			// for code the build does not contain.
			const normalize = (text) => text.replace(/\r\n/g, '\n').trim();
			check(
				normalize(body) === normalize(fs.readFileSync(opts.notesFile, 'utf-8')),
				`notes match ${path.basename(opts.notesFile)}`
			);
		}
	}

	const tagCommit = remoteTagCommit(tag);
	check(!!tagCommit, `tag ${tag} on ${tagCommit ? tagCommit.slice(0, 9) : '(missing)'}`);

	const strays = drafts.filter((d) => d.assets.length === 0 && d.author?.type === 'Bot');
	if (strays.length && results.every((r) => !r.startsWith('❌')) && opts.repair) {
		for (const stray of strays) gh('api', '-X', 'DELETE', `repos/${REPO}/releases/${stray.id}`);
		results.push(`🧹 deleted ${strays.length} empty bot draft(s) for ${tag}`);
	} else if (strays.length) {
		results.push(
			`ℹ️ ${strays.length} empty bot draft(s) still carry ${tag}; --repair removes them once all checks pass`
		);
	}

	console.log(`${releaseUrl(tag)}\n${results.join('\n')}`);
	if (results.some((r) => r.startsWith('❌')) && !opts.quietFailure) fail(`${tag} did not verify`);
	return results;
}

// ---------------------------------------------------------------------------
// bump
// ---------------------------------------------------------------------------

/** Replace the first `"version": "<old>"` occurrences, touching nothing else. */
function replaceVersion(text, oldVersion, newVersion, count) {
	let replaced = 0;
	const out = text.replace(
		new RegExp(`"version":(\\s*)"${oldVersion.replace(/\./g, '\\.')}"`, 'g'),
		(match, space) => {
			if (replaced >= count) return match;
			replaced++;
			return `"version":${space}"${newVersion}"`;
		}
	);
	if (replaced !== count)
		fail(`Expected ${count} version field(s) reading ${oldVersion}, found ${replaced}`);
	return out;
}

/**
 * Commit `next` as the version on top of `base` and push it to `branch`. Both
 * `bump` and `jump` change the version this way: package.json, plus the
 * lockfile's two root fields when they agree with it (main bumps have moved
 * them; rc bumps have left them alone, so they only follow when they match).
 *
 * On main the commit also brings the docs page of release notes up to date. The
 * operator can push past main's merge queue and a workflow cannot, so the
 * release workflow must not do this.
 */
function pushVersionCommit({ branch, base, current, next, message, releases, dryRun }) {
	const files = {
		'package.json': replaceVersion(gitFileAt(base, 'package.json'), current, next, 1),
	};
	const lockText = gitFileAt(base, 'package-lock.json');
	const lock = JSON.parse(lockText);
	if (lock.version === current && lock.packages?.['']?.version === current) {
		const bumped = replaceVersion(lockText, current, next, 2);
		const check = JSON.parse(bumped);
		if (check.version !== next || check.packages[''].version !== next)
			fail('Lockfile bump touched the wrong fields');
		files['package-lock.json'] = bumped;
	}
	if (branch === 'main') {
		const page = releaseNotesPage(releases);
		if (page !== gitFileAt(base, RELEASE_NOTES_PAGE)) files[RELEASE_NOTES_PAGE] = page;
	}

	if (dryRun) {
		console.log(
			`Would move ${branch} ${current} -> ${next} on ${base.slice(0, 9)} (${Object.keys(files).join(', ')})`
		);
		return;
	}

	// Build the commit without a working tree: temp index -> tree -> commit.
	const indexFile = path.join(os.tmpdir(), `maestro-bump-${process.pid}.index`);
	const env = { GIT_INDEX_FILE: indexFile };
	try {
		run('git', ['read-tree', base], { env });
		for (const [file, content] of Object.entries(files)) {
			const blob = run('git', ['hash-object', '-w', '--stdin'], { input: content });
			run('git', ['update-index', '--cacheinfo', `100644,${blob},${file}`], { env });
		}
		const tree = run('git', ['write-tree'], { env });
		const commit = run('git', ['commit-tree', tree, '-p', base, '-m', message]);
		git('push', '--no-verify', 'origin', `${commit}:refs/heads/${branch}`);
		console.log(
			`Pushed ${commit.slice(0, 9)} "${message}" to ${branch} (was ${base.slice(0, 9)}).`
		);
		console.log('CI runs on it now; the local checkout is untouched (pull when convenient).');
	} finally {
		fs.rmSync(indexFile, { force: true });
	}
}

function bumpCommand(opts) {
	const branch = needBranch(opts);
	fetchOrigin();
	const releases = listReleases();
	const base = git('rev-parse', `origin/${branch}`);
	const current = packageVersionAt(base);
	const tag = `v${current}`;
	const { published } = releasesForTag(tag, releases);
	if (!published.length) misuse(`${tag} is not published yet; bump only after it ships`);
	if (!parseVersion(current)) misuse(`Cannot bump unrecognized version ${current}`);
	// rc's next version starts the line above main when main has caught up with it.
	const next = nextVersion(branch, current, branch === 'rc' ? mainLineVersion(releases) : null);
	const mismatch = channelMismatch(branch, next);
	if (mismatch) misuse(`Refusing to bump ${branch} to ${next}: ${mismatch}`);
	pushVersionCommit({
		branch,
		base,
		current,
		next,
		message: `chore(version): set version to ${next}`,
		releases,
		dryRun: opts.dryRun,
	});
}

// ---------------------------------------------------------------------------
// jump
// ---------------------------------------------------------------------------

/**
 * Start a new A.B line. The conductor asks for it by putting the new version in
 * a draft (its tag or its title); this moves the branch's package.json to it
 * and puts that draft on the new tag, so the release that follows ships it.
 */
function jumpCommand(opts) {
	const branch = needBranch(opts);
	fetchOrigin();
	const releases = listReleases();
	const drafts = draftsOf(releases);
	const base = git('rev-parse', `origin/${branch}`);
	const current = packageVersionAt(base);
	const mainVersion = branch === 'rc' ? mainLineVersion(releases) : null;
	const { candidates, rejected } = findLineJumps(branch, current, drafts, mainVersion);

	if (candidates.length > 1) {
		misuse(
			`${candidates.length} drafts ask for a new line: ${candidates.map(describeJump).join('; ')}. Keep one`
		);
	}
	if (!candidates.length) {
		const why = rejected.map((r) => `draft ${draftLabel(r.draft)} asks for ${r.to}: ${r.problem}`);
		const { major, minor } = parseVersion(current);
		const example = `${major}.${minor + 2}.0${branch === 'rc' ? '-RC' : ''}`;
		misuse(
			why.length
				? `No usable line jump for ${branch} (${current}):\n  ${why.join('\n  ')}`
				: `No draft asks ${branch} (${current}) for a new line. Put the first version of the line in a draft's tag or title (for example v${example})`
		);
	}

	const { to, via, draft } = candidates[0];
	const newTag = `v${to}`;
	if (remoteTagCommit(newTag) || releasesForTag(newTag, releases).published.length) {
		misuse(`${newTag} already exists`);
	}
	// The old version's notes must not be stranded in a second draft.
	const leftovers = drafts.filter((d) => d.tag_name === `v${current}` && d.id !== draft?.id);
	const withNotes = leftovers.filter((d) => (d.body || '').trim());
	if (withNotes.length) {
		misuse(
			`${withNotes.map(draftLabel).join(', ')} still holds v${current} notes; move them into the ${newTag} draft or delete it, then run jump again`
		);
	}

	const message = `chore(version): start the ${to.replace(/\.\d+(-RC)?$/i, '')} line at ${to}`;
	if (opts.dryRun) {
		console.log(`Would jump ${branch}: ${describeJump(candidates[0])}.`);
		if (draft && draft.tag_name !== newTag)
			console.log(`Would move draft ${draft.id} to ${newTag}.`);
		for (const d of leftovers) console.log(`Would delete empty draft ${draftLabel(d)}.`);
		pushVersionCommit({ branch, base, current, next: to, message, releases, dryRun: true });
		return;
	}

	// Draft first: if the version push then fails, the draft still asks for the
	// jump and a rerun picks it up. Pushed first, a failed retag would leave the
	// branch on the new version with no draft naming it.
	if (draft && draft.tag_name !== newTag) {
		const patch = { tag_name: newTag, target_commitish: branch };
		if (via !== 'title' && draft.name?.includes(`v${current}`)) {
			patch.name = draft.name.replace(`v${current}`, newTag);
		}
		ghApiWithBody('PATCH', `repos/${REPO}/releases/${draft.id}`, patch);
		console.log(`Moved draft ${draft.id} to ${newTag}: ${draft.html_url}`);
	}
	for (const d of leftovers) {
		gh('api', '-X', 'DELETE', `repos/${REPO}/releases/${d.id}`);
		console.log(`Deleted empty draft ${draftLabel(d)}.`);
	}
	pushVersionCommit({ branch, base, current, next: to, message, releases });

	if (branch === 'main') {
		const rc = packageVersionAt('origin/rc');
		const behind = rcBehindMainProblem(rc, to);
		if (behind) console.log(`Heads-up: ${behind}. Its next release runs jump --branch rc.`);
	}
	console.log(`Next: tag --branch ${branch} --wait-min 15 once CI passes on the version commit.`);
}

// ---------------------------------------------------------------------------

const COMMANDS = {
	preflight: (opts) => preflight(opts),
	kickoff,
	queued: queuedCommand,
	draft: draftCommand,
	tag: tagCommand,
	watch: watchCommand,
	verify: verifyCommand,
	bump: bumpCommand,
	jump: jumpCommand,
	finish: finishCommand,
};

async function main() {
	const [command, ...rest] = process.argv.slice(2);
	const handler = COMMANDS[command];
	if (!handler) {
		console.error(
			`Usage: release.mjs <${Object.keys(COMMANDS).join('|')}> [options]  (see header)`
		);
		process.exit(2);
	}
	try {
		await handler(parseArgs(rest));
	} catch (error) {
		if (error instanceof Exit) {
			console.error(`${error.code === 3 ? 'PENDING' : 'FAILED'}: ${error.message}`);
			process.exit(error.code);
		}
		console.error(`FAILED: ${error.message}`);
		process.exit(1);
	}
}

main();
