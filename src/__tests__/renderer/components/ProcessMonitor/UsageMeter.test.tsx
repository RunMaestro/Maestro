import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
	cpuMeterColor,
	memoryMeterColor,
	UsageMeter,
} from '../../../../renderer/components/ProcessMonitor/UsageMeter';
import { THEMES } from '../../../../renderer/constants/themes';

const theme = THEMES.dracula;
const GB = 1024 ** 3;

const renderMeter = (value: number | undefined, max = 100) => {
	render(
		<UsageMeter
			theme={theme}
			value={value}
			max={max}
			colorFor={cpuMeterColor}
			label="label"
			testId="meter"
		/>
	);
	return screen.getByTestId('meter').querySelector('[aria-hidden]');
};

describe('UsageMeter', () => {
	it('fills in proportion to the maximum', () => {
		expect(renderMeter(25)).toHaveStyle({ width: '25%' });
	});

	it('stays full past the maximum', () => {
		expect(renderMeter(340)).toHaveStyle({ width: '100%' });
	});

	it('draws an empty bar when the maximum is zero', () => {
		expect(renderMeter(0, 0)).toHaveStyle({ width: '0%' });
	});

	it('draws no bar without a figure, and keeps the label', () => {
		expect(renderMeter(undefined)).toBeNull();
		expect(screen.getByText('label')).toBeInTheDocument();
	});

	it('changes color at one full core and at 1 GB', () => {
		expect(cpuMeterColor(99.9, theme)).toBe(theme.colors.accent);
		expect(cpuMeterColor(100, theme)).toBe(theme.colors.error);
		expect(memoryMeterColor(GB - 1, theme)).toBe(theme.colors.accent);
		expect(memoryMeterColor(GB, theme)).toBe(theme.colors.warning);
	});
});
