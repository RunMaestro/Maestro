/**
 * SemanticSearchRow - a narrow surface's search field with the semantic toggle
 * beside it.
 *
 * The toggle stretches to the field's height, so the two match at every font
 * size. It shows its label while the row has space for it and is the icon alone
 * when it does not.
 *
 * The field is flexible, so on its own it would absorb any squeeze and the row
 * would never report that the label is too wide. While the label is drawn, the
 * field therefore holds a minimum width that keeps its placeholder readable;
 * once the label is gone the field may shrink freely again.
 *
 * This is a component, not markup in the caller, because the measurement starts
 * when the row mounts and these rows open and close inside a mounted panel.
 */

import { useRef, type ReactNode } from 'react';

import { useOptionalContentFits } from '../../hooks/ui/useOptionalLabelFits';
import { SemanticSearchToggle, type SemanticSearchToggleProps } from './SemanticSearchToggle';

export interface SemanticSearchRowProps extends Omit<
	SemanticSearchToggleProps,
	'variant' | 'className'
> {
	/** `useSemanticSearchReady()`. The toggle is drawn only while this is true. */
	ready: boolean;
	/** The search field, and anything positioned over it. */
	children: ReactNode;
}

export function SemanticSearchRow({ ready, children, ...toggle }: SemanticSearchRowProps) {
	const rowRef = useRef<HTMLDivElement>(null);
	const labelFits = useOptionalContentFits(rowRef, { contentKey: String(ready) });
	return (
		<div ref={rowRef} className="flex items-stretch gap-2 overflow-hidden">
			<div className={`relative flex-1 ${ready && labelFits ? 'min-w-[16.5rem]' : 'min-w-0'}`}>
				{children}
			</div>
			{ready && (
				<SemanticSearchToggle
					{...toggle}
					variant={labelFits ? 'chip' : 'icon'}
					// The row clips its overflow, which would cut an outset focus ring.
					className="focus-ring-inset"
				/>
			)}
		</div>
	);
}
