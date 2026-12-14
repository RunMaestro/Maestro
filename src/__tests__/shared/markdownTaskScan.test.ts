/**
 * Tests for `listUncheckedTaskTexts()` in shared/markdownTaskScan.ts: the
 * names the Auto Run programme prints for tasks a run left undone.
 */

import { describe, it, expect } from 'vitest';
import { countMarkdownTasks, listUncheckedTaskTexts } from '../../shared/markdownTaskScan';

describe('listUncheckedTaskTexts', () => {
	it('lists each unchecked task text, in document order, without the box', () => {
		const doc = [
			'# Release',
			'- [x] Tag the build',
			'- [ ] Publish the changelog',
			'* [ ]   Tell support  ',
			'+ [ ] Close the milestone',
		].join('\n');
		expect(listUncheckedTaskTexts(doc)).toEqual([
			'Publish the changelog',
			'Tell support',
			'Close the milestone',
		]);
	});

	it('ignores tasks inside a code fence, matching the task counter', () => {
		const doc = ['- [ ] Real task', '```md', '- [ ] Example in a fence', '```'].join('\n');
		expect(listUncheckedTaskTexts(doc)).toEqual(['Real task']);
		expect(countMarkdownTasks(doc).unchecked).toBe(1);
	});

	it('lists nothing for a finished document', () => {
		expect(listUncheckedTaskTexts('- [x] done\n- [X] also done')).toEqual([]);
	});
});
