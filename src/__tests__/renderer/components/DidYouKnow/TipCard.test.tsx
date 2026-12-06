import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DID_YOU_KNOW_TIPS, getTipById } from '../../../../shared/didYouKnow';
import { TipCard } from '../../../../renderer/components/DidYouKnow/TipCard';
import { FIXED_SHORTCUTS } from '../../../../renderer/constants/shortcuts';
import { formatShortcutKeys } from '../../../../renderer/utils/shortcutFormatter';
import { mockTheme } from '../../../helpers/mockTheme';

// Cue: an Encore tip with a shortcut and an ask line.
const tip = getTipById('maestro-cue')!;

describe('TipCard', () => {
	it('renders the short-form placard as selectable copy in order', () => {
		const { container } = render(<TipCard tip={tip} theme={mockTheme} />);
		expect(container.firstChild).toHaveClass('select-text', 'dyk-placard');
		expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent(tip.title);
		expect([...container.querySelectorAll('p')].map((p) => p.textContent)).toEqual([
			tip.headline,
			tip.summary,
		]);
		expect(screen.getByText(tip.summary)).toHaveClass('dyk-summary');
		expect(screen.queryByRole('button')).toBeNull();
	});

	it('quotes what to ask the agent, and leaves the line out when a tip has none', () => {
		const { container, rerender } = render(<TipCard tip={tip} theme={mockTheme} />);
		expect(container.querySelector('.dyk-ask figcaption')).toHaveTextContent(
			'Or just ask your agent'
		);
		expect(container.querySelector('.dyk-ask blockquote')).toHaveTextContent(
			`\u201C${tip.ask}\u201D`
		);
		rerender(<TipCard tip={{ ...tip, ask: undefined }} theme={mockTheme} />);
		expect(container.querySelector('.dyk-ask')).toBeNull();
	});

	it('leads the rotation with the tip that teaches asking the agent, captioned for itself', () => {
		const justAsk = DID_YOU_KNOW_TIPS[0];
		expect(justAsk.id).toBe('just-ask-your-agent');
		const { container } = render(<TipCard tip={justAsk} theme={mockTheme} />);
		expect(screen.getByText(`\u201C${justAsk.ask}\u201D`)).toBeInTheDocument();
		expect(container.querySelector('.dyk-ask figcaption')).toHaveTextContent('Try saying');
	});

	it('shows Encore only for a disabled feature and updates when enabled', () => {
		const { rerender } = render(
			<TipCard tip={tip} theme={mockTheme} encoreFeatures={{ maestroCue: false }} />
		);
		expect(screen.getByText('Encore')).toBeInTheDocument();
		rerender(<TipCard tip={tip} theme={mockTheme} encoreFeatures={{ maestroCue: true }} />);
		expect(screen.queryByText('Encore')).toBeNull();
		rerender(<TipCard tip={{ ...tip, encore: undefined }} theme={mockTheme} />);
		expect(screen.queryByText('Encore')).toBeNull();
	});

	it('uses canonical defaults when a feature has no persisted value', () => {
		const { rerender } = render(<TipCard tip={tip} theme={mockTheme} />);
		expect(screen.queryByText('Encore')).toBeNull();
		rerender(<TipCard tip={{ ...tip, encore: 'concerto' }} theme={mockTheme} />);
		expect(screen.getByText('Encore')).toBeInTheDocument();
	});

	it.each(['shortcuts', 'tabShortcuts'] as const)(
		'displays live %s and removes unbound keys',
		(map) => {
			const binding = { id: tip.shortcutId!, label: tip.title, keys: ['Meta', 'Shift', 'j'] };
			const { container, rerender } = render(
				<TipCard tip={tip} theme={mockTheme} {...{ [map]: { [binding.id]: binding } }} />
			);
			expect(container.querySelector('[data-shortcut-keys]')).toHaveTextContent(
				formatShortcutKeys(binding.keys)
			);
			expect(container.querySelector('[data-shortcut-keys]')).toHaveAttribute('data-shortcut-hint');
			binding.keys = ['Alt', 'k'];
			rerender(<TipCard tip={tip} theme={mockTheme} {...{ [map]: { [binding.id]: binding } }} />);
			expect(container.querySelector('[data-shortcut-keys]')).toHaveTextContent(
				formatShortcutKeys(binding.keys)
			);
			binding.keys = [];
			rerender(<TipCard tip={tip} theme={mockTheme} {...{ [map]: { [binding.id]: binding } }} />);
			expect(container.querySelector('kbd')).toBeNull();
		}
	);

	it('supports fixed shortcuts while respecting an explicitly cleared binding', () => {
		const fixed = Object.values(FIXED_SHORTCUTS).find((shortcut) => shortcut.keys.length)!;
		const fixedTip = { ...tip, shortcutId: fixed.id };
		const { container, rerender } = render(<TipCard tip={fixedTip} theme={mockTheme} />);
		expect(container.querySelector('[data-shortcut-keys]')).toHaveTextContent(
			formatShortcutKeys(fixed.keys)
		);
		rerender(
			<TipCard
				tip={fixedTip}
				theme={mockTheme}
				shortcuts={{ [fixed.id]: { ...fixed, keys: [] } }}
			/>
		);
		expect(container.querySelector('kbd')).toBeNull();
	});
});
