/**
 * Regression: scrolling a plugin's details pane (A Cappella's long Settings
 * body) jumped back to the top whenever the extensions list refreshed. The
 * scroll-reset effect was keyed on the re-resolved tile OBJECT, which gets a
 * new identity on every refresh; it must fire only when a different tile opens.
 */

import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockTheme } from '../../../../helpers/mockTheme';
import { LayerStackProvider } from '../../../../../renderer/contexts/LayerStackContext';

let extensionsList: Array<{ key: string; id: string; name: string; flag?: string }> = [];

vi.mock('../../../../../renderer/components/Settings/Extensions/useExtensions', () => ({
	useExtensions: () => ({
		extensions: extensionsList,
		contributions: [],
		pluginsSubsystemEnabled: true,
		busyId: null,
		toggleBuiltin: vi.fn(),
		pendingEnable: null,
		confirmPendingEnable: vi.fn(),
		cancelPendingEnable: vi.fn(),
		enablePluginsSubsystem: vi.fn(),
		installPlugin: vi.fn(),
		updatePlugin: vi.fn(),
		uninstallPlugin: vi.fn(),
		revokePlugin: vi.fn(),
		getGrants: vi.fn(),
	}),
}));

vi.mock('../../../../../renderer/components/Settings/Extensions/ExtensionDetails', () => ({
	ExtensionDetails: () => <div data-testid="details" />,
}));

import { ExtensionsView } from '../../../../../renderer/components/Settings/Extensions/ExtensionsView';

function tiles() {
	return [
		{ key: 'builtin:aCappella', id: 'aCappella', name: 'A Cappella', flag: 'aCappella' },
		{ key: 'builtin:maestroCue', id: 'maestroCue', name: 'Maestro Cue', flag: 'maestroCue' },
	];
}

function view(flag: 'aCappella' | 'maestroCue') {
	return (
		<LayerStackProvider>
			<ExtensionsView
				theme={mockTheme}
				tileRequest={{ extensionKey: `builtin:${flag}` }}
				settingsBodies={{}}
			/>
		</LayerStackProvider>
	);
}

describe('ExtensionsView details scroll', () => {
	afterEach(() => cleanup());

	it('keeps the scroll position when the list refreshes, and resets it on a new tile', () => {
		const scroller = document.createElement('div');
		scroller.setAttribute('data-settings-scroll', '');
		document.body.appendChild(scroller);

		extensionsList = tiles();
		const { rerender } = render(view('aCappella'), { container: scroller });

		scroller.scrollTop = 400;
		// A refresh: same tiles, fresh objects.
		extensionsList = tiles();
		rerender(view('aCappella'));
		expect(scroller.scrollTop).toBe(400);

		rerender(view('maestroCue'));
		expect(scroller.scrollTop).toBe(0);

		scroller.remove();
	});
});
