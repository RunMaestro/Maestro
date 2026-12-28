/** The kit goes in ahead of the author's page, whatever shape the page has. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ protocol: {}, session: {}, app: {}, BrowserWindow: {} }));

import { composeAgentModalDocument } from '../../../main/agent-modals/html-kit';

const KIT_MARK = "Object.defineProperty(globalThis, 'maestro'";

describe('composeAgentModalDocument', () => {
	it('wraps a fragment in a document', () => {
		const page = composeAgentModalDocument('<p>Hi</p>');
		expect(page).toMatch(/^<!doctype html>/i);
		expect(page.indexOf(KIT_MARK)).toBeLessThan(page.indexOf('<p>Hi</p>'));
	});

	it('puts the kit before the styles of a whole page, so the page wins', () => {
		const page = composeAgentModalDocument(
			'<!doctype html><html><head><style>.mine{}</style></head><body></body></html>'
		);
		expect(page.match(/<html/gi)).toHaveLength(1);
		expect(page.indexOf(KIT_MARK)).toBeGreaterThan(-1);
		expect(page.indexOf(KIT_MARK)).toBeLessThan(page.indexOf('.mine{}'));
	});

	it('ships a script that parses', () => {
		const script = /<script>([\s\S]*?)<\/script>/.exec(composeAgentModalDocument(''))?.[1];
		expect(() => new Function(script ?? '(')).not.toThrow();
	});
});
