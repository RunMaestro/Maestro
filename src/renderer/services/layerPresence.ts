/**
 * Which layers (modals, overlays) are mounted right now, readable from outside
 * the React tree. `LayerStackProvider` registers the reader; `maestro-cli open`
 * uses it to tell a surface that is on screen from one that was only asked for.
 */

type LayerIdReader = () => string[];

let readLayerIds: LayerIdReader | null = null;

export function registerLayerIdReader(reader: LayerIdReader | null): void {
	readLayerIds = reader;
}

/** Ids of the mounted layers, or `null` when no layer stack is mounted. */
export function openLayerIds(): string[] | null {
	return readLayerIds ? readLayerIds() : null;
}
