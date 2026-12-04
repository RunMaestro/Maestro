import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import {
	FileTreeTruncatedBanner,
	resolveNextTruncationCap,
} from '../../../../../renderer/components/FileExplorerPanel/components/FileTreeTruncatedBanner';

const theme = {
	colors: { warning: '#F59E0B', textMain: '#fff', textDim: '#888', border: '#333', bgMain: '#111' },
} as any;

describe('FileTreeTruncatedBanner', () => {
	it('displays the cap label when previousCap is provided', () => {
		render(
			<FileTreeTruncatedBanner
				theme={theme}
				previousCap={100000}
				onLoadMore={vi.fn()}
				onLoadAll={vi.fn()}
				isRefreshing={false}
				onCollapse={vi.fn()}
			/>
		);
		expect(screen.getByText(/100,000/)).toBeTruthy();
	});

	it('shows "the configured cap" without stray "entries" or "Load more (more)" when previousCap is undefined', () => {
		render(
			<FileTreeTruncatedBanner
				theme={theme}
				onLoadMore={vi.fn()}
				onLoadAll={vi.fn()}
				isRefreshing={false}
				onCollapse={vi.fn()}
			/>
		);
		expect(screen.getByText(/Scan stopped at the configured cap to protect memory\./)).toBeTruthy();
		expect(screen.queryByText(/configured cap entries/)).toBeNull();
		expect(screen.getByText('Load more')).toBeTruthy();
		expect(screen.queryByText(/Load more \(more\)/)).toBeNull();
	});

	it('handles non-finite previousCap cleanly without broken copy or "(more)" button text', () => {
		render(
			<FileTreeTruncatedBanner
				theme={theme}
				previousCap={Number.POSITIVE_INFINITY}
				onLoadMore={vi.fn()}
				onLoadAll={vi.fn()}
				isRefreshing={false}
				onCollapse={vi.fn()}
			/>
		);
		expect(screen.getByText(/Scan stopped at the configured cap to protect memory\./)).toBeTruthy();
		expect(screen.getByText('Load more')).toBeTruthy();
	});

	it('reports the .maestro ceiling accurately and targets the configured cap for Load more', () => {
		render(
			<FileTreeTruncatedBanner
				theme={theme}
				previousCap={100000}
				maestroTruncatedCap={20000}
				onLoadMore={vi.fn()}
				onLoadAll={vi.fn()}
				isRefreshing={false}
				onCollapse={vi.fn()}
			/>
		);
		expect(
			screen.getByText('Scan stopped at 20,000 entries inside .maestro to protect memory.')
		).toBeTruthy();
		expect(screen.queryByText(/Settings → Display → File Indexing/)).toBeNull();
		expect(screen.getByText('Load more (100,000)')).toBeTruthy();
	});

	it('doubles maestroTruncatedCap when it already meets or exceeds previousCap', () => {
		expect(resolveNextTruncationCap(100_000, 100_000)).toBe(200_000);
		expect(resolveNextTruncationCap(10_000, 20_000)).toBe(40_000);
		expect(resolveNextTruncationCap(Number.POSITIVE_INFINITY, undefined)).toBeUndefined();
	});

	it('displays the doubled cap in the Load more button', () => {
		render(
			<FileTreeTruncatedBanner
				theme={theme}
				previousCap={50000}
				onLoadMore={vi.fn()}
				onLoadAll={vi.fn()}
				isRefreshing={false}
				onCollapse={vi.fn()}
			/>
		);
		expect(screen.getByText(/Load more \(100,000\)/)).toBeTruthy();
	});

	it('calls onLoadMore when Load more is clicked', () => {
		const onLoadMore = vi.fn();
		render(
			<FileTreeTruncatedBanner
				theme={theme}
				previousCap={100000}
				onLoadMore={onLoadMore}
				onLoadAll={vi.fn()}
				isRefreshing={false}
				onCollapse={vi.fn()}
			/>
		);
		fireEvent.click(screen.getByText(/Load more/));
		expect(onLoadMore).toHaveBeenCalledTimes(1);
	});

	it('calls onLoadAll when Load all is clicked', () => {
		const onLoadAll = vi.fn();
		render(
			<FileTreeTruncatedBanner
				theme={theme}
				previousCap={100000}
				onLoadMore={vi.fn()}
				onLoadAll={onLoadAll}
				isRefreshing={false}
				onCollapse={vi.fn()}
			/>
		);
		fireEvent.click(screen.getByText('Load all'));
		expect(onLoadAll).toHaveBeenCalledTimes(1);
	});

	it('calls onCollapse when the minimize button is clicked', () => {
		const onCollapse = vi.fn();
		render(
			<FileTreeTruncatedBanner
				theme={theme}
				previousCap={100000}
				onLoadMore={vi.fn()}
				onLoadAll={vi.fn()}
				isRefreshing={false}
				onCollapse={onCollapse}
			/>
		);
		fireEvent.click(screen.getByLabelText('Minimize file scan warning'));
		expect(onCollapse).toHaveBeenCalledTimes(1);
	});

	it('disables buttons while refreshing', () => {
		render(
			<FileTreeTruncatedBanner
				theme={theme}
				previousCap={100000}
				onLoadMore={vi.fn()}
				onLoadAll={vi.fn()}
				isRefreshing={true}
				onCollapse={vi.fn()}
			/>
		);
		expect((screen.getByText(/Load more/) as HTMLButtonElement).disabled).toBe(true);
		expect((screen.getByText('Load all') as HTMLButtonElement).disabled).toBe(true);
	});

	it('shows a spinner on the clicked button and disables both while a load runs', () => {
		const { container } = render(
			<FileTreeTruncatedBanner
				theme={theme}
				previousCap={100000}
				onLoadMore={vi.fn()}
				onLoadAll={vi.fn()}
				isRefreshing={false}
				pendingLoad="more"
				onCollapse={vi.fn()}
			/>
		);
		const loadMore = screen.getByText(/Loading 200,000/).closest('button') as HTMLButtonElement;
		expect(loadMore.disabled).toBe(true);
		expect(loadMore.getAttribute('aria-busy')).toBe('true');
		expect(loadMore.querySelector('.animate-spin')).not.toBeNull();
		expect((screen.getByText('Load all') as HTMLButtonElement).disabled).toBe(true);
		expect(container.querySelectorAll('.animate-spin')).toHaveLength(1);
	});

	it('labels Load all as loading while it runs', () => {
		render(
			<FileTreeTruncatedBanner
				theme={theme}
				previousCap={100000}
				onLoadMore={vi.fn()}
				onLoadAll={vi.fn()}
				isRefreshing={false}
				pendingLoad="all"
				onCollapse={vi.fn()}
			/>
		);
		expect(screen.getByText('Loading all...').closest('button')?.disabled).toBe(true);
		expect((screen.getByText(/Load more \(200,000\)/) as HTMLButtonElement).disabled).toBe(true);
	});
});
