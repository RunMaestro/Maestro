/**
 * Tests for AboutTab - the large-format informational About panel.
 *
 * Verifies the wordmark, tagline, version, origin caption, the link pills
 * (website, Discord, docs, privacy), and that the Texas flag (rendered via the shared MaestroFlags
 * component) links to the San Jac Saloon.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { Theme } from '../../../../../renderer/types';
import { AboutTab } from '../../../../../renderer/components/Settings/tabs/AboutTab';

vi.mock('../../../../../renderer/utils/openUrl', () => ({
	openInSystemBrowser: vi.fn(),
	openUrl: vi.fn(),
}));

vi.mock('../../../../../renderer/utils/launchFromSettings', () => ({
	launchFromSettings: vi.fn((open: () => void) => open()),
}));

import { openInSystemBrowser, openUrl } from '../../../../../renderer/utils/openUrl';
import { launchFromSettings } from '../../../../../renderer/utils/launchFromSettings';

// __APP_VERSION__ / __COMMIT_HASH__ are injected by the bundler at build time.
(globalThis as unknown as { __APP_VERSION__: string }).__APP_VERSION__ = '1.0.0';
(globalThis as unknown as { __COMMIT_HASH__: string }).__COMMIT_HASH__ = '';

const theme = {
	colors: {
		accent: '#a78bfa',
		textMain: '#ffffff',
		textDim: '#888888',
		bgMain: '#1e1f29',
	},
} as unknown as Theme;

describe('AboutTab', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('renders the wordmark and tagline', () => {
		render(<AboutTab theme={theme} />);
		expect(screen.getByText('MAESTRO')).toBeInTheDocument();
		expect(screen.getByText('Agent Orchestration Command Center')).toBeInTheDocument();
	});

	it('renders the version from __APP_VERSION__', () => {
		render(<AboutTab theme={theme} />);
		expect(screen.getByText('v1.0.0')).toBeInTheDocument();
	});

	it('renders the origin caption with the founding date', () => {
		render(<AboutTab theme={theme} />);
		expect(screen.getByText('Born on Nov 26, 2025 in Austin, TX')).toBeInTheDocument();
	});

	it('closes Settings and opens the live privacy page when Privacy is clicked', () => {
		render(<AboutTab theme={theme} />);
		fireEvent.click(screen.getByRole('button', { name: /privacy/i }));
		expect(launchFromSettings).toHaveBeenCalledTimes(1);
		expect(openUrl).toHaveBeenCalledWith(expect.stringContaining('https://runmaestro.ai/privacy/'));
	});

	it.each([
		['Website', 'https://runmaestro.ai/'],
		['Discord', 'https://runmaestro.ai/discord'],
		['Docs', 'https://docs.runmaestro.ai/'],
		['Swag', 'https://runmaestro.ai/swag/'],
	])('closes Settings and opens %s when its pill is clicked', (label, url) => {
		render(<AboutTab theme={theme} />);
		fireEvent.click(screen.getByRole('button', { name: label }));
		expect(launchFromSettings).toHaveBeenCalledTimes(1);
		expect(openUrl).toHaveBeenCalledWith(expect.stringContaining(url));
	});

	it('renders the link pills in a fixed order with written labels', () => {
		render(<AboutTab theme={theme} />);
		const labels = ['Website', 'Discord', 'Docs', 'Swag', 'Privacy'];
		const buttons = labels.map((name) => screen.getByRole('button', { name }));
		expect(buttons.map((b) => b.textContent)).toEqual(labels);
		for (let i = 1; i < buttons.length; i++) {
			expect(
				buttons[i - 1].compareDocumentPosition(buttons[i]) & Node.DOCUMENT_POSITION_FOLLOWING
			).toBeTruthy();
		}
	});

	it('opens San Jac Saloon in the system browser when the Texas flag is clicked', () => {
		render(<AboutTab theme={theme} />);
		fireEvent.click(screen.getByLabelText('San Jac Saloon'));
		expect(openInSystemBrowser).toHaveBeenCalledWith('https://www.sanjacsaloon.com');
	});
});
