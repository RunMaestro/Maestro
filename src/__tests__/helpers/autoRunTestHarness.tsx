/**
 * Shared test harness for AutoRun component, integration, and performance suites.
 *
 * Provides:
 * - Default prop and batch state factories (`createAutoRunDefaultProps`, `createMockBatchRunState`)
 * - In-place `window.maestro` configuration (`configureAutoRunMaestroMock`)
 * - Hoisting-safe module mock factories for `vi.mock(..., async () => ...)` calls
 */

import React from 'react';
import { vi } from 'vitest';
import type { AutoRun } from '../../renderer/components/AutoRun';
import type { BatchRunState, SessionState } from '../../renderer/types';
import { createMockTheme } from './mockTheme';

// ============================================================================
// Hoisting-safe vi.mock factories
// ============================================================================

export function reactMarkdownModuleMock() {
	return {
		default: ({ children }: { children: string }) => (
			<div data-testid="react-markdown">{children}</div>
		),
	};
}

export function reactSyntaxHighlighterModuleMock() {
	return {
		Prism: ({ children }: { children: string }) => (
			<code data-testid="syntax-highlighter">{children}</code>
		),
	};
}

export function autoRunnerHelpModalModuleMock() {
	return {
		AutoRunnerHelpModal: ({ onClose }: { onClose: () => void }) => (
			<div data-testid="help-modal">
				<button onClick={onClose}>Close</button>
			</div>
		),
	};
}

export function mermaidRendererModuleMock() {
	return {
		MermaidRenderer: ({ chart }: { chart: string }) => (
			<div data-testid="mermaid-renderer">{chart}</div>
		),
	};
}

export function autoRunDocumentSelectorModuleMock() {
	return {
		AutoRunDocumentSelector: ({
			documents,
			selectedDocument,
			onSelectDocument,
			onRefresh,
			onChangeFolder,
			isLoading,
		}: {
			documents: string[];
			selectedDocument?: string | null;
			onSelectDocument: (doc: string) => void;
			onRefresh?: () => void;
			onChangeFolder?: () => void;
			isLoading?: boolean;
		}) => (
			<div data-testid="document-selector">
				<select
					data-testid="doc-select"
					value={selectedDocument || ''}
					onChange={(e) => onSelectDocument(e.target.value)}
				>
					{documents.map((doc: string) => (
						<option key={doc} value={doc}>
							{doc}
						</option>
					))}
				</select>
				<button data-testid="refresh-btn" onClick={onRefresh}>
					Refresh
				</button>
				<button data-testid="change-folder-btn" onClick={onChangeFolder}>
					Change
				</button>
				{isLoading && <span data-testid="loading-indicator">Loading...</span>}
			</div>
		),
	};
}

export function useTemplateAutocompleteModuleMock() {
	return {
		useTemplateAutocomplete: ({
			onChange,
		}: {
			value: string;
			onChange: (value: string) => void;
		}) => ({
			autocompleteState: {
				isOpen: false,
				suggestions: [],
				selectedIndex: 0,
				position: { top: 0, left: 0 },
			},
			handleKeyDown: () => false,
			handleChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => {
				onChange(e.target.value);
			},
			selectVariable: () => {},
			closeAutocomplete: () => {},
			autocompleteRef: { current: null },
		}),
	};
}

export function templateAutocompleteDropdownModuleMock() {
	return {
		TemplateAutocompleteDropdown: React.forwardRef(() => null),
	};
}

// ============================================================================
// Maestro bridge configuration
// ============================================================================

/**
 * Configure the global `window.maestro` stubs used by AutoRun tests without
 * replacing the entire `window.maestro` object. Resets call history and applies
 * deterministic default responses on every call (typically in `beforeEach`).
 */
export function configureAutoRunMaestroMock() {
	const readFile = vi.mocked(window.maestro.fs.readFile);
	const readDir = vi.mocked(window.maestro.fs.readDir);
	const listDocs = vi.mocked(window.maestro.autorun.listDocs);
	const readDoc = vi.mocked(window.maestro.autorun.readDoc);
	const listImages = vi.mocked(window.maestro.autorun.listImages);
	const saveImage = vi.mocked(window.maestro.autorun.saveImage);
	const deleteImage = vi.mocked(window.maestro.autorun.deleteImage);
	const writeDoc = vi.mocked(window.maestro.autorun.writeDoc);
	const settingsGet = vi.mocked(window.maestro.settings.get);
	const settingsSet = vi.mocked(window.maestro.settings.set);

	readFile.mockReset().mockResolvedValue('data:image/png;base64,abc123' as never);
	readDir.mockReset().mockResolvedValue([] as never);
	listDocs
		.mockReset()
		.mockResolvedValue({ success: true, files: ['Phase 1', 'Phase 2'], tree: [] } as never);
	readDoc.mockReset().mockResolvedValue({ success: true, content: '# Test Content' } as never);
	listImages.mockReset().mockResolvedValue({ success: true, images: [] } as never);
	saveImage
		.mockReset()
		.mockResolvedValue({ success: true, relativePath: 'images/test-123.png' } as never);
	deleteImage.mockReset().mockResolvedValue({ success: true } as never);
	writeDoc.mockReset().mockResolvedValue({ success: true } as never);
	settingsGet.mockReset().mockResolvedValue(null as never);
	settingsSet.mockReset().mockResolvedValue(undefined as never);

	return {
		fs: { readFile, readDir },
		autorun: { listDocs, readDoc, listImages, saveImage, deleteImage, writeDoc },
		settings: { get: settingsGet, set: settingsSet },
	};
}

// ============================================================================
// Prop & state factories
// ============================================================================

export function createMockBatchRunState(overrides: Partial<BatchRunState> = {}): BatchRunState {
	return {
		isRunning: false,
		isStopping: false,
		documents: ['Phase 1'],
		lockedDocuments: ['Phase 1'],
		currentDocumentIndex: 0,
		currentDocTasksTotal: 3,
		currentDocTasksCompleted: 0,
		totalTasksAcrossAllDocs: 3,
		completedTasksAcrossAllDocs: 0,
		loopEnabled: false,
		loopIteration: 0,
		folderPath: '/test/folder',
		worktreeActive: false,
		totalTasks: 3,
		completedTasks: 0,
		currentTaskIndex: 0,
		originalContent: '',
		sessionIds: [],
		...overrides,
	};
}

export function createAutoRunDefaultProps(
	overrides: Partial<React.ComponentProps<typeof AutoRun>> = {}
) {
	return {
		theme: createMockTheme(),
		sessionId: 'test-session-1',
		folderPath: '/test/folder',
		selectedFile: 'test-doc',
		documentList: ['test-doc', 'another-doc'],
		content: '# Test Content\n\nSome markdown content.',
		onContentChange: vi.fn(),
		mode: 'edit' as const,
		onModeChange: vi.fn(),
		onOpenSetup: vi.fn(),
		onRefresh: vi.fn(),
		onSelectDocument: vi.fn(),
		onCreateDocument: vi.fn().mockResolvedValue(true),
		onOpenBatchRunner: vi.fn(),
		onStopBatchRun: vi.fn(),
		sessionState: 'idle' as SessionState,
		...overrides,
	};
}
