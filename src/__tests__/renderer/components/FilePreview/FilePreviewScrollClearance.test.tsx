import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { FilePreview } from '../../../../renderer/components/FilePreview';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { FLOATING_CONTROLS_CLEARANCE_PX } from '../../../../renderer/components/FilePreview/shared/floatingControls';
import { buildParquetPreviewMarker } from '../../../../shared/parquet/preview';
import { buildSqlitePreviewMarker } from '../../../../shared/sqlite/preview';
import { mockTheme } from '../../../helpers/mockTheme';

/**
 * Where the floating-controls clearance lives.
 *
 * The content column used to carry a fixed bottom padding for every view. A
 * tier that owns its scroller (Fast, Giant, the editor) sizes itself to the
 * column's content box, so that padding cut its scroller short and left a dead
 * band at the bottom of the pane. Rich documents scroll the column itself and
 * keep the padding; self-scrolling tiers get the full height.
 */
vi.mock('../../../../renderer/components/FilePreview/markdownEditor', () => ({
	MarkdownEditor: React.forwardRef<unknown, { value: string; onChange: (v: string) => void }>(
		({ value, onChange }, _ref) => (
			<textarea value={value} onChange={(e) => onChange(e.target.value)} />
		)
	),
}));

vi.mock('../../../../renderer/components/ParquetViewer', () => ({
	ParquetViewer: React.forwardRef<unknown, { filePath: string }>(
		function ParquetViewerStub(_props, _ref) {
			return <div data-testid="parquet-viewer-stub" />;
		}
	),
}));

vi.mock('../../../../renderer/components/SqliteViewer', () => ({
	SqliteViewer: React.forwardRef<unknown, { filePath: string }>(
		function SqliteViewerStub(_props, _ref) {
			return <div data-testid="sqlite-viewer-stub" />;
		}
	),
}));

const renderPreview = (opts: {
	tier?: 'rich' | 'fast' | 'giant';
	editMode?: boolean;
	name?: string;
	content?: string;
}) =>
	render(
		<LayerStackProvider>
			<FilePreview
				file={{
					name: opts.name ?? 'notes.md',
					content: opts.content ?? '# Title\n\nSome text.\n',
					path: `/test/${opts.name ?? 'notes.md'}`,
				}}
				onClose={vi.fn()}
				theme={mockTheme}
				markdownEditMode={opts.editMode ?? false}
				setMarkdownEditMode={vi.fn()}
				shortcuts={{}}
				previewTierOverride={opts.tier}
			/>
		</LayerStackProvider>
	);

const contentColumn = (container: HTMLElement) =>
	container.querySelector('.overflow-y-auto.px-6') as HTMLElement;

describe('FilePreview floating-controls clearance', () => {
	it('pads the column under a Rich document so its last lines clear the controls', () => {
		const { container } = renderPreview({ tier: 'rich' });
		expect(contentColumn(container).style.paddingBottom).toBe(
			`${FLOATING_CONTROLS_CLEARANCE_PX}px`
		);
	});

	it.each(['fast', 'giant'] as const)(
		'hands the %s tier the full column height instead of padding under it',
		(tier) => {
			const { container } = renderPreview({ tier });
			expect(contentColumn(container).style.paddingBottom).toBe('0px');
		}
	);

	it('hands the editor the full column height', () => {
		const { container } = renderPreview({ tier: 'rich', editMode: true });
		expect(contentColumn(container).style.paddingBottom).toBe('0px');
	});

	it('keeps the padding for a Fast-sized Mermaid file, which renders Rich', () => {
		const { container } = renderPreview({ tier: 'fast', name: 'diagram.mmd' });
		expect(contentColumn(container).style.paddingBottom).toBe(
			`${FLOATING_CONTROLS_CLEARANCE_PX}px`
		);
	});

	it('omits bottom padding on the content column for a SQLite data viewer', () => {
		renderPreview({
			name: 'app.db',
			content: buildSqlitePreviewMarker('/test/app.db'),
		});
		const column = screen.getByTestId('sqlite-viewer-stub').parentElement as HTMLElement;
		expect(column.className).toContain('overflow-hidden');
		expect(column.style.paddingBottom).toBe('');
	});

	it('omits bottom padding on the content column for a Parquet data viewer', () => {
		renderPreview({
			name: 'events.parquet',
			content: buildParquetPreviewMarker('/test/events.parquet'),
		});
		const column = screen.getByTestId('parquet-viewer-stub').parentElement as HTMLElement;
		expect(column.className).toContain('overflow-hidden');
		expect(column.style.paddingBottom).toBe('');
	});
});
