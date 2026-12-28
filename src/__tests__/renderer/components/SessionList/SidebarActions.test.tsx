/**
 * Tests for the Left Bar footer: New Agent and Feedback step down together from
 * icon and label, to label, to icon as the row runs out of space.
 *
 * jsdom has no layout, so the measured row's widths are stubbed: the row
 * "wants" 10px per character plus 20px per icon, and "has" `available`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import { SidebarActions } from '../../../../renderer/components/SessionList/SidebarActions';
import { mockTheme } from '../../../helpers/mockTheme';

const LABELS_WANT = 'New AgentFeedback'.length * 10;
const BOTH_WANT = LABELS_WANT + 2 * 20;

let available = 0;
let scale = 1;
let observers: Array<() => void> = [];

class FakeResizeObserver {
	private fire: () => void;
	constructor(callback: () => void) {
		this.fire = () => callback();
	}
	observe() {
		observers.push(this.fire);
	}
	disconnect() {
		observers = observers.filter((fire) => fire !== this.fire);
	}
}

const originalResizeObserver = globalThis.ResizeObserver;

function isMeasuredRow(el: HTMLElement) {
	return el.hasAttribute('data-labels-fit');
}

beforeEach(() => {
	observers = [];
	scale = 1;
	globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
	vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (
		this: HTMLElement
	) {
		if (!isMeasuredRow(this)) return 0;
		const icons = this.querySelectorAll('svg').length;
		return ((this.textContent ?? '').length * 10 + icons * 20) * scale;
	});
	vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
		this: HTMLElement
	) {
		return isMeasuredRow(this) ? available : 0;
	});
});

afterEach(() => {
	globalThis.ResizeObserver = originalResizeObserver;
	document.documentElement.style.fontSize = '';
	vi.restoreAllMocks();
});

function resizeTo(width: number) {
	available = width;
	act(() => {
		[...observers].forEach((fire) => fire());
	});
}

function renderFooter() {
	const addNewSession = vi.fn();
	const openFeedback = vi.fn();
	render(
		<SidebarActions
			theme={mockTheme}
			leftSidebarOpen={true}
			hasNoSessions={false}
			shortcuts={{}}
			showUnreadAgentsOnly={false}
			hasUnreadAgents={false}
			addNewSession={addNewSession}
			openFeedback={openFeedback}
			toggleShowUnreadAgentsOnly={vi.fn()}
		/>
	);
	return { addNewSession, openFeedback };
}

describe('SidebarActions', () => {
	it('shows icons and labels when everything fits', () => {
		available = BOTH_WANT;
		renderFooter();

		for (const name of ['New Agent', 'Feedback']) {
			expect(screen.getByText(name)).toBeInTheDocument();
			expect(screen.getByRole('button', { name }).querySelector('svg')).not.toBeNull();
		}
	});

	it('drops the icons before the labels', () => {
		available = BOTH_WANT - 1;
		renderFooter();

		for (const name of ['New Agent', 'Feedback']) {
			expect(screen.getByText(name)).toBeInTheDocument();
			expect(screen.getByRole('button', { name }).querySelector('svg')).toBeNull();
		}
	});

	it('turns both buttons into named, working icons when the pair does not fit', () => {
		available = LABELS_WANT - 1;
		const { addNewSession, openFeedback } = renderFooter();

		expect(screen.queryByText('New Agent')).not.toBeInTheDocument();
		expect(screen.queryByText('Feedback')).not.toBeInTheDocument();

		const newAgent = screen.getByRole('button', { name: 'New Agent' });
		const feedback = screen.getByRole('button', { name: 'Feedback' });
		expect(newAgent.querySelector('svg')).not.toBeNull();
		expect(feedback.querySelector('svg')).not.toBeNull();

		fireEvent.click(newAgent);
		fireEvent.click(feedback);
		expect(addNewSession).toHaveBeenCalledTimes(1);
		expect(openFeedback).toHaveBeenCalledTimes(1);
	});

	it('brings both labels back once there is room again', () => {
		available = LABELS_WANT - 1;
		renderFooter();

		resizeTo(LABELS_WANT);
		expect(screen.getByText('New Agent')).toBeInTheDocument();
		expect(screen.getByText('Feedback')).toBeInTheDocument();

		resizeTo(BOTH_WANT);
		expect(screen.getByRole('button', { name: 'New Agent' }).querySelector('svg')).not.toBeNull();
	});

	it('brings the labels back when a smaller font makes them fit', () => {
		available = LABELS_WANT;
		scale = 1.25;
		document.documentElement.style.fontSize = '20px';
		renderFooter();
		expect(screen.queryByText('New Agent')).not.toBeInTheDocument();

		scale = 1;
		document.documentElement.style.fontSize = '16px';
		resizeTo(LABELS_WANT);
		expect(screen.getByText('New Agent')).toBeInTheDocument();
		expect(screen.getByText('Feedback')).toBeInTheDocument();
	});
});
