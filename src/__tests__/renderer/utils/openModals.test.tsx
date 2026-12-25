/**
 * Which modal is on top, by surface. jsdom lays nothing out, so every element
 * gets a box here; what is painted over what is proven in the running app.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { markModals, modalRaisedSince, readOpenModal } from '../../../renderer/utils/openModals';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { resetStore } from '../../helpers/resetStores';

const BOX = { left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300, x: 0, y: 0 };

beforeEach(() => {
	vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(BOX as DOMRect);
});

afterEach(() => {
	document.body.innerHTML = '';
	resetStore(useModalStore);
	vi.restoreAllMocks();
});

const SETTINGS = `
	<div role="dialog" aria-label="Settings"><div data-modal-resize-key="settings">
		<nav role="tablist">
			<button role="tab" aria-selected="false">General</button>
			<button role="tab" aria-selected="true">Models</button>
			<div role="tablist"><button role="tab" aria-selected="true">Library</button></div>
		</nav>
	</div></div>`;

describe('readOpenModal', () => {
	it('is null when none is open, and when the only one is parked', () => {
		expect(readOpenModal()).toBeNull();
		document.body.innerHTML = `<div aria-hidden="true">${SETTINGS}</div>`;
		expect(readOpenModal()).toBeNull();
	});

	it('names the surface, its tabs, the one showing, and the tabs inside that', () => {
		document.body.innerHTML = SETTINGS;
		expect(readOpenModal()).toMatchObject({
			surface: 'settings',
			label: 'Settings',
			tab: { id: 'models', label: 'Models' },
			tabs: [{ id: 'general' }, { id: 'models', selected: true }],
			subTabs: [{ label: 'Library', selected: true }],
			under: [],
		});
	});

	it('puts a dialog raised by a modal over it, and says it is no surface', () => {
		document.body.innerHTML = `${SETTINGS}<div role="dialog" aria-label="Discard changes?"></div>`;
		expect(readOpenModal()).toMatchObject({
			surface: null,
			label: 'Discard changes?',
			tab: null,
			tabs: [],
			under: [{ surface: 'settings', label: 'Settings' }],
		});
	});

	it('tells Add Hosted Agent from New Agent, which draw the same dialog', () => {
		document.body.innerHTML =
			'<div role="dialog" aria-label="New" data-modal-id="new-agent"></div>';
		expect(readOpenModal()?.surface).toBeNull();
		useModalStore
			.getState()
			.openModal('newInstance', { duplicatingSessionId: null, presetSource: 'host' });
		expect(readOpenModal()?.surface).toBe('add-hosted-agent');
	});
});

describe('modalRaisedSince', () => {
	it('is a dialog drawn over the ones that were there, not a close or a swap', () => {
		document.body.innerHTML = SETTINGS;
		const mark = markModals();
		expect(modalRaisedSince(mark)).toBe(false);
		document.body.insertAdjacentHTML('beforeend', '<div role="dialog" aria-label="Sure?"></div>');
		expect(modalRaisedSince(mark)).toBe(true);
		document.body.firstElementChild?.remove();
		expect(modalRaisedSince(mark)).toBe(false);
	});
});
