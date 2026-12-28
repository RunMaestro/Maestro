import { describe, expect, it } from 'vitest';

import { parquetSummaryFacts } from '../../../../renderer/components/ParquetViewer/parquetFormat';

describe('parquetSummaryFacts', () => {
	it('lists row groups, the cached-copy source, then the writer', () => {
		const facts = parquetSummaryFacts({
			rowGroups: [
				{ rows: 1, compressedBytes: 1 },
				{ rows: 1, compressedBytes: 1 },
			] as never,
			createdBy: 'parquet-cpp-arrow version 14.0.1',
			fetchedFromRemote: true,
		});
		expect(facts.map((fact) => [fact.label, fact.value])).toEqual([
			['Row groups', '2'],
			['Source', 'cached copy'],
			['Writer', 'parquet-cpp-arrow version 14.0.1'],
		]);
	});

	it('leaves out what the footer does not say', () => {
		const facts = parquetSummaryFacts({ rowGroups: [], createdBy: null });
		expect(facts.map((fact) => fact.key)).toEqual(['row-groups']);
	});
});
