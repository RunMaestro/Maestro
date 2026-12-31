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
import { pathToFileURL } from 'node:url';

export const ALLOWED_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // GitHub Camo proxy limit (10 MiB)
export const DEFAULT_WIDTH = 900;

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
		'  --repo <o/r>     Optional GitHub repo passed to gh pr comment (default: current repo)',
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
		return (
			buffer[0] === 0x89 &&
			buffer[1] === 0x50 &&
			buffer[2] === 0x4e &&
			buffer[3] === 0x47 &&
			buffer[4] === 0x0d &&
			buffer[5] === 0x0a &&
			buffer[6] === 0x1a &&
			buffer[7] === 0x0a
		);
	}
	if (ext === '.jpg' || ext === '.jpeg') {
		return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
	}
	if (ext === '.gif') {
		const header = buffer.subarray(0, 6).toString('ascii');
		return header === 'GIF87a' || header === 'GIF89a';
	}
	if (ext === '.webp') {
		return (
			buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
			buffer.subarray(8, 12).toString('ascii') === 'WEBP'
		);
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

export function buildGistDescription(prNumber) {
	return prNumber !== null ? `Maestro PR #${prNumber} screenshots` : 'Maestro PR screenshots';
}

export function findMatchingPrGist(gists, prNumber) {
	if (prNumber === null || !Array.isArray(gists)) return null;
	const expected = buildGistDescription(prNumber);
	const match = gists.find(
		(gist) =>
			gist && gist.public === false && gist.description === expected && typeof gist.id === 'string'
	);
	return match ? match.id : null;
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

function resolveGistId({ pr, gist, tempDir }) {
	if (gist) return gist;
	if (pr !== null) {
		try {
			const raw = runCmd('gh', ['api', 'gists?per_page=100']);
			const existing = findMatchingPrGist(JSON.parse(raw), pr);
			if (existing) return existing;
		} catch {
			// Fall through to creating a fresh secret gist.
		}
	}
	const seedPath = path.join(tempDir, 'README.md');
	const desc = buildGistDescription(pr);
	fs.writeFileSync(seedPath, `# ${desc}\n`, 'utf8');
	try {
		const gistUrl = runCmd('gh', ['gist', 'create', '--desc', desc, seedPath]);
		const id = gistUrl.split('/').filter(Boolean).pop();
		if (!id || !/^[a-f0-9]+$/i.test(id)) {
			throw new Error(`Unexpected gh gist create output: ${gistUrl}`);
		}
		return id;
	} catch (err) {
		if (/scope|403|404|gist/i.test(err.message)) {
			throw new Error(
				`${err.message}\nYour gh token may be missing the "gist" scope. Run: gh auth refresh -s gist (or paste images directly into a GitHub PR comment box in a signed-in browser).`
			);
		}
		throw err;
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

	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-pr-shots-'));
	try {
		const gistId = resolveGistId({ pr: opts.pr, gist: opts.gist, tempDir });
		const gitEnv = buildGitAuthEnv(token);
		const cloneDir = path.join(tempDir, 'gist');
		runCmd('git', ['clone', '--quiet', `https://gist.github.com/${gistId}.git`, cloneDir], {
			env: gitEnv,
		});

		const existingFiles = new Set(fs.readdirSync(cloneDir).filter((name) => name !== '.git'));
		const targetNames = dedupeFilenames(
			validated.map((item) => item.resolved),
			existingFiles
		);

		for (let i = 0; i < validated.length; i += 1) {
			fs.copyFileSync(validated[i].resolved, path.join(cloneDir, targetNames[i]));
		}

		runCmd('git', ['-C', cloneDir, 'add', '--', ...targetNames], { env: gitEnv });
		const pending = runCmd('git', ['-C', cloneDir, 'status', '--porcelain'], { env: gitEnv });
		if (pending.length > 0) {
			runCmd(
				'git',
				[
					'-C',
					cloneDir,
					'-c',
					`user.name=${login}`,
					'-c',
					`user.email=${login}@users.noreply.github.com`,
					'commit',
					'-q',
					'-m',
					`Add ${targetNames.length} screenshot${targetNames.length === 1 ? '' : 's'}`,
				],
				{ env: gitEnv }
			);
			runCmd('git', ['-C', cloneDir, 'push', '-q', 'origin', 'HEAD'], { env: gitEnv });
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
			result.commentUrl = runCmd('gh', commentArgs);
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
	} catch (err) {
		console.error(`Error: ${err.message}`);
		process.exit(1);
	}
}

const isEntrypoint =
	process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
	main();
}
