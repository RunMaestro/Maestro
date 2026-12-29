import type { Theme } from '../../types';
import { AGENT_COLOR } from '../../../shared/crossAgentTypes';
import type { ProcessTypeTag } from './types';

/** The color that stands for a process type, in the Type column and the breakdown bar. */
export function processTypeColor(type: ProcessTypeTag, theme: Theme): string {
	switch (type) {
		case 'ai':
			return theme.colors.accent;
		case 'terminal':
		case 'participant':
			return theme.colors.success;
		case 'batch':
			return theme.colors.warning;
		case 'moderator':
			return '#3b82f6';
		case 'wizard':
		case 'wizard-gen':
			return '#a855f7';
		case 'cue':
		case 'cue-assist':
			return '#06b6d4';
		case 'consult':
			return AGENT_COLOR;
		case 'synopsis':
		case 'other':
			return theme.colors.textDim;
	}
}
