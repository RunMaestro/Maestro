import { describe, it, expect } from 'vitest';
import {
	MAX_AUTO_RUN_DOCUMENTS,
	autoRunListingTruncation,
	capAutoRunDocumentTree,
	describeAutoRunDocumentCap,
} from '../../shared/autoRunDocumentLimit';
import { formatCount } from '../../shared/formatters';

interface Node {
	name: string;
	type: 'file' | 'folder';
	path: string;
	children?: Node[];
}

const file = (path: string): Node => ({ name: path.split('/').pop()!, type: 'file', path });
const folder = (path: string, children: Node[]): Node => ({
	name: path.split('/').pop()!,
	type: 'folder',
	path,
	children,
});

describe('capAutoRunDocumentTree', () => {
	const tree: Node[] = [
		folder('a', [file('a/one'), file('a/two')]),
		folder('b', [folder('b/deep', [file('b/deep/three')]), file('b/four')]),
		file('five'),
	];

	it('returns the whole tree when it is under the cap', () => {
		const result = capAutoRunDocumentTree(tree, 10);
		expect(result.tree).toEqual(tree);
		expect(result.files).toEqual(['a/one', 'a/two', 'b/deep/three', 'b/four', 'five']);
		expect(result.totalFound).toBe(5);
		expect(result.truncated).toBe(false);
	});

	it('keeps the first documents in tree order and drops folders left empty', () => {
		const result = capAutoRunDocumentTree(tree, 3);
		expect(result.files).toEqual(['a/one', 'a/two', 'b/deep/three']);
		expect(result.totalFound).toBe(5);
		expect(result.truncated).toBe(true);
		expect(result.tree).toEqual([
			folder('a', [file('a/one'), file('a/two')]),
			folder('b', [folder('b/deep', [file('b/deep/three')])]),
		]);
	});

	it('does not mutate the input tree', () => {
		const before = JSON.stringify(tree);
		capAutoRunDocumentTree(tree, 1);
		expect(JSON.stringify(tree)).toBe(before);
	});

	it('defaults to MAX_AUTO_RUN_DOCUMENTS', () => {
		const flat = Array.from({ length: MAX_AUTO_RUN_DOCUMENTS + 1 }, (_, i) => file(`d${i}`));
		const result = capAutoRunDocumentTree(flat);
		expect(result.files).toHaveLength(MAX_AUTO_RUN_DOCUMENTS);
		expect(result.totalFound).toBe(MAX_AUTO_RUN_DOCUMENTS + 1);
		expect(result.truncated).toBe(true);
	});
});

describe('autoRunListingTruncation', () => {
	it('is null for a complete listing, or one from before the field existed', () => {
		expect(autoRunListingTruncation({ files: ['a'], truncated: false, totalFound: 1 })).toBeNull();
		expect(autoRunListingTruncation({ files: ['a'] })).toBeNull();
	});

	it('describes a truncated listing', () => {
		expect(
			autoRunListingTruncation({ files: ['a', 'b'], truncated: true, totalFound: 6279 })
		).toEqual({ totalFound: 6279, shown: 2 });
	});
});

describe('describeAutoRunDocumentCap', () => {
	it('names the real count, the shown count, and what to do', () => {
		const text = describeAutoRunDocumentCap({ totalFound: 6279, shown: 1000 });
		expect(text).toContain(`has ${formatCount(6279)} documents`);
		expect(text).toContain(`first ${formatCount(1000)}`);
		expect(text).toContain('Point Auto Run at a smaller folder');
	});
});
