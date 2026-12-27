/**
 * BlockView - the surface-agnostic engine for rendering agent-authored,
 * theme-styled data views from a composable block tree. See shared/blockSpec.ts for the
 * schema (the vocabulary agents compose with) and ./BlockView for the renderer.
 */

export { BlockView } from './BlockView';
export { BlockFormContext, type BlockForm } from './blockForm';
export type {
	Block,
	BlockSpec,
	BlockColor,
	BlockGap,
	BlockAlign,
	KeyValueItem,
	StatSpec,
	BarSpec,
	DonutSpec,
} from '../../../shared/blockSpec';
export { resolveBlockColor, resolveGap, resolveAlign, GAP_PX } from './tokens';
