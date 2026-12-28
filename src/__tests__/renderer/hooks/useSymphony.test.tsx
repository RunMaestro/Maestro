/**
 * The Symphony handlers answer a failure with `success: false`; they never reject. A hook that only
 * looks for the data shows an empty list instead of the reason.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useSymphony } from '../../../renderer/hooks/symphony/useSymphony';
import { logger } from '../../../renderer/utils/logger';

describe('useSymphony, when GitHub cannot be reached', () => {
	beforeEach(() => vi.restoreAllMocks());

	it('says why the registry did not load', async () => {
		vi.mocked(window.maestro.symphony.getRegistry).mockResolvedValue({
			success: false,
			error: 'rate limited',
		});
		const { result } = renderHook(() => useSymphony());
		await waitFor(() => expect(result.current.error).toBe('rate limited'), { interval: 5 });
		expect(result.current.isLoading).toBe(false);
	});

	it('logs why the issues of a repository did not load', async () => {
		vi.mocked(window.maestro.symphony.getIssues).mockResolvedValue({
			success: false,
			error: 'rate limited',
		});
		const logged = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
		const { result } = renderHook(() => useSymphony());
		await act(() => result.current.selectRepository({ slug: 'owner/repo' } as never));
		expect(logged).toHaveBeenCalledWith(
			'Failed to fetch issues:',
			undefined,
			expect.objectContaining({ message: 'rate limited' })
		);
		expect(result.current.isLoadingIssues).toBe(false);
	});
});
