/**
 * The Files panel directory switcher: hidden when the agent has no Additional
 * Directories, lists the working directory first (marked) with Read / Write
 * access per directory, and hands the pick back as a root (null = working dir).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import {
	FileTreeRootBanner,
	FileTreeRootSwitcher,
} from '../../../../../renderer/components/FileExplorerPanel/components/FileTreeRootSwitcher';
import { createMockSession } from '../../../../helpers/mockSession';
import { mockTheme } from '../../../../helpers/mockTheme';

vi.mock('../../../../../renderer/contexts/LayerStackContext', () => ({
	useLayerStack: () => ({
		registerLayer: vi.fn().mockReturnValue('mock-layer-id'),
		unregisterLayer: vi.fn(),
		updateLayerHandler: vi.fn(),
	}),
}));

const agent = (overrides = {}) =>
	createMockSession({
		cwd: '/work/app',
		projectRoot: '/work/app',
		additionalDirectories: [
			{ path: '/work/shared', read: true, write: true },
			{ path: '/work/docs', read: true, write: false },
		],
		...overrides,
	});

describe('FileTreeRootSwitcher', () => {
	const onSelectRoot = vi.fn();
	beforeEach(() => onSelectRoot.mockClear());

	it('renders nothing when the agent has no additional directories', () => {
		const { container } = render(
			<FileTreeRootSwitcher
				session={agent({ additionalDirectories: undefined })}
				theme={mockTheme}
				onSelectRoot={onSelectRoot}
			/>
		);
		expect(container).toBeEmptyDOMElement();
	});

	it('lists the working directory first, marked, then each directory with its access', () => {
		render(
			<FileTreeRootSwitcher session={agent()} theme={mockTheme} onSelectRoot={onSelectRoot} />
		);
		fireEvent.click(screen.getByTestId('file-tree-root-trigger'));

		const first = screen.getByTestId('file-tree-root-option-0');
		expect(first).toHaveTextContent('app');
		expect(first).toHaveTextContent('Working directory');
		expect(first).toHaveAttribute('aria-checked', 'true');

		const docs = screen.getByTestId('file-tree-root-option-2');
		expect(docs).toHaveTextContent('docs');
		expect(docs).toHaveAttribute('aria-checked', 'false');
		expect(docs.querySelector('[aria-label="Read: yes"]')).not.toBeNull();
		expect(docs.querySelector('[aria-label="Write: no"]')).not.toBeNull();
	});

	it('marks the browsed directory as current', () => {
		render(
			<FileTreeRootSwitcher
				session={agent({ fileTreeRoot: '/work/docs' })}
				theme={mockTheme}
				onSelectRoot={onSelectRoot}
			/>
		);
		fireEvent.click(screen.getByTestId('file-tree-root-trigger'));
		expect(screen.getByTestId('file-tree-root-option-2')).toHaveAttribute('aria-checked', 'true');
		expect(screen.getByTestId('file-tree-root-option-0')).toHaveAttribute('aria-checked', 'false');
	});

	it('hands back the picked directory, and null for the working directory', () => {
		const { rerender } = render(
			<FileTreeRootSwitcher session={agent()} theme={mockTheme} onSelectRoot={onSelectRoot} />
		);
		fireEvent.click(screen.getByTestId('file-tree-root-trigger'));
		fireEvent.click(screen.getByTestId('file-tree-root-option-1'));
		expect(onSelectRoot).toHaveBeenLastCalledWith('/work/shared');
		expect(screen.queryByTestId('file-tree-root-menu')).toBeNull();

		rerender(
			<FileTreeRootSwitcher
				session={agent({ fileTreeRoot: '/work/shared' })}
				theme={mockTheme}
				onSelectRoot={onSelectRoot}
			/>
		);
		fireEvent.click(screen.getByTestId('file-tree-root-trigger'));
		fireEvent.click(screen.getByTestId('file-tree-root-option-0'));
		expect(onSelectRoot).toHaveBeenLastCalledWith(null);
	});

	it('picks with the keyboard', () => {
		render(
			<FileTreeRootSwitcher session={agent()} theme={mockTheme} onSelectRoot={onSelectRoot} />
		);
		fireEvent.click(screen.getByTestId('file-tree-root-trigger'));
		const menu = screen.getByTestId('file-tree-root-menu');
		fireEvent.keyDown(menu, { key: 'ArrowDown' });
		fireEvent.keyDown(menu, { key: 'ArrowDown' });
		fireEvent.keyDown(menu, { key: 'Enter' });
		expect(onSelectRoot).toHaveBeenCalledWith('/work/docs');
	});
});

describe('FileTreeRootBanner', () => {
	it('renders nothing on the working directory', () => {
		const { container } = render(
			<FileTreeRootBanner session={agent()} theme={mockTheme} onSelectRoot={vi.fn()} />
		);
		expect(container).toBeEmptyDOMElement();
	});

	it('names the access and returns to the working directory', () => {
		const onSelectRoot = vi.fn();
		render(
			<FileTreeRootBanner
				session={agent({ fileTreeRoot: '/work/docs' })}
				theme={mockTheme}
				onSelectRoot={onSelectRoot}
			/>
		);
		expect(screen.getByTestId('file-tree-root-banner')).toHaveTextContent(
			'Additional directory · read-only'
		);
		fireEvent.click(screen.getByTestId('file-tree-root-banner-main'));
		expect(onSelectRoot).toHaveBeenCalledWith(null);
	});
});
