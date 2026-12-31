#!/usr/bin/env node
/**
 * Upload local UI screenshots for a GitHub PR without a browser or repo bloat.
 *
 * GitHub has no public REST API for `user-attachments` uploads using `gh` tokens,
 * so headless agents often give up on PR screenshots. This script uploads binary
 * images to a secret GitHub Gist under the contributor's own `gh` account (works
 * headless, over SSH, and from external forks with zero bytes added to Maestro's
 * git history) and prints immutable commit-pinned `<img>` tags ready for a PR body
 * or comment.
 *
 * Usage:
 *   node scripts/upload-pr-screenshot.mjs [--pr <num>] [--gist <id>] [--width <px>] [--json] [--comment] <image...>
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ALLOWED_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // GitHub Camo proxy limit (10 MiB)
export const DEFAULT_WIDTH = 900;
const MAX_PUSH_ATTEMPTS = 3;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const GIF87A_MAGIC = Buffer.from('GIF87a', 'latin1');
const GIF89A_MAGIC = Buffer.from('GIF89a', 'latin1');
const RIFF_MAGIC = Buffer.from('RIFF', 'latin1');
const WEBP_MAGIC = Buffer.from('WEBP', 'latin1');

export function usageText() {
	return [
		'Usage: node scripts/upload-pr-screenshot.mjs [options] <image1> [image2 ...]',
		'',
		'Options:',
		'  --pr <number>    Reuse or create a secret gist for PR #<number>',
		'  --gist <id>      Append images to an existing gist id',
		'  --width <px>     Rendered <img> width attribute (default: 900)',
		'  --alt <text>     Custom alt text (repeatable, matched by position)',
		'  --comment        Post the rendered <img> tags as a comment on --pr <number>',
		'  --repo <o/r>     Optional GitHub repo for gist scoping and gh pr comment',
		'  --json           Print structured JSON output instead of Markdown/HTML',
		'  -h, --help       Show this help text',
	].join('\n');
}

export function parseArgs(argv) {
	const opts = {
		pr: null,
		gist: null,
		width: DEFAULT_WIDTH,
		alts: [],
		comment: false,
		repo: null,
		json: false,
		help: false,
		files: [],
	};

	const takeValue = (flag, index) => {
		if (index + 1 >= argv.length) {
			throw new Error(`Missing value for ${flag}`);
		}
		return argv[index + 1];
	};

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '-h' || arg === '--help') {
			opts.help = true;
		} else if (arg === '--json') {
			opts.json = true;
		} else if (arg === '--comment') {
			opts.comment = true;
		} else if (arg === '--pr') {
			const val = takeValue(arg, i);
			i += 1;
			if (!/^[1-9]\d*$/.test(val)) {
				throw new Error(`Invalid --pr number: ${val}`);
			}
			opts.pr = Number(val);
		} else if (arg === '--gist') {
			const val = takeValue(arg, i);
			i += 1;
			if (!/^[a-f0-9]+$/i.test(val)) {
				throw new Error(`Invalid --gist id: ${val}`);
			}
			opts.gist = val;
		} else if (arg === '--width') {
			const val = takeValue(arg, i);
			i += 1;
			if (!/^[1-9]\d*$/.test(val)) {
				throw new Error(`Invalid --width value: ${val}`);
			}
			const width = Number(val);
			if (width < 50 || width > 4000) {
				throw new Error(`--width must be between 50 and 4000 (got ${val})`);
			}
			opts.width = width;
		} else if (arg === '--alt') {
			opts.alts.push(takeValue(arg, i));
			i += 1;
		} else if (arg === '--repo') {
			opts.repo = takeValue(arg, i);
			i += 1;
		} else if (arg === '--') {
			opts.files.push(...argv.slice(i + 1));
			break;
		} else if (arg.startsWith('-')) {
			throw new Error(`Unknown option: ${arg}`);
		} else {
			opts.files.push(arg);
		}
	}

	if (!opts.help) {
		if (opts.files.length === 0) {
			throw new Error('Provide at least one image path to upload.');
		}
		if (opts.comment && opts.pr === null) {
			throw new Error('--comment requires --pr <number>.');
		}
	}

	return opts;
}

export function hasValidImageMagic(buffer, ext) {
	if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
	if (ext === '.png') {
		return buffer.subarray(0, 8).equals(PNG_MAGIC);
	}
	if (ext === '.jpg' || ext === '.jpeg') {
		return buffer.subarray(0, 3).equals(JPEG_MAGIC);
	}
	if (ext === '.gif') {
		const header = buffer.subarray(0, 6);
		return header.equals(GIF87A_MAGIC) || header.equals(GIF89A_MAGIC);
	}
	if (ext === '.webp') {
		return buffer.subarray(0, 4).equals(RIFF_MAGIC) && buffer.subarray(8, 12).equals(WEBP_MAGIC);
	}
	return false;
}

export function validateImageFile(filePath) {
	const resolved = path.resolve(filePath);
	let stat;
	try {
		stat = fs.statSync(resolved);
	} catch {
		throw new Error(`Image not found: ${filePath}`);
	}
	if (!stat.isFile()) {
		throw new Error(`Not a regular file: ${filePath}`);
	}
	const ext = path.extname(resolved).toLowerCase();
	if (!ALLOWED_EXTENSIONS.has(ext)) {
		throw new Error(
			`Unsupported image type "${ext || '(none)'}" for ${filePath}. Allowed: ${[...ALLOWED_EXTENSIONS].join(', ')}`
		);
	}
	if (stat.size === 0) {
		throw new Error(`Image file is empty: ${filePath}`);
	}
	if (stat.size > MAX_IMAGE_BYTES) {
		throw new Error(
			`Image exceeds GitHub's 10 MiB limit (${(stat.size / (1024 * 1024)).toFixed(1)} MiB): ${filePath}`
		);
	}
	const fd = fs.openSync(resolved, 'r');
	const header = Buffer.alloc(12);
	try {
		fs.readSync(fd, header, 0, 12, 0);
	} finally {
		fs.closeSync(fd);
	}
	if (!hasValidImageMagic(header, ext)) {
		throw new Error(`File header does not match ${ext} image format: ${filePath}`);
	}
	return { resolved, ext, size: stat.size };
}

export function sanitizeFilename(filePath) {
	const ext = path.extname(filePath).toLowerCase();
	const stem = path
		.basename(filePath, path.extname(filePath))
		.replace(/[^a-zA-Z0-9._-]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 80);
	return `${stem || 'screenshot'}${ext}`;
}

export function dedupeFilenames(filePaths, existingNames = new Set()) {
	const used = new Set([...existingNames].map((n) => n.toLowerCase()));
	return filePaths.map((filePath) => {
		const base = sanitizeFilename(filePath);
		const ext = path.extname(base);
		const stem = path.basename(base, ext);
		let candidate = base;
		let counter = 2;
		while (used.has(candidate.toLowerCase())) {
			candidate = `${stem}-${counter}${ext}`;
			counter += 1;
		}
		used.add(candidate.toLowerCase());
		return candidate;
	});
}

export function humanizeAlt(filePath) {
	const stem = path
		.basename(filePath, path.extname(filePath))
		.replace(/[-_]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	if (!stem) return 'PR screenshot';
	return stem.charAt(0).toUpperCase() + stem.slice(1);
}

export function escapeHtmlAttr(value) {
	return String(value)
		.replace(/&/g, '&amp;')
		.replace(/"/g, '&quot;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}

export function buildRawUrl(login, gistId, commitSha, filename) {
	return `https://gist.githubusercontent.com/${encodeURIComponent(login)}/${encodeURIComponent(gistId)}/raw/${encodeURIComponent(commitSha)}/${encodeURIComponent(filename)}`;
}

export function formatImgTag({ url, alt, width = DEFAULT_WIDTH }) {
	return `<img width="${width}" alt="${escapeHtmlAttr(alt)}" src="${escapeHtmlAttr(url)}" />`;
}

export function buildGistDescription(prNumber, repo = null) {
	const prefix = repo ? `${repo} ` : 'Maestro ';
	return prNumber !== null ? `${prefix}PR #${prNumber} screenshots` : `${prefix}PR screenshots`;
}

export function flattenSlurpedGists(parsed) {
	if (!Array.isArray(parsed)) return [];
	return parsed.flatMap((item) => (Array.isArray(item) ? item : [item]));
}

export function parseGistListing(raw) {
	const trimmed = String(raw ?? '').trim();
	if (!trimmed) return [];
	if (trimmed.startsWith('[')) {
		return flattenSlurpedGists(JSON.parse(trimmed));
	}
	return trimmed
		.split(/\r?\n/)
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line));
}

export function findMatchingPrGist(gists, prNumber, repo = null) {
	if (prNumber === null) return null;
	const list = typeof gists === 'string' ? parseGistListing(gists) : flattenSlurpedGists(gists);
	const expected = buildGistDescription(prNumber, repo);
	const match = list.find(
		(gist) =>
			gist && gist.public === false && gist.description === expected && typeof gist.id === 'string'
	);
	return match ? match.id : null;
}

export function withGistScopeHint(err) {
	const msg = err?.message || String(err);
	if (/scope|403|401|404|authentication|permission|denied|not found|gist/i.test(msg)) {
		return new Error(
			`${msg}\nYour gh token may be missing the "gist" scope (or lack access to the gist). Run: gh auth refresh -s gist (or paste images directly into a GitHub PR comment box in a signed-in browser).`
		);
	}
	return err instanceof Error ? err : new Error(msg);
}

export function isNonFastForwardError(message) {
	return /non-fast-forward|fetch first|rejected|failed to push some refs/i.test(String(message));
}

export function buildGitAuthEnv(token, baseEnv = process.env) {
	const existing = Number.parseInt(baseEnv.GIT_CONFIG_COUNT ?? '0', 10);
	const count = Number.isFinite(existing) && existing > 0 ? existing : 0;
	const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
	return {
		...baseEnv,
		GIT_TERMINAL_PROMPT: '0',
		GIT_CONFIG_COUNT: String(count + 1),
		[`GIT_CONFIG_KEY_${count}`]: 'http.https://gist.github.com/.extraheader',
		[`GIT_CONFIG_VALUE_${count}`]: `AUTHORIZATION: basic ${basic}`,
	};
}

function runCmd(cmd, args, options = {}) {
	try {
		return execFileSync(cmd, args, {
			encoding: 'utf8',
			maxBuffer: 50 * 1024 * 1024,
			stdio: ['ignore', 'pipe', 'pipe'],
			...options,
		}).trim();
	} catch (err) {
		const stderr = err?.stderr ? String(err.stderr).trim() : '';
		const msg = stderr || err?.message || `Failed to run ${cmd}`;
		const wrapped = new Error(msg);
		wrapped.stderr = stderr;
		throw wrapped;
	}
}

function resolveTargetRepo(explicitRepo) {
	if (explicitRepo) return explicitRepo;
	try {
		const detected = runCmd('gh', [
			'repo',
			'view',
			'--json',
			'nameWithOwner',
			'--jq',
			'.nameWithOwner',
		]);
		return detected || null;
	} catch {
		return null;
	}
}

function resolveGistId({ pr, repo, gist, tempDir }) {
	if (gist) return gist;
	if (pr !== null) {
		let raw;
		try {
			raw = runCmd('gh', [
				'api',
				'--paginate',
				'gists?per_page=100',
				'--jq',
				'.[] | {id, public, description}',
			]);
		} catch (err) {
			throw withGistScopeHint(err);
		}
		const existing = findMatchingPrGist(raw, pr, repo);
		if (existing) return existing;
	}
	const seedPath = path.join(tempDir, 'README.md');
	const desc = buildGistDescription(pr, repo);
	fs.writeFileSync(seedPath, `# ${desc}\n`, 'utf8');
	try {
		const gistUrl = runCmd('gh', ['gist', 'create', '--desc', desc, seedPath]);
		const id = gistUrl.split('/').filter(Boolean).pop();
		if (!id || !/^[a-f0-9]+$/i.test(id)) {
			throw new Error(`Unexpected gh gist create output: ${gistUrl}`);
		}
		return id;
	} catch (err) {
		throw withGistScopeHint(err);
	}
}

export function uploadScreenshots(opts) {
	const validated = opts.files.map((filePath) => validateImageFile(filePath));
	let login;
	let token;
	try {
		login = runCmd('gh', ['api', 'user', '--jq', '.login']);
		token = runCmd('gh', ['auth', 'token']);
	} catch (err) {
		throw new Error(
			`GitHub CLI (gh) must be installed and authenticated. Run "gh auth login" first.\n${err.message}`
		);
	}
	if (!login || !token) {
		throw new Error('Could not read GitHub user or token from gh. Run "gh auth login".');
	}

	const targetRepo = resolveTargetRepo(opts.repo);
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-pr-shots-'));
	try {
		const gistId = resolveGistId({ pr: opts.pr, repo: targetRepo, gist: opts.gist, tempDir });
		const gitEnv = buildGitAuthEnv(token);
		const cloneDir = path.join(tempDir, 'gist');
		try {
			runCmd('git', ['clone', '--quiet', `https://gist.github.com/${gistId}.git`, cloneDir], {
				env: gitEnv,
			});
		} catch (err) {
			throw withGistScopeHint(err);
		}

		let targetNames = [];
		for (let attempt = 1; attempt <= MAX_PUSH_ATTEMPTS; attempt += 1) {
			const existingFiles = new Set(fs.readdirSync(cloneDir).filter((name) => name !== '.git'));
			targetNames = dedupeFilenames(
				validated.map((item) => item.resolved),
				existingFiles
			);

			for (let i = 0; i < validated.length; i += 1) {
				fs.copyFileSync(validated[i].resolved, path.join(cloneDir, targetNames[i]));
			}

			runCmd('git', ['-C', cloneDir, 'add', '-f', '--', ...targetNames], { env: gitEnv });
			const pending = runCmd('git', ['-C', cloneDir, 'status', '--porcelain'], { env: gitEnv });
			if (pending.length === 0) break;

			runCmd(
				'git',
				[
					'-C',
					cloneDir,
					'-c',
					`user.name=${login}`,
					'-c',
					`user.email=${login}@users.noreply.github.com`,
					'-c',
					'commit.gpgsign=false',
					'-c',
					'tag.gpgsign=false',
					'commit',
					'-q',
					'-m',
					`Add ${targetNames.length} screenshot${targetNames.length === 1 ? '' : 's'}`,
				],
				{ env: gitEnv }
			);

			try {
				runCmd('git', ['-C', cloneDir, 'push', '-q', 'origin', 'HEAD'], { env: gitEnv });
				break;
			} catch (err) {
				if (attempt < MAX_PUSH_ATTEMPTS && isNonFastForwardError(err.message)) {
					runCmd('git', ['-C', cloneDir, 'fetch', '--quiet', 'origin'], { env: gitEnv });
					runCmd('git', ['-C', cloneDir, 'reset', '--hard', '--quiet', 'FETCH_HEAD'], {
						env: gitEnv,
					});
					runCmd('git', ['-C', cloneDir, 'clean', '-fd', '--quiet'], { env: gitEnv });
					continue;
				}
				throw withGistScopeHint(err);
			}
		}

		const commitSha = runCmd('git', ['-C', cloneDir, 'rev-parse', 'HEAD'], { env: gitEnv });
		const uploads = validated.map((item, idx) => {
			const filename = targetNames[idx];
			const url = buildRawUrl(login, gistId, commitSha, filename);
			const alt = opts.alts[idx] || humanizeAlt(item.resolved);
			const markdown = formatImgTag({ url, alt, width: opts.width });
			return { file: item.resolved, filename, alt, url, markdown };
		});

		const result = {
			gistId,
			gistUrl: `https://gist.github.com/${login}/${gistId}`,
			commitSha,
			uploads,
		};

		if (opts.comment && opts.pr !== null) {
			const body = ['## Screenshots', '', ...uploads.map((u) => u.markdown)].join('\n');
			const commentArgs = ['pr', 'comment', String(opts.pr), '--body', body];
			if (opts.repo) commentArgs.push('--repo', opts.repo);
			try {
				result.commentUrl = runCmd('gh', commentArgs);
			} catch (err) {
				result.commentError = err.message;
			}
		}

		return result;
	} finally {
		fs.rmSync(tempDir, { recursive: true, force: true });
	}
}

function main() {
	let opts;
	try {
		opts = parseArgs(process.argv.slice(2));
	} catch (err) {
		console.error(`Error: ${err.message}\n\n${usageText()}`);
		process.exit(1);
	}
	if (opts.help) {
		console.log(usageText());
		return;
	}
	try {
		const result = uploadScreenshots(opts);
		if (opts.json) {
			console.log(JSON.stringify(result, null, 2));
		} else {
			console.log(result.uploads.map((u) => u.markdown).join('\n\n'));
		}
		if (result.commentError) {
			console.error(
				`Warning: screenshots uploaded to ${result.gistUrl}, but posting the PR comment failed: ${result.commentError}`
			);
			process.exit(1);
		}
	} catch (err) {
		console.error(`Error: ${err.message}`);
		process.exit(1);
	}
}

function invokedDirectly() {
	if (!process.argv[1]) return false;
	try {
		return (
			fs.realpathSync(fileURLToPath(import.meta.url)) ===
			fs.realpathSync(path.resolve(process.argv[1]))
		);
	} catch {
		return false;
	}
}

if (invokedDirectly()) {
	main();
}
