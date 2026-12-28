import { afterEach, describe, expect, it, vi } from 'vitest';
import { offscreenRowStyle } from '../../../../renderer/components/TerminalOutput/components/LogItem';

describe('offscreenRowStyle', () => {
	afterEach(() => vi.restoreAllMocks());

	it('leaves rows at their real height on WebKit, which does not correct for late growth', () => {
		vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
			'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1'
		);
		expect(offscreenRowStyle(120)).toBeUndefined();
	});

	it('skips offscreen rows on Chromium', () => {
		vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
			'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Electron/39.0.0 Safari/537.36'
		);
		expect(offscreenRowStyle(120)).toEqual({
			contentVisibility: 'auto',
			containIntrinsicSize: 'auto 120px',
		});
	});
});
