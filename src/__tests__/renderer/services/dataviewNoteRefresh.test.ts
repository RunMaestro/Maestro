/**
 * Refreshing a whole note (src/renderer/services/dataviewNoteRefresh.ts), as `maestro-cli dataview refresh` does for
 * one that is not open: every block runs whatever is kept, scripts only where they may, and each block that gave no
 * output is named with its line.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	dataviewNoteBlocks,
	refreshDataviewNoteFile,
} from '../../../renderer/services/dataviewNoteRefresh';
import { clearDataviewBlockRenders } from '../../../renderer/services/dataviewBlockRenders';
import {
	dataviewJsJobs,
	registerDataviewJsHost,
	subscribeDataviewJsJobs,
} from '../../../renderer/services/dataviewJsBackgroundRuns';
import { clearCachedResources } from '../../../renderer/hooks/utils/useCachedResource';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { DATAVIEW_JS_MAX_BACKGROUND_RUNS } from '../../../shared/dataview';

const NOTE = { filePath: '/vault/Dash.md', agentId: 'agent-1', sshRemoteId: null };
const fence = (language: string, source: string) => `\`\`\`${language}\n${source}\n\`\`\`\n`;
const answer = (result: unknown) => ({
	root: '/vault',
	sshRemoteId: null,
	revision: 1,
	path: 'Dash.md',
	result,
});
const LIST = { kind: 'list', items: [], idMeaning: { type: 'path' }, warnings: [] };

function note(text: string) {
	vi.mocked(window.maestro.fs.readFile).mockResolvedValue(text);
}

beforeEach(() => {
	vi.clearAllMocks();
	clearCachedResources();
	clearDataviewBlockRenders();
	vi.mocked(window.maestro.dataview.query).mockResolvedValue(answer(LIST) as never);
	vi.mocked(window.maestro.dataview.jsRoot).mockResolvedValue({
		root: '/vault',
		sshRemoteId: null,
	});
	useSettingsStore.setState((state) => ({
		encoreFeatures: { ...state.encoreFeatures, dataview: true },
		dataviewJsEnabled: true,
		dataviewJsTrustedRoots: ['/vault'],
	}));
});

describe('dataviewNoteBlocks', () => {
	it('lists the three kinds of block with their lines, the same for either line ending', () => {
		const text = `# Dash\n${fence('dataview', 'LIST\nFROM "A"')}${fence('js', 'x')}${fence('tasks', 'not done')}`;
		const source = { agentId: 'agent-1', filePath: '/vault/Dash.md', contentHash: 'h' };
		const blocks = dataviewNoteBlocks(source, text);
		expect(blocks.map(({ block, line }) => [block.language, line])).toEqual([
			['dataview', 2],
			['tasks', 9],
		]);
		expect(dataviewNoteBlocks(source, text.replace(/\n/g, '\r\n'))).toEqual(blocks);
	});
});

describe('refreshDataviewNoteFile', () => {
	it('runs every query again without asking the render cache, and names the one that failed', async () => {
		note(`${fence('dataview', 'LIST')}${fence('dataview', 'TABLE WHERE')}`);
		vi.mocked(window.maestro.dataview.query).mockImplementation((async ({
			source,
		}: {
			source: string;
		}) => answer(source === 'LIST' ? LIST : { kind: 'error', message: 'bad query' })) as never);

		for (let i = 0; i < 2; i++) {
			await expect(refreshDataviewNoteFile(NOTE)).resolves.toEqual({
				problems: [{ language: 'dataview', line: 4, message: 'bad query' }],
			});
		}
		expect(window.maestro.dataview.query).toHaveBeenCalledTimes(4);
		expect(window.maestro.dataview.renderCacheGet).not.toHaveBeenCalled();
		expect(window.maestro.dataview.renderCachePut).toHaveBeenCalledTimes(2);
	});

	it('runs scripts in the background host, a few at a time', async () => {
		const unregister = registerDataviewJsHost();
		let most = 0;
		const unsubscribe = subscribeDataviewJsJobs(() => {
			const jobs = dataviewJsJobs();
			most = Math.max(most, jobs.length);
			for (const job of jobs) {
				queueMicrotask(() =>
					job.settle({
						root: '/vault',
						sshRemoteId: null,
						path: 'Dash.md',
						revision: 1,
						renderedAt: 5,
						html: '<p>x</p>',
						height: 10,
						problem: job.block.source === 'dv.x0()' ? { kind: 'timeout' } : null,
					})
				);
			}
		});
		const count = DATAVIEW_JS_MAX_BACKGROUND_RUNS + 2;
		note(Array.from({ length: count }, (_, i) => fence('dataviewjs', `dv.x${i}()`)).join(''));

		const { problems } = await refreshDataviewNoteFile(NOTE);
		unsubscribe();
		unregister();
		expect(most).toBe(DATAVIEW_JS_MAX_BACKGROUND_RUNS);
		expect(problems).toEqual([
			{ language: 'dataviewjs', line: 1, message: expect.stringContaining('did not finish') },
		]);
		expect(window.maestro.dataview.renderCachePut).toHaveBeenCalledTimes(count - 1);
	});

	it('runs no script of a vault that is not trusted, and says why', async () => {
		useSettingsStore.setState({ dataviewJsTrustedRoots: [] });
		note(`${fence('dataview', 'LIST')}${fence('dataviewjs', 'dv.span(1)')}`);
		const { problems } = await refreshDataviewNoteFile(NOTE);
		expect(problems).toEqual([
			{ language: 'dataviewjs', line: 4, message: expect.stringContaining('not trusted') },
		]);
		expect(dataviewJsJobs()).toHaveLength(0);
		expect(window.maestro.dataview.query).toHaveBeenCalledTimes(1);
	});

	it('answers an error for a note it cannot read', async () => {
		vi.mocked(window.maestro.fs.readFile).mockResolvedValue(null);
		await expect(refreshDataviewNoteFile(NOTE)).resolves.toEqual({
			error: 'Dataview: /vault/Dash.md could not be read.',
			problems: [],
		});
	});
});
