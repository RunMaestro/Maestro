/**
 * The Next Unread registry the voice Operator reaches through.
 *
 * App owns the walk (it needs the Left Bar's order); the Operator only asks.
 * The contract worth pinning: with no App registered the answer is an honest
 * "did not jump", never a throw and never a claimed landing.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { goToUnread, registerGoToUnread } from '../../../renderer/services/unreadNavigation';

afterEach(() => registerGoToUnread(null));

describe('goToUnread', () => {
	it('reports no jump when nothing is registered', () => {
		expect(goToUnread('next')).toEqual({ jumped: false });
	});

	it('passes the direction to the registered walk and returns where it landed', () => {
		const walk = vi.fn(() => ({ jumped: true as const, agentSessionId: 'a-1', tabId: 't-1' }));
		registerGoToUnread(walk);
		expect(goToUnread('previous')).toEqual({ jumped: true, agentSessionId: 'a-1', tabId: 't-1' });
		expect(walk).toHaveBeenCalledWith('previous');
	});

	it('stops answering once the walk is unregistered', () => {
		registerGoToUnread(() => ({ jumped: true, agentSessionId: 'a-1' }));
		registerGoToUnread(null);
		expect(goToUnread('next')).toEqual({ jumped: false });
	});
});
