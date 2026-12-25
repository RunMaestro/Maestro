import { useContext, useEffect, useState, type ReactNode } from 'react';
import type { Theme } from '../../types';
import { collectFields, type Block } from '../../../shared/blockSpec';
import { SegmentedControl } from '../ui/SegmentedControl';
import { BlockFormContext, useShownBlocks } from './blockForm';
import { resolveGap } from './tokens';
import { toText } from './toText';

const NO_ERRORS: Record<string, string> = {};

/** Sections behind a segmented control. What a field holds outlives its tab being hidden. */
export function Tabs({
	block,
	theme,
	renderBlock,
}: {
	block: Extract<Block, { kind: 'tabs' }>;
	theme: Theme;
	renderBlock: (block: Block, key: number) => ReactNode;
}) {
	const tabs = (Array.isArray(block.tabs) ? block.tabs : []).filter((tab) => tab?.label);
	const [selected, setSelected] = useState(0);
	const active = Math.min(selected, tabs.length - 1);
	const shown = useShownBlocks(tabs[active]?.children);

	// A problem on a tab nobody can see looks like a dead Submit button, so go to it.
	const errors = useContext(BlockFormContext)?.errors ?? NO_ERRORS;
	useEffect(() => {
		const hasError = (index: number) =>
			collectFields(tabs[index]?.children ?? []).some((field) => field.name in errors);
		if (Object.keys(errors).length === 0 || hasError(active)) return;
		const target = tabs.findIndex((_, index) => hasError(index));
		if (target !== -1) setSelected(target);
		// Only a new set of problems moves the user, never their own tab change.
	}, [errors]);

	if (tabs.length === 0) return null;
	return (
		<div className="w-full">
			<div className="flex max-w-full overflow-x-auto">
				<SegmentedControl
					theme={theme}
					ariaLabel="Sections"
					value={String(active)}
					onChange={(value) => setSelected(Number(value))}
					options={tabs.map((tab, i) => ({ value: String(i), label: toText(tab.label) }))}
				/>
			</div>
			<div className="flex flex-col mt-4" style={{ gap: resolveGap('md') }}>
				{shown.map(({ block: child, key }) => renderBlock(child, key))}
			</div>
		</div>
	);
}
