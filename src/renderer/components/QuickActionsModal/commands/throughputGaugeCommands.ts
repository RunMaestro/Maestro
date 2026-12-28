import type { QuickAction } from '../types';
import {
	THROUGHPUT_SCOPES,
	THROUGHPUT_STYLES,
	type ThroughputGaugePlacement,
	type ThroughputGaugeSettings,
} from '../../../../shared/throughputGauge';

interface BuildThroughputGaugeCommandsArgs {
	/** Throughput Gauge Encore Feature state - with it off, the gauge does not exist. */
	gaugeEnabled: boolean;
	/** Where the gauge is drawn: the floating card, docked in the Left Bar, or hidden. */
	gaugePlacement: ThroughputGaugePlacement;
	settings: ThroughputGaugeSettings;
	toggleGauge: () => void;
	showGauge: () => void;
	hideGauge: () => void;
	dockGauge: () => void;
	resetPeak: () => void;
	/** Merge one validated field into the persisted gauge settings. */
	applySettings: (patch: Partial<ThroughputGaugeSettings>) => void;
	setQuickActionOpen: (open: boolean) => void;
	toggleShortcut?: QuickAction['shortcut'];
}

/**
 * Palette entries for the Throughput Gauge.
 *
 * The show/hide entry is offered whether or not the card is up, and names what
 * the keypress will do. Dock is offered unless the gauge is already docked;
 * while it is, a Hide entry is added, since the toggle then reads "Show". The
 * style and scope entries are one per option, drawn from the shared option
 * lists so a label is spelled once. Picking one also
 * shows the gauge: changing how it looks is asking to look at it.
 */
export function buildThroughputGaugeCommands({
	gaugeEnabled,
	gaugePlacement,
	settings,
	toggleGauge,
	showGauge,
	hideGauge,
	dockGauge,
	resetPeak,
	applySettings,
	setQuickActionOpen,
	toggleShortcut,
}: BuildThroughputGaugeCommandsArgs): QuickAction[] {
	if (!gaugeEnabled) return [];

	const run = (action: () => void) => () => {
		action();
		setQuickActionOpen(false);
	};
	const choose = (patch: Partial<ThroughputGaugeSettings>) =>
		run(() => {
			applySettings(patch);
			showGauge();
		});

	const gaugeVisible = gaugePlacement === 'floating';
	const docked = gaugePlacement === 'docked';

	return [
		{
			id: 'throughput-gauge-toggle',
			label: gaugeVisible ? 'Hide Throughput Gauge' : 'Show Throughput Gauge',
			shortcut: toggleShortcut,
			subtext: gaugeVisible
				? 'Put the gauge away - capture keeps running'
				: docked
					? 'Float the gauge docked in the Left Bar'
					: 'Floating tokens-per-second gauge',
			action: run(toggleGauge),
		},
		docked
			? {
					id: 'throughput-gauge-hide',
					label: 'Hide Throughput Gauge',
					subtext: 'Remove the docked gauge from the Left Bar - capture keeps running',
					action: run(hideGauge),
				}
			: {
					id: 'throughput-gauge-dock',
					label: 'Dock Throughput Gauge to Left Bar',
					subtext: 'Collapse to a header pill - hover to peek, click to float',
					action: run(dockGauge),
				},
		{
			id: 'throughput-gauge-reset-peak',
			label: 'Reset Throughput Gauge Peak',
			subtext: 'Start the peak again from the current reading',
			action: run(resetPeak),
		},
		...THROUGHPUT_STYLES.map(
			(option): QuickAction => ({
				id: `throughput-gauge-style-${option.value}`,
				label: `Throughput Gauge: Style ${option.label}`,
				subtext: settings.style === option.value ? 'Current style' : undefined,
				action: choose({ style: option.value }),
			})
		),
		...THROUGHPUT_SCOPES.map(
			(option): QuickAction => ({
				id: `throughput-gauge-scope-${option.value}`,
				label: `Throughput Gauge: Scope ${option.label}`,
				subtext: settings.scope === option.value ? 'Current scope' : undefined,
				action: choose({ scope: option.value }),
			})
		),
	];
}
