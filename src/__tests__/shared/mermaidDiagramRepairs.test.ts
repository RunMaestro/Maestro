/**
 * String-level tests for the per-diagram repairs in `mermaidDiagramRepairs.ts`,
 * driven through `normalizeMermaidSource` the way both renderers call them.
 * That each repaired source really parses, and each untouched one still does,
 * is asserted against mermaid's own parser in
 * `src/__tests__/renderer/utils/mermaidCorpus.test.ts`.
 */
import { describe, it, expect, vi } from 'vitest';
import { normalizeMermaidSource, prepareMermaidSource } from '../../shared/mermaidSource';
import {
	highestLinkStyleIndex,
	isLinkStyleIndexError,
	withoutLinkStyleIndex,
} from '../../shared/mermaidDiagramRepairs';

const GREEK_QUESTION_MARK = ';';

describe('sankey rows with commas in a name', () => {
	it('quotes both names when a thousands separator split the row', () => {
		const source = 'sankey-beta\nAll 5,330 slots (TRIALS.jsonl),scored 2,581,2581';
		expect(normalizeMermaidSource(source)).toBe(
			'sankey-beta\n"All 5,330 slots (TRIALS.jsonl)","scored 2,581",2581'
		);
	});

	it('repairs every row of the reported diagram and keeps short rows as written', () => {
		const source = [
			'sankey-beta',
			'All 5,330 slots,scored 2,581,2581',
			'All 5,330 slots,blocked 892,892',
			'All 5,330 slots,refusal 42,42',
		].join('\n');
		expect(normalizeMermaidSource(source).split('\n').slice(1)).toEqual([
			'"All 5,330 slots","scored 2,581",2581',
			'"All 5,330 slots","blocked 892",892',
			'"All 5,330 slots","refusal 42",42',
		]);
	});

	it('breaks a tie with a node name another row already uses', () => {
		// `a,b` could split after `a` or after `b`; `Total` names the source elsewhere.
		const source = 'sankey-beta\nTotal,x,5\nTotal,a,b,7';
		expect(normalizeMermaidSource(source)).toBe('sankey-beta\nTotal,x,5\n"Total","a,b",7');
	});

	it('leaves a row it cannot split unambiguously, and every valid row, alone', () => {
		const ambiguous = 'sankey-beta\na,b,c,7';
		expect(normalizeMermaidSource(ambiguous)).toBe(ambiguous);

		const valid = 'sankey-beta\nA,B,10\n"C, Inc",D,4';
		expect(normalizeMermaidSource(valid)).toBe(valid);
	});

	it('leaves a row the author already quoted, and reads the plain `sankey` keyword', () => {
		expect(normalizeMermaidSource('sankey-beta\nthe "big" 1,000,b,3')).toBe(
			'sankey-beta\nthe "big" 1,000,b,3'
		);
		expect(normalizeMermaidSource('sankey\nbig 1,000,b,3')).toBe('sankey\n"big 1,000","b",3');
	});
});

describe('sequenceDiagram semicolons in text', () => {
	it('swaps a ; inside message and note text for a lookalike the lexer reads as text', () => {
		const source = [
			'sequenceDiagram',
			'  C->>M: terminalClaim (on mount; live chunks held back)',
			'  Note over S,R: revise; at the limit, escalate',
			'  alt rejected; twice',
			'  end',
		].join('\n');
		const lines = normalizeMermaidSource(source).split('\n');
		expect(lines[1]).toBe(
			`  C->>M: terminalClaim (on mount${GREEK_QUESTION_MARK} live chunks held back)`
		);
		expect(lines[2]).toBe(`  Note over S,R: revise${GREEK_QUESTION_MARK} at the limit, escalate`);
		expect(lines[3]).toBe(`  alt rejected${GREEK_QUESTION_MARK} twice`);
	});

	it('keeps a ; that separates two statements, a trailing ;, and an entity code', () => {
		const source = [
			'sequenceDiagram',
			'  A->>B: hi; B->>A: yo',
			'  A->>B: done;',
			'  A->>B: heart #9829; ok',
			'  Note over A: x; Note over B: y',
		].join('\n');
		expect(normalizeMermaidSource(source)).toBe(source);
	});
});

describe('quadrantChart point names', () => {
	it('quotes a point name the unquoted form cannot carry', () => {
		const source = 'quadrantChart\n  Vibe Kanban (dead): [0.7, 0.2]';
		expect(normalizeMermaidSource(source)).toBe(
			'quadrantChart\n  "Vibe Kanban (dead)": [0.7, 0.2]'
		);
	});

	it('keeps a class suffix and styling after a quoted name', () => {
		expect(normalizeMermaidSource('quadrantChart\n  A (x):::hot: [0.1, 0.2] radius: 9')).toBe(
			'quadrantChart\n  "A (x)":::hot: [0.1, 0.2] radius: 9'
		);
	});

	it('leaves plain names, quoted names, and keyword lines alone', () => {
		const source = [
			'quadrantChart',
			'  title Where (it) sits',
			'  x-axis Low --> High',
			'  quadrant-1 Contested, here',
			'  AT&T, Inc.: [0.3, 0.6]',
			'  "Already (quoted)": [0.5, 0.5]',
		].join('\n');
		expect(normalizeMermaidSource(source)).toBe(source);
	});
});

describe('erDiagram keyword labels', () => {
	it('quotes a relationship label that is a cardinality keyword', () => {
		const source = 'erDiagram\n  NODE ||--o{ EDGE : to\n  NODE ||--o{ EDGE : many';
		expect(normalizeMermaidSource(source)).toBe(
			'erDiagram\n  NODE ||--o{ EDGE : "to"\n  NODE ||--o{ EDGE : "many"'
		);
	});

	it('leaves ordinary and quoted labels alone', () => {
		const source = 'erDiagram\n  NODE ||--o{ EDGE : from\n  NODE ||--o{ FINDING : "attached to"';
		expect(normalizeMermaidSource(source)).toBe(source);
	});
});

describe('flowchart style statements joined with ;', () => {
	it('puts each joined style statement on its own line', () => {
		const source = [
			'flowchart LR',
			'  A:::g --> B:::r',
			'  classDef g fill:#1f6f3f,color:#fff; classDef r fill:#8b1e1e,color:#fff; style A stroke:#000',
		].join('\n');
		expect(normalizeMermaidSource(source).split('\n').slice(2)).toEqual([
			'  classDef g fill:#1f6f3f,color:#fff',
			'  classDef r fill:#8b1e1e,color:#fff',
			'  style A stroke:#000',
		]);
	});

	it('leaves a single statement with a trailing ; alone', () => {
		const source = 'flowchart LR\n  A --> B\n  classDef g fill:#1f6f3f,color:#fff;';
		expect(normalizeMermaidSource(source)).toBe(source);
	});
});

describe('flowchart keyword node ids', () => {
	it('renames a keyword id everywhere it is an id and keeps its shaped label', () => {
		const source = [
			'flowchart LR',
			'  call["callModelServed()"]',
			'  ui --> call --> OR',
			'  style call fill:#f00',
		].join('\n');
		expect(normalizeMermaidSource(source)).toBe(
			[
				'flowchart LR',
				'  call_["callModelServed()"]',
				'  ui --> call_ --> OR',
				'  style call_ fill:#f00',
			].join('\n')
		);
	});

	it('labels a bare keyword node with its own word, once', () => {
		expect(normalizeMermaidSource('flowchart LR\n  A --> end\n  end --> B')).toBe(
			'flowchart LR\n  A --> end_["end"]\n  end_ --> B'
		);
	});

	it('leaves keyword text in labels and the statements keywords open alone', () => {
		const source = [
			'flowchart LR',
			'  subgraph S["call graph"]',
			'    A["style class end"] -->|call it| B',
			'    A -. click .-> B',
			'    A -- end of run --> B',
			'  end',
			'  click A call notify()',
			'  classDef call fill:#f00',
			'  class A call',
			'  linkStyle 0 interpolate basis',
			'  on-call --> recall',
		].join('\n');
		expect(normalizeMermaidSource(source)).toBe(source);
	});

	it('picks a free name when the renamed id is taken', () => {
		expect(normalizeMermaidSource('flowchart LR\n  call_ --> call')).toBe(
			'flowchart LR\n  call_ --> call__["call"]'
		);
	});
});

describe('linkStyle index recovery', () => {
	it('recognizes the error mermaid throws for an index with no link', () => {
		expect(isLinkStyleIndexError("Cannot set properties of undefined (setting 'style')")).toBe(
			true
		);
		expect(isLinkStyleIndexError('Parse error on line 2')).toBe(false);
	});

	it('finds the highest index across lists and statements', () => {
		expect(
			highestLinkStyleIndex('flowchart LR\nlinkStyle 0,7 stroke:#f00\nlinkStyle 3 stroke:#0f0')
		).toBe(7);
		expect(highestLinkStyleIndex('flowchart LR\nlinkStyle default stroke:#f00')).toBeNull();
	});

	it('drops one index, and a statement left with none', () => {
		const source =
			'flowchart LR\nlinkStyle 0,7 stroke:#f00\nlinkStyle 7 stroke:#0f0\nlinkStyle default x';
		expect(withoutLinkStyleIndex(source, 7)).toBe(
			'flowchart LR\nlinkStyle 0 stroke:#f00\nlinkStyle default x'
		);
	});

	it('reads an index list written with spaces after the commas', () => {
		expect(highestLinkStyleIndex('flowchart LR\nlinkStyle 0, 7 stroke:#f00')).toBe(7);
		expect(withoutLinkStyleIndex('flowchart LR\nlinkStyle 0, 7 stroke:#f00', 7)).toBe(
			'flowchart LR\nlinkStyle 0 stroke:#f00'
		);
	});
});

describe('prepareMermaidSource', () => {
	const styleError = new Error("Cannot set properties of undefined (setting 'style')");

	it('returns the normalized source when it parses', async () => {
		const parse = vi.fn(async () => true);
		const source = 'sankey-beta\na 1,000,b,3';
		await expect(prepareMermaidSource(source, parse)).resolves.toBe(normalizeMermaidSource(source));
		expect(parse).toHaveBeenCalledTimes(1);
	});

	it('drops linkStyle indexes from the top until the diagram parses', async () => {
		const source = 'flowchart LR\nA-->B\nB-->C\nlinkStyle 0 stroke:#f00\nlinkStyle 4,6 stroke:#00f';
		// Two links (0, 1): any index above 1 throws, as mermaid's db does.
		const parse = vi.fn(async (text: string) => {
			if (highestLinkStyleIndex(text) !== null && highestLinkStyleIndex(text)! > 1)
				throw styleError;
			return true;
		});
		await expect(prepareMermaidSource(source, parse)).resolves.toBe(
			'flowchart LR\nA-->B\nB-->C\nlinkStyle 0 stroke:#f00'
		);
		expect(parse).toHaveBeenCalledTimes(3);
	});

	it('rejects with the original error for anything else', async () => {
		const syntax = new Error('Parse error on line 2');
		const parse = vi.fn(async () => {
			throw syntax;
		});
		await expect(prepareMermaidSource('flowchart LR\nA-->', parse)).rejects.toBe(syntax);
		expect(parse).toHaveBeenCalledTimes(1);
	});

	it('rejects with the original error when dropping indexes runs out', async () => {
		const parse = vi.fn(async () => {
			throw styleError;
		});
		await expect(
			prepareMermaidSource('flowchart LR\nA-->B\nlinkStyle 3 stroke:#f00', parse)
		).rejects.toBe(styleError);
		expect(parse).toHaveBeenCalledTimes(2);
	});
});
