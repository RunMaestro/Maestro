import { useUIStore } from '../../stores/uiStore';
import { highlightForZone, type DropRect } from '../../utils/panelLayout';
import type { Theme } from '../../types';
import { PaneDropHighlightBox } from './PaneDropZones';

/**
 * Drop-highlight overlay for the pointer-driven pane REARRANGE drag (see usePaneDrag).
 * It reads the transient `uiStore.paneDrag` state and, while a pane is being dragged,
 * paints - in fixed/client coordinates so it needs no local transform:
 *
 *   - a translucent accent box over the exact region the pane would fill (a half for
 *     an edge zone, the whole target for a center/swap), and
 *   - a "Move" / "⇄ Swap" badge naming the action, and
 *   - a small ghost chip trailing the cursor.
 *
 * Rendered once over the panel. Distinct from PaneDropZones, which still services the
 * native-DnD tab-bar -> panel tiling drag; this overlay is purely pointer-driven and
 * never intercepts events (it is always click-through).
 */
export function PaneDragOverlay({ theme }: { theme: Theme }) {
	const paneDrag = useUIStore((s) => s.paneDrag);
	if (!paneDrag) return null;

	const { pointer, hover } = paneDrag;

	// The highlight rect (client px) for the hovered pane + zone, measured live.
	let highlight: DropRect | null = null;
	if (hover) {
		const el = document.querySelector<HTMLElement>(`[data-pane-leaf-id="${hover.leafId}"]`);
		if (el) {
			const r = el.getBoundingClientRect();
			highlight = highlightForZone(r, hover.zone);
		}
	}

	const isSwap = hover?.zone === 'center';

	return (
		<div className="fixed inset-0 z-[45] pointer-events-none">
			{highlight && (
				<PaneDropHighlightBox
					rect={highlight}
					theme={theme}
					positioning="fixed"
					label={isSwap ? '⇄ Swap' : 'Move'}
				/>
			)}
			{/* Ghost chip trailing the cursor so the drag reads as "carrying" the tile. */}
			<div
				className="fixed px-2 py-1 rounded text-xs font-medium select-none shadow-lg"
				style={{
					left: pointer.x + 12,
					top: pointer.y + 12,
					backgroundColor: theme.colors.bgActivity,
					color: theme.colors.accent,
					border: `1px solid ${theme.colors.accent}`,
				}}
			>
				Rearranging tile…
			</div>
		</div>
	);
}
