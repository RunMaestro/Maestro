import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { StableLinkDetails } from '../../../../renderer/components/RemoteControl/StableLinkDetails';
import type { StableLinkSummary } from '../../../../shared/stableLink';
import { useCenterFlashStore } from '../../../../renderer/stores/centerFlashStore';
import { mockTheme } from '../../../helpers/mockTheme';
import { resetStore } from '../../../helpers/resetStores';

vi.mock('../../../../renderer/utils/clipboard', () => ({
	safeClipboardWrite: vi.fn().mockResolvedValue(true),
}));

const LINK: StableLinkSummary = {
	url: 'https://runmaestro.ai/r/3f2a-slug#secret-token',
	slug: '3f2a-slug',
	blocker: null,
	lastPublish: null,
	addressPending: false,
};

function renderDetails(overrides: Partial<Parameters<typeof StableLinkDetails>[0]> = {}) {
	const props = {
		theme: mockTheme,
		stableLink: LINK,
		changeStableLink: vi.fn().mockResolvedValue(null),
		...overrides,
	};
	render(<StableLinkDetails {...props} />);
	return props;
}

describe('StableLinkDetails', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetStore(useCenterFlashStore);
	});

	it('shows the link without the access token, and copies it whole', async () => {
		const { safeClipboardWrite } = await import('../../../../renderer/utils/clipboard');
		renderDetails();

		expect(screen.getByText('runmaestro.ai/r/3f2a-slug')).toBeInTheDocument();
		expect(screen.queryByText(/secret-token/)).not.toBeInTheDocument();

		fireEvent.click(screen.getByRole('button', { name: 'Copy stable link' }));
		expect(safeClipboardWrite).toHaveBeenCalledWith(LINK.url);
		await waitFor(() =>
			expect(useCenterFlashStore.getState().active?.message).toBe('Stable link copied')
		);
	});

	it('asks before replacing the link, since the old one stops working', async () => {
		const { changeStableLink } = renderDetails();

		fireEvent.click(screen.getByRole('button', { name: 'New link' }));
		expect(changeStableLink).not.toHaveBeenCalled();
		expect(screen.getByText('The old link stops working.')).toBeInTheDocument();

		fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
		await waitFor(() => expect(changeStableLink).toHaveBeenCalledWith('rotate'));
	});

	it('shows the error a change returns', async () => {
		renderDetails({ changeStableLink: vi.fn().mockResolvedValue('Could not reach runmaestro.ai') });
		fireEvent.click(screen.getByRole('button', { name: 'New link' }));
		fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
		expect(await screen.findByText('Could not reach runmaestro.ai')).toBeInTheDocument();
	});

	it.each([
		[null, /updated when the tunnel connects/],
		[
			{ ok: true, origin: 'https://a.trycloudflare.com', at: 1, error: null },
			/forwards to this Maestro/,
		],
		[{ ok: true, origin: null, at: 1, error: null }, /shows "offline"/],
		[{ ok: false, origin: null, at: 1, error: 'runmaestro.ai answered 500.' }, /answered 500/],
	])('reports the relay state %#', (lastPublish, text) => {
		renderDetails({ stableLink: { ...LINK, lastPublish } });
		expect(screen.getByText(text)).toBeInTheDocument();
	});

	it('says the address is still starting instead of "offline"', () => {
		renderDetails({
			stableLink: {
				...LINK,
				addressPending: true,
				lastPublish: { ok: true, origin: null, at: 1, error: null },
			},
		});
		expect(screen.getByText(/few minutes to make the new address work/)).toBeInTheDocument();
		expect(screen.queryByText(/shows "offline"/)).not.toBeInTheDocument();
	});

	it('warns when the link will not survive a restart', () => {
		renderDetails({ stableLink: { ...LINK, blocker: 'persistent-link-off' } });
		expect(screen.getByText(/Turn on Persistent Web Link/)).toBeInTheDocument();
	});

	it('explains how to put the link on a Home Screen', () => {
		renderDetails();
		expect(screen.getByText(/Add to Home Screen/)).toBeInTheDocument();
	});
});
