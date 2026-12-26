import { createPatch } from 'diff';
import { parseDiff, type FileData, type HunkData, type ChangeData } from 'react-diff-view';
import { logger } from './logger';

// Image file extensions for binary detection
const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'svg', 'ico'];

export interface ParsedFileDiff {
	oldPath: string;
	newPath: string;
	diffText: string;
	parsedDiff: FileData[];
	isBinary: boolean;
	isImage: boolean;
	isNewFile: boolean;
	isDeletedFile: boolean;
}

/**
 * Build a synthetic git-style unified diff between two in-memory texts, so the
 * existing diff renderers (which expect `diff --git a/... b/...` headers) can
 * show a comparison that never touched git. The `diff` library's createPatch
 * produces an `Index:` header that `parseGitDiff` doesn't understand on its own.
 */
export function buildSyntheticGitDiff(
	displayPath: string,
	oldContent: string,
	newContent: string
): string {
	const patch = createPatch(displayPath, oldContent, newContent, '', '');
	return `diff --git a/${displayPath} b/${displayPath}\n${patch}`;
}

/**
 * Decode a git path token and validate its expected prefix: `a/` or `b/` in a
 * patch, none in `git status`.
 * Git quotes non-ASCII bytes and control characters in patch headers.
 * Returns `null` if the token is malformed or does not carry `expectedPrefix`.
 */
export function decodePatchPath(token: string, expectedPrefix: 'a/' | 'b/' | ''): string | null {
	let decoded: string;
	if (!token.startsWith('"')) {
		decoded = token;
	} else {
		if (token.length < 2 || !token.endsWith('"')) return null;
		const bytes: number[] = [];
		const encoder = new TextEncoder();
		const escapes: Record<string, number> = {
			a: 7,
			b: 8,
			t: 9,
			n: 10,
			v: 11,
			f: 12,
			r: 13,
			'"': 34,
			'\\': 92,
		};
		const body = token.slice(1, -1);
		for (let index = 0; index < body.length; index++) {
			if (body[index] !== '\\') {
				const character = String.fromCodePoint(body.codePointAt(index)!);
				bytes.push(...encoder.encode(character));
				index += character.length - 1;
				continue;
			}
			const octal = body.slice(index + 1).match(/^[0-7]{1,3}/)?.[0];
			if (octal) {
				bytes.push(parseInt(octal, 8));
				index += octal.length;
			} else {
				index++;
				if (index >= body.length) return null;
				bytes.push(escapes[body[index]] ?? body.charCodeAt(index));
			}
		}
		decoded = new TextDecoder().decode(new Uint8Array(bytes));
	}
	if (!decoded.startsWith(expectedPrefix) || decoded.length <= expectedPrefix.length) {
		return null;
	}
	return decoded.slice(expectedPrefix.length);
}

/**
 * Parse git diff output and separate it by file
 * @param diffText - The raw git diff output
 * @returns Array of parsed file diffs
 */
export function parseGitDiff(diffText: string, workingTreePaths = false): ParsedFileDiff[] {
	if (!diffText || diffText.trim() === '') {
		return [];
	}

	// Only real patch headers may select files for a mutation. Classic retains
	// its existing parsing behavior for saved comparisons.
	const fileSections = diffText
		.split(workingTreePaths ? /(?=^diff --git)/gm : /(?=diff --git)/g)
		.filter((section) => section.trim());

	return fileSections.flatMap((section) => {
		// Extract file paths from the diff header
		// Format: "diff --git a/path/to/file.ts b/path/to/file.ts"
		let oldPath: string;
		let newPath: string;
		if (workingTreePaths) {
			// Studio requests --no-renames with forced a/ and b/ prefixes, so both
			// halves name the same path. Reject unsupported or unprefixed headers
			// rather than falling back to an ambiguous path for Stage/Revert.
			const headerLine = section.split(/\r?\n/, 1)[0];
			if (!headerLine.startsWith('diff --git ')) return [];
			const header = headerLine.slice('diff --git '.length);
			const middle = Math.floor(header.length / 2);
			if (header[middle] !== ' ') return [];
			const before = decodePatchPath(header.slice(0, middle), 'a/');
			const after = decodePatchPath(header.slice(middle + 1), 'b/');
			if (before === null || after === null || before !== after) return [];
			oldPath = before;
			newPath = after;
		} else {
			const pathMatch = section.match(/diff --git a\/(.*?) b\/(.*)/);
			oldPath = pathMatch?.[1] || 'unknown';
			newPath = pathMatch?.[2] || 'unknown';
		}

		// Detect binary files - git outputs "Binary files ... differ"
		const isBinary = /Binary files .* differ/.test(section);

		// Check if the file is an image based on extension
		const ext = newPath.split('.').pop()?.toLowerCase() || '';
		const isImage = IMAGE_EXTENSIONS.includes(ext);

		// Detect new/deleted files
		const isNewFile = section.includes('new file mode') || section.includes('/dev/null\n+++ b/');
		const isDeletedFile =
			section.includes('deleted file mode') ||
			(section.includes('--- a/') && section.includes('+++ /dev/null'));

		try {
			// Use react-diff-view's parseDiff to parse the diff section
			// For binary files, parseDiff will likely fail or return empty, but that's okay
			const parsedDiff = isBinary ? [] : parseDiff(section);

			return {
				oldPath,
				newPath,
				diffText: section,
				parsedDiff,
				isBinary,
				isImage,
				isNewFile,
				isDeletedFile,
			};
		} catch (error) {
			logger.error('Failed to parse diff section:', undefined, error);
			// Return a fallback structure if parsing fails
			return {
				oldPath,
				newPath,
				diffText: section,
				parsedDiff: [],
				isBinary,
				isImage,
				isNewFile,
				isDeletedFile,
			};
		}
	});
}

/**
 * Get a display name for a file path (just the filename)
 * @param path - Full file path
 * @returns Just the filename
 */
export function getFileName(path: string): string {
	const parts = path.split('/');
	return parts[parts.length - 1];
}

/**
 * Get statistics for a parsed diff (additions, deletions)
 * @param parsedDiff - Parsed diff from react-diff-view
 * @returns Object with additions and deletions count
 */
export function getDiffStats(parsedDiff: FileData[]): { additions: number; deletions: number } {
	let additions = 0;
	let deletions = 0;

	parsedDiff.forEach((file: FileData) => {
		file.hunks.forEach((hunk: HunkData) => {
			hunk.changes.forEach((change: ChangeData) => {
				if (change.type === 'insert') additions++;
				if (change.type === 'delete') deletions++;
			});
		});
	});

	return { additions, deletions };
}
