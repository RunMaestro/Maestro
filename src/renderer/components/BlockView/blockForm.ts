import { createContext, useContext } from 'react';
import {
	conditionMet,
	type Block,
	type BlockFieldValue,
	type BlockFormValues,
} from '../../../shared/blockSpec';

/**
 * The form a block tree belongs to. A surface that can send an answer provides
 * one; `field` blocks draw nothing without it, because there is nowhere for
 * what the user enters to go.
 */
export interface BlockForm {
	values: BlockFormValues;
	/** Problems by field name, set when the user tried to send. */
	errors: Record<string, string>;
	setValue: (name: string, value: BlockFieldValue) => void;
	/** Layer priority for a menu a field opens, above the host modal's own. */
	menuPriority: number;
}

export const BlockFormContext = createContext<BlockForm | null>(null);

const NO_VALUES: BlockFormValues = {};

/** The blocks whose `when` holds, each keyed by its place in the spec so state survives a change. */
export function useShownBlocks(blocks: Block[] | undefined): Array<{ block: Block; key: number }> {
	const values = useContext(BlockFormContext)?.values ?? NO_VALUES;
	return (Array.isArray(blocks) ? blocks : [])
		.map((block, key) => ({ block, key }))
		.filter(({ block }) => conditionMet(block?.when, values));
}
