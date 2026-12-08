import { describe, expect, it } from 'vitest';
import {
	extractReadableToolOutput,
	formatFullToolOutput,
	formatToolInputSections,
	formatToolPreviewLine,
	summarizeToolInput,
	summarizeToolOutput,
} from '../../../../renderer/components/TerminalOutput/utils/toolSummaries';

describe('toolSummaries', () => {
	describe('extractReadableToolOutput / summarizeToolOutput / formatFullToolOutput', () => {
		it('unwraps OMP/MCP content text blocks cleanly', () => {
			const payload = {
				content: [{ type: 'text', text: '[package.json#961D]\n1:{\n2:\t"name": "maestro"\n}' }],
				details: { totalLines: 605 },
			};
			expect(extractReadableToolOutput(payload)).toBe(
				'[package.json#961D]\n1:{\n2:\t"name": "maestro"\n}'
			);
			expect(formatFullToolOutput(payload)).toBe(
				'[package.json#961D]\n1:{\n2:\t"name": "maestro"\n}'
			);
		});

		it('falls back to details.displayContent.text when content array has no text blocks', () => {
			const payload = {
				content: [{ type: 'image', data: 'abc' }],
				details: { displayContent: { text: 'rendered preview' } },
			};
			expect(extractReadableToolOutput(payload)).toBe('rendered preview');
		});

		it('keeps full output in formatFullToolOutput while capping summarizeToolOutput to 8 lines', () => {
			const longText = Array.from({ length: 12 }, (_, i) => `line-${i + 1}`).join('\n');
			expect(formatFullToolOutput(longText)?.split('\n')).toHaveLength(12);
			const summary = summarizeToolOutput(longText);
			expect(summary?.endsWith('…')).toBe(true);
			expect(summary?.split('\n')).toHaveLength(9);
		});
	});

	describe('formatToolPreviewLine', () => {
		it('formats OMP eval tool inputs with language and first code line', () => {
			expect(
				formatToolPreviewLine('eval', {
					language: 'js',
					code: '\n  const x = await tool.read({ path: "package.json" });\n  print(x);\n',
				})
			).toBe('js · const x = await tool.read({ path: "package.json" });');
		});

		it('prefers target path for read/edit/write tools', () => {
			expect(formatToolPreviewLine('read', { path: 'package.json:1-20', offset: 1 })).toBe(
				'package.json:1-20'
			);
		});

		it('formats grep pattern with path when present', () => {
			expect(formatToolPreviewLine('grep', { pattern: 'ToolBadge', path: 'src/renderer' })).toBe(
				'ToolBadge in src/renderer'
			);
		});
	});

	describe('formatToolInputSections', () => {
		it('builds labeled Code section for OMP eval inputs', () => {
			const sections = formatToolInputSections({
				language: 'js',
				code: 'print(1 + 1);',
			});
			expect(sections).toEqual([{ label: 'Code (js)', content: 'print(1 + 1);', isCode: true }]);
		});

		it('preserves nested objects and arrays in Parameters instead of dropping them', () => {
			const sections = formatToolInputSections({
				path: 'src/app.ts',
				edits: [{ start: 1, replacement: 'const a = 2;' }],
			});
			expect(sections).toHaveLength(2);
			expect(sections[0]).toEqual({ label: 'Path', content: 'src/app.ts', isCode: true });
			expect(sections[1].label).toBe('Parameters');
			expect(sections[1].content).toContain('"replacement": "const a = 2;"');
		});

		it('still supports summarizeToolInput for Classic mode', () => {
			expect(
				summarizeToolInput({ description: 'Check status', command: 'git status -sb' })
			).toEqual({
				description: 'Check status',
				detail: 'git status -sb',
			});
		});
	});
});
