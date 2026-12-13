import type React from 'react';
import { vi } from 'vitest';
import type { AITab, BatchRunState, Session } from '../../../../renderer/types';
import { createMockSessionWithTab } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';

export interface MockInputContext {
	slashCommandOpen: boolean;
	setSlashCommandOpen: ReturnType<typeof vi.fn>;
	selectedSlashCommandIndex: number;
	setSelectedSlashCommandIndex: ReturnType<typeof vi.fn>;
	tabCompletionOpen: boolean;
	setTabCompletionOpen: ReturnType<typeof vi.fn>;
	selectedTabCompletionIndex: number;
	setSelectedTabCompletionIndex: ReturnType<typeof vi.fn>;
	tabCompletionFilter: string;
	setTabCompletionFilter: ReturnType<typeof vi.fn>;
	atMentionOpen: boolean;
	setAtMentionOpen: ReturnType<typeof vi.fn>;
	atMentionFilter: string;
	setAtMentionFilter: ReturnType<typeof vi.fn>;
	atMentionStartIndex: number;
	setAtMentionStartIndex: ReturnType<typeof vi.fn>;
	selectedAtMentionIndex: number;
	setSelectedAtMentionIndex: ReturnType<typeof vi.fn>;
	atMentionCategory: string;
	setAtMentionCategory: ReturnType<typeof vi.fn>;
	commandHistoryOpen: boolean;
	setCommandHistoryOpen: ReturnType<typeof vi.fn>;
	commandHistoryFilter: string;
	setCommandHistoryFilter: ReturnType<typeof vi.fn>;
	commandHistorySelectedIndex: number;
	setCommandHistorySelectedIndex: ReturnType<typeof vi.fn>;
}

export function createMockInputContext(): MockInputContext {
	return {
		slashCommandOpen: false,
		setSlashCommandOpen: vi.fn(),
		selectedSlashCommandIndex: 0,
		setSelectedSlashCommandIndex: vi.fn(),
		tabCompletionOpen: false,
		setTabCompletionOpen: vi.fn(),
		selectedTabCompletionIndex: 0,
		setSelectedTabCompletionIndex: vi.fn(),
		tabCompletionFilter: 'all',
		setTabCompletionFilter: vi.fn(),
		atMentionOpen: false,
		setAtMentionOpen: vi.fn(),
		atMentionFilter: '',
		setAtMentionFilter: vi.fn(),
		atMentionStartIndex: -1,
		setAtMentionStartIndex: vi.fn(),
		selectedAtMentionIndex: 0,
		setSelectedAtMentionIndex: vi.fn(),
		atMentionCategory: 'all',
		setAtMentionCategory: vi.fn(),
		commandHistoryOpen: false,
		setCommandHistoryOpen: vi.fn(),
		commandHistoryFilter: '',
		setCommandHistoryFilter: vi.fn(),
		commandHistorySelectedIndex: 0,
		setCommandHistorySelectedIndex: vi.fn(),
	};
}

export function resetMockInputContext(ctx: MockInputContext): void {
	Object.assign(ctx, {
		slashCommandOpen: false,
		selectedSlashCommandIndex: 0,
		tabCompletionOpen: false,
		selectedTabCompletionIndex: 0,
		tabCompletionFilter: 'all',
		atMentionOpen: false,
		atMentionFilter: '',
		atMentionStartIndex: -1,
		selectedAtMentionIndex: 0,
		atMentionCategory: 'all',
		commandHistoryOpen: false,
		commandHistoryFilter: '',
		commandHistorySelectedIndex: 0,
	});
}

export function createDefaultBatchState(overrides: Partial<BatchRunState> = {}): BatchRunState {
	return {
		isRunning: false,
		isStopping: false,
		documents: [],
		lockedDocuments: [],
		currentDocumentIndex: 0,
		currentDocTasksTotal: 0,
		currentDocTasksCompleted: 0,
		totalTasksAcrossAllDocs: 0,
		completedTasksAcrossAllDocs: 0,
		loopEnabled: false,
		loopIteration: 0,
		folderPath: '',
		worktreeActive: false,
		totalTasks: 0,
		completedTasks: 0,
		currentTaskIndex: 0,
		startTime: null,
		currentTask: null,
		sessionIds: [],
		...overrides,
	};
}

export function createInputMockSession(
	overrides: Partial<Session> = {},
	tabOverrides: Partial<AITab> = {}
): Session {
	return createMockSessionWithTab(
		overrides,
		createMockAITab({
			createdAt: 1700000000000,
			saveToHistory: true,
			...tabOverrides,
		})
	);
}

export function createMockKeyEvent(
	key: string,
	modifiers: Partial<React.KeyboardEvent> & Record<string, unknown> = {}
): React.KeyboardEvent {
	return {
		key,
		preventDefault: vi.fn(),
		stopPropagation: vi.fn(),
		shiftKey: false,
		metaKey: false,
		ctrlKey: false,
		altKey: false,
		...modifiers,
	} as unknown as React.KeyboardEvent;
}

function toArrayLikeList<T>(items: T[]): Record<number, T> & {
	length: number;
	item: (index: number) => T | undefined;
	[Symbol.iterator]: () => Generator<T>;
} {
	const list: Record<number, T> & {
		length: number;
		item: (index: number) => T | undefined;
		[Symbol.iterator]: () => Generator<T>;
	} = {
		length: items.length,
		item: (index: number) => items[index],
		[Symbol.iterator]: function* () {
			for (const entry of items) {
				yield entry;
			}
		},
	};
	items.forEach((entry, index) => {
		list[index] = entry;
	});
	return list;
}

export function createMockDropEvent(
	options: {
		files?: unknown[];
		data?: Record<string, string>;
		items?: unknown[];
	} = {}
): React.DragEvent {
	const { files = [], data = {}, items } = options;
	return {
		preventDefault: vi.fn(),
		dataTransfer: {
			getData: vi.fn((type: string) => data[type] ?? ''),
			files: toArrayLikeList(files),
			...(items ? { items } : {}),
		},
	} as unknown as React.DragEvent;
}

export function createMockPasteEvent(
	options: {
		text?: string;
		items?: Array<{ type: string; getAsFile: () => Blob | null }>;
		target?: unknown;
	} = {}
): React.ClipboardEvent {
	const { text = '', items = [], target } = options;
	return {
		preventDefault: vi.fn(),
		clipboardData: {
			items: toArrayLikeList(items),
			getData: vi.fn().mockReturnValue(text),
		},
		...(target !== undefined ? { target } : {}),
	} as unknown as React.ClipboardEvent;
}

export function createImagePasteEvent(
	blobContent = 'data',
	mimeType = 'image/png'
): React.ClipboardEvent {
	const item = {
		type: mimeType,
		getAsFile: vi.fn().mockReturnValue(new Blob([blobContent], { type: mimeType })),
	};
	return createMockPasteEvent({ items: [item] });
}

export function createImageBlob(content = 'data', mimeType = 'image/png'): Blob {
	const blob = new Blob([content], { type: mimeType });
	Object.defineProperty(blob, 'type', { value: mimeType });
	return blob;
}

export function installMockFileReader(
	resultOrFactory: string | ((readCount: number) => string)
): () => void {
	const originalFileReader = global.FileReader;
	let readCount = 0;

	class MockFileReaderLocal {
		result: string | null = null;
		onload: ((ev: { target: { result: string | null } }) => void) | null = null;
		onerror: ((ev: unknown) => void) | null = null;
		readAsDataURL = vi.fn(function (this: MockFileReaderLocal) {
			readCount += 1;
			this.result =
				typeof resultOrFactory === 'function' ? resultOrFactory(readCount) : resultOrFactory;
			this.onload?.({ target: { result: this.result } });
		});
	}

	global.FileReader = MockFileReaderLocal as unknown as typeof FileReader;
	return () => {
		global.FileReader = originalFileReader;
	};
}

export function withMockFileReader<T>(
	resultOrFactory: string | ((readCount: number) => string),
	fn: () => T
): T {
	const restore = installMockFileReader(resultOrFactory);
	try {
		return fn();
	} finally {
		restore();
	}
}
