/**
 * Tests for sidePanelWidth.
 *
 * A side panel width is a fact about one screen. A web-desktop client used to
 * share the desktop's stored pair, so resizing a panel on a tablet resized it on
 * the desktop and the desktop's width came back on the tablet.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
	persistSidePanelWidth,
	readPersistedSidePanelWidth,
	webSidePanelWidthStorageKey,
	SIDE_PANEL_WIDTH_CSS_VAR,
} from '../../../renderer/utils/sidePanelWidth';
import { isWebDesktop } from '../../../renderer/utils/runtimeContext';
import { installLocalStorageMock } from '../../helpers/mockLocalStorage';
import fs from 'node:fs';
import path from 'node:path';

vi.mock('../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: vi.fn(() => false),
	isElectronDesktop: vi.fn(() => true),
}));

const asWebDesktop = (value: boolean) => vi.mocked(isWebDesktop).mockReturnValue(value);

describe('sidePanelWidth', () => {
	let set: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		installLocalStorageMock();
		asWebDesktop(false);
		set = vi.fn().mockResolvedValue(true);
		(window as unknown as { maestro: unknown }).maestro = { settings: { set } };
	});

	describe('on the desktop', () => {
		it('writes the shared setting and nothing to localStorage', () => {
			persistSidePanelWidth('rightPanelWidth', 420);
			expect(set).toHaveBeenCalledWith('rightPanelWidth', 420);
			expect(localStorage.getItem(webSidePanelWidthStorageKey('rightPanelWidth'))).toBeNull();
		});

		it('reads the shared value, ignoring any web-desktop leftover', () => {
			localStorage.setItem(webSidePanelWidthStorageKey('leftSidebarWidth'), '300');
			expect(readPersistedSidePanelWidth('leftSidebarWidth', 480)).toBe(480);
		});

		it('has no width when the shared value is missing or not a number', () => {
			expect(readPersistedSidePanelWidth('leftSidebarWidth', undefined)).toBeUndefined();
			expect(readPersistedSidePanelWidth('leftSidebarWidth', '480')).toBeUndefined();
			expect(readPersistedSidePanelWidth('leftSidebarWidth', Number.NaN)).toBeUndefined();
		});
	});

	describe('in web-desktop', () => {
		beforeEach(() => asWebDesktop(true));

		it('keeps the width in this browser and never writes the shared setting', () => {
			persistSidePanelWidth('rightPanelWidth', 420);
			expect(set).not.toHaveBeenCalled();
			expect(localStorage.getItem(webSidePanelWidthStorageKey('rightPanelWidth'))).toBe('420');
		});

		it('reads its own width, ignoring the desktop value', () => {
			persistSidePanelWidth('leftSidebarWidth', 300);
			expect(readPersistedSidePanelWidth('leftSidebarWidth', 600)).toBe(300);
		});

		it('has no width on a first visit, so the desktop value never seeds it', () => {
			expect(readPersistedSidePanelWidth('rightPanelWidth', 760)).toBeUndefined();
		});

		it('keeps the two panels apart', () => {
			persistSidePanelWidth('leftSidebarWidth', 300);
			expect(readPersistedSidePanelWidth('rightPanelWidth', 760)).toBeUndefined();
		});

		it('ignores a stored value that is not a positive number', () => {
			for (const bad of ['', 'wide', '0', '-40', 'NaN']) {
				localStorage.setItem(webSidePanelWidthStorageKey('rightPanelWidth'), bad);
				expect(readPersistedSidePanelWidth('rightPanelWidth', 760)).toBeUndefined();
			}
		});
	});

	describe('the drawer stylesheet', () => {
		// The drawer rule and the components agree on the variable by name only.
		// Normalized to LF: a Windows checkout carries CRLF, and the grip lookup
		// below searches for a literal `\n`.
		const css = fs
			.readFileSync(path.resolve(__dirname, '../../../renderer/index.css'), 'utf8')
			.replace(/\r\n/g, '\n');

		it('sizes a tablet-width web drawer from the published variable, capped at 85vw', () => {
			expect(css).toContain(
				`width: min(85vw, var(${SIDE_PANEL_WIDTH_CSS_VAR}, 320px)) !important;`
			);
		});

		it('scopes that rule to web-desktop at sm, for both panels', () => {
			const rule = css.slice(0, css.indexOf(`var(${SIDE_PANEL_WIDTH_CSS_VAR}, 320px)`));
			const selector = rule.slice(rule.lastIndexOf('*/') + 2);
			expect(selector).toContain(
				"html[data-runtime='web-desktop'][data-bp='sm'] [data-panel='right']"
			);
			expect(selector).toContain(
				"[data-panel='left'][data-collapsed='false'][data-hidden='false']"
			);
			expect(selector).not.toContain("[data-bp='xs']");
		});

		it('sizes the Right Bar drawer above sm from the published variable, in every runtime', () => {
			// md and compact lg (data-right-drawer) used to stay pinned at 340px: the
			// grip showed, the drag was saved, and the drawer never moved.
			const decl = `width: min(85vw, var(${SIDE_PANEL_WIDTH_CSS_VAR}, 340px)) !important;`;
			const at = css.indexOf(decl);
			expect(at).toBeGreaterThan(-1);
			const rule = css.slice(0, at);
			const selector = rule.slice(rule.lastIndexOf('*/') + 2);
			expect(selector).toContain(
				":root[data-right-drawer='true']:not([data-bp='xs'], [data-bp='sm']) [data-panel='right']"
			);
			expect(selector).not.toContain('data-runtime');
			expect(selector).not.toContain("[data-panel='left']");
			// It must come after the base drawer rule it overrides (same specificity).
			expect(at).toBeGreaterThan(css.indexOf('width: min(85vw, 340px) !important;'));
		});

		it('hides the grip on every drawer whose width is pinned, and only those', () => {
			const end = css.indexOf('.resize-handle {\n\tdisplay: none;');
			expect(end).toBeGreaterThan(-1);
			const selector = css.slice(css.lastIndexOf('*/', end) + 2, end);
			expect(selector).toContain(":root[data-bp='xs'] [data-panel='right']");
			expect(selector).toContain(
				":root[data-bp='sm']:not([data-runtime='web-desktop']) [data-panel='right']"
			);
			// Web-desktop at sm is the drawer that resizes: its grip stays.
			expect(selector).not.toMatch(/\[data-bp='sm'\] \[data-panel/);
			// The md / compact-lg Right Bar drawer resizes, so its grip stays too.
			expect(selector).not.toContain('data-right-drawer');
			expect(selector).not.toContain("[data-bp='md']");
		});
	});
});
