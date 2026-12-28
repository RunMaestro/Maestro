import { describe, expect, it } from 'vitest';
import { parseGitDiff } from '../../../renderer/utils/gitDiffParser';

function patch(oldPath: string, newPath: string, content = 'new') {
	return `diff --git ${oldPath} ${newPath}\nindex 1234567..2345678 100644\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+${content}\n`;
}

describe('Studio working-tree diff paths', () => {
	it.each([
		['a/file with spaces.ts', 'b/file with spaces.ts', 'file with spaces.ts'],
		['a/a b/file.ts', 'b/a b/file.ts', 'a b/file.ts'],
		['"a/\\303\\251.ts"', '"b/\\303\\251.ts"', 'é.ts'],
		['"a/tab\\tname.ts"', '"b/tab\\tname.ts"', 'tab\tname.ts'],
		['"a/quote\\\"name.ts"', '"b/quote\\\"name.ts"', 'quote"name.ts'],
	])('decodes the exact file named by %s', (before, after, expected) => {
		const [file] = parseGitDiff(patch(before, after), true);
		expect(file.oldPath).toBe(expected);
		expect(file.newPath).toBe(expected);
	});

	it('does not treat a patch header mentioned inside a changed line as another file', () => {
		const files = parseGitDiff(
			patch('a/real.ts', 'b/real.ts', 'diff --git a/other.ts b/other.ts'),
			true
		);
		expect(files).toHaveLength(1);
		expect(files[0].newPath).toBe('real.ts');
	});

	it('rejects unprefixed or mismatched headers in working-tree mode rather than using fallback paths', () => {
		expect(parseGitDiff(patch('foo.ts', 'foo.ts'), true)).toEqual([]);
		expect(parseGitDiff(patch('a/one.ts', 'b/two.ts'), true)).toEqual([]);
		expect(parseGitDiff(patch('x/foo.ts', 'y/foo.ts'), true)).toEqual([]);
	});

	it('keeps the Classic default parser unchanged', () => {
		const [file] = parseGitDiff(patch('a/simple.ts', 'b/simple.ts'));
		expect(file.newPath).toBe('simple.ts');
	});
});
