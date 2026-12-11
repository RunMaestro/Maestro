/**
 * Direct unit test for the real PrismHighlightedCodeImpl component.
 *
 * `src/__tests__/setup.ts` stubs `PrismHighlightedCodeImpl` globally so unrelated
 * jsdom suites do not stall on dynamic `refractor/all` transforms. This file
 * explicitly unmocks it to keep the real Prism renderer under test coverage.
 */

import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';

vi.unmock('../../../../renderer/components/Markdown/components/PrismHighlightedCodeImpl');

import { PrismHighlightedCodeImpl } from '../../../../renderer/components/Markdown/components/PrismHighlightedCodeImpl';

describe('PrismHighlightedCodeImpl', () => {
	it('renders highlighted code with source-line metadata and copy button', () => {
		const { container } = render(
			<PrismHighlightedCodeImpl
				code={'const answer = 42;\n'}
				language="typescript"
				theme={mockTheme}
				sourceLine={12}
			/>
		);

		const wrapper = container.querySelector('[data-source-line="12"]');
		expect(wrapper).not.toBeNull();
		expect(container.textContent).toContain('const');
		expect(container.textContent).toContain('42');
		expect(container.querySelector('button[title="Copy code"]')).not.toBeNull();
	});

	it('highlights dataview fences via registered custom Prism grammar', () => {
		const { container } = render(
			<PrismHighlightedCodeImpl
				code={'LIST FROM "People" WHERE active = true'}
				language="dataview"
				theme={mockTheme}
			/>
		);

		expect(container.textContent).toContain('LIST');
		expect(container.textContent).toContain('"People"');
	});
});
