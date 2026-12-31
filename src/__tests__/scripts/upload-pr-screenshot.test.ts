import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	buildGistDescription,
	buildGitAuthEnv,
	buildRawUrl,
	dedupeFilenames,
	escapeHtmlAttr,
	findMatchingPrGist,
	flattenSlurpedGists,
	formatImgTag,
	hasValidImageMagic,
	humanizeAlt,
	isNonFastForwardError,
	parseArgs,
	parseGistListing,
	sanitizeFilename,
	validateImageFile,
	withGistScopeHint,
} from '../../../scripts/upload-pr-screenshot.mjs';

const VALID_PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
	'base64'
);

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-pr-screenshot-test-'));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe('upload-pr-screenshot helpers', () => {
	it('parses CLI flags and positional image paths', () => {
		const opts = parseArgs([
			'--pr',
			'2532',
			'--repo',
			'RunMaestro/Maestro',
			'--width',
			'720',
			'--alt',
			'Wide ask card',
			'--alt',
			'Narrow ask card',
			'--json',
			'--comment',
			'wide.png',
			'narrow.png',
		]);
		expect(opts).toMatchObject({
			pr: 2532,
			repo: 'RunMaestro/Maestro',
			width: 720,
			alts: ['Wide ask card', 'Narrow ask card'],
			json: true,
			comment: true,
			files: ['wide.png', 'narrow.png'],
		});
	});

	it('rejects invalid PR numbers, missing files, and --comment without --pr', () => {
		expect(() => parseArgs([])).toThrow(/at least one image/i);
		expect(() => parseArgs(['--pr', 'abc', 'a.png'])).toThrow(/Invalid --pr/i);
		expect(() => parseArgs(['--comment', 'a.png'])).toThrow(/--comment requires --pr/i);
		expect(() => parseArgs(['--gist', '../bad', 'a.png'])).toThrow(/Invalid --gist/i);
		expect(() => parseArgs(['--width', '20', 'a.png'])).toThrow(/--width must be between/i);
	});

	it('sanitizes and deduplicates filenames without colliding with existing gist files', () => {
		expect(sanitizeFilename('dir/My Modal (v2).PNG')).toBe('My-Modal-v2.png');
		const names = dedupeFilenames(
			['desktop/card.png', 'mobile/card.png', 'other/card.png'],
			new Set(['card.png'])
		);
		expect(names).toEqual(['card-2.png', 'card-3.png', 'card-4.png']);
	});

	it('validates image magic bytes strictly without ascii high-bit stripping', () => {
		const dir = makeTempDir();
		const validPng = path.join(dir, 'ok.png');
		fs.writeFileSync(validPng, VALID_PNG);
		expect(validateImageFile(validPng)).toMatchObject({ ext: '.png', size: VALID_PNG.length });

		const fakePng = path.join(dir, 'fake.png');
		fs.writeFileSync(fakePng, Buffer.from('<html>not a png</html>'));
		expect(() => validateImageFile(fakePng)).toThrow(/does not match \.png/i);

		const badExt = path.join(dir, 'notes.txt');
		fs.writeFileSync(badExt, 'hello');
		expect(() => validateImageFile(badExt)).toThrow(/Unsupported image type/i);

		expect(hasValidImageMagic(Buffer.from('GIF89a000000', 'latin1'), '.gif')).toBe(true);
		expect(hasValidImageMagic(Buffer.from('RIFF0000WEBP', 'latin1'), '.webp')).toBe(true);
		// High-bit-set bytes that ascii decoding would falsely collapse into "GIF89a" / "RIFF..WEBP"
		expect(
			hasValidImageMagic(
				Buffer.from([0xc7, 0xc9, 0xc6, 0xb8, 0xb9, 0xe1, 0, 0, 0, 0, 0, 0]),
				'.gif'
			)
		).toBe(false);
		expect(
			hasValidImageMagic(
				Buffer.from([0xd2, 0xc9, 0xc6, 0xc6, 0, 0, 0, 0, 0xd7, 0xc5, 0xc2, 0xd0]),
				'.webp'
			)
		).toBe(false);
	});

	it('reuses only matching repo-scoped secret PR gists across paginated pages', () => {
		const maestroDesc = buildGistDescription(2532, 'RunMaestro/Maestro');
		const otherDesc = buildGistDescription(2532, 'OtherOrg/OtherRepo');
		const pages = [
			[
				{ id: 'pub111', public: true, description: maestroDesc },
				{ id: 'other222', public: false, description: otherDesc },
			],
			[{ id: 'sec333', public: false, description: maestroDesc }],
		];
		expect(flattenSlurpedGists(pages)).toHaveLength(3);
		expect(findMatchingPrGist(pages, 2532, 'RunMaestro/Maestro')).toBe('sec333');
		expect(findMatchingPrGist(pages, 2532, 'OtherOrg/OtherRepo')).toBe('other222');
		expect(findMatchingPrGist(pages, 2532, 'Unmatched/Repo')).toBeNull();

		// NDJSON output from `gh api --paginate gists?per_page=100 --jq '.[] | {id, public, description}'`
		const ndjson = [
			JSON.stringify({ id: 'pub111', public: true, description: maestroDesc }),
			JSON.stringify({ id: 'sec333', public: false, description: maestroDesc }),
		].join('\n');
		expect(parseGistListing(ndjson)).toHaveLength(2);
		expect(findMatchingPrGist(ndjson, 2532, 'RunMaestro/Maestro')).toBe('sec333');
		expect(parseGistListing('')).toEqual([]);
	});

	it('builds immutable commit-pinned raw URLs and escapes HTML alt attributes', () => {
		const url = buildRawUrl('octocat', 'abc123', 'deadbeef', 'wide card.png');
		expect(url).toBe(
			'https://gist.githubusercontent.com/octocat/abc123/raw/deadbeef/wide%20card.png'
		);
		expect(escapeHtmlAttr('Card "A" <v2> & more')).toBe('Card &quot;A&quot; &lt;v2&gt; &amp; more');
		expect(formatImgTag({ url, alt: 'Card "A"', width: 900 })).toBe(
			'<img width="900" alt="Card &quot;A&quot;" src="https://gist.githubusercontent.com/octocat/abc123/raw/deadbeef/wide%20card.png" />'
		);
		expect(humanizeAlt('/tmp/ask-card_mobile.png')).toBe('Ask card mobile');
	});

	it('appends git auth extraheader via env without clobbering existing GIT_CONFIG_COUNT', () => {
		const env = buildGitAuthEnv('tok_secret', {
			GIT_CONFIG_COUNT: '1',
			GIT_CONFIG_KEY_0: 'core.autocrlf',
			GIT_CONFIG_VALUE_0: 'false',
		});
		expect(env.GIT_TERMINAL_PROMPT).toBe('0');
		expect(env.GIT_CONFIG_COUNT).toBe('2');
		expect(env.GIT_CONFIG_KEY_0).toBe('core.autocrlf');
		expect(env.GIT_CONFIG_KEY_1).toBe('http.https://gist.github.com/.extraheader');
		expect(env.GIT_CONFIG_VALUE_1).toBe(
			`AUTHORIZATION: basic ${Buffer.from('x-access-token:tok_secret').toString('base64')}`
		);
	});

	it('detects non-fast-forward push rejections and enriches gist scope auth errors', () => {
		expect(isNonFastForwardError('! [rejected] HEAD -> main (fetch first)')).toBe(true);
		expect(isNonFastForwardError('Updates were rejected because non-fast-forward')).toBe(true);
		expect(isNonFastForwardError('fatal: could not read from remote repository')).toBe(false);

		const hinted = withGistScopeHint(new Error('HTTP 403: Resource not accessible'));
		expect(hinted.message).toContain('gh auth refresh -s gist');
	});
});
