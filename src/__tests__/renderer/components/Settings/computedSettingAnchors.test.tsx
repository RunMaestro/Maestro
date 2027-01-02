/**
 * Controls drawn from a list compute their `data-setting-id`, so the source scan
 * in searchableSettings.test.ts cannot see it. These render the sections and
 * check that each entry a search offers has a control to land on.
 */
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import {
	FONT_SURFACE_SETTING_IDS,
	HEADING_SETTING_IDS,
	TOOLBAR_BUTTON_SETTING_IDS,
} from '../../../../renderer/components/Settings/searchableSettingsDisplay';
import { THROUGHPUT_GAUGE_SETTING_IDS } from '../../../../renderer/components/Settings/searchableSettingsEncore';
import { findSettingsSection } from '../../../../renderer/components/Settings/settingsSections';
import { mockTheme } from '../../../helpers/mockTheme';

describe('computed setting anchors', () => {
	it.each([
		['fonts', FONT_SURFACE_SETTING_IDS],
		['headings', HEADING_SETTING_IDS],
		['toolbar buttons', TOOLBAR_BUTTON_SETTING_IDS],
		['throughput gauge', THROUGHPUT_GAUGE_SETTING_IDS],
	])('renders one control per %s entry', (_name, ids) => {
		const { Component } = findSettingsSection(ids[0])!;
		const { container } = render(<Component theme={mockTheme} isOpen />);
		for (const id of ids) {
			expect(container.querySelectorAll(`[data-setting-id="${id}"]`), id).toHaveLength(1);
		}
	});
});
