import { describe, it, expect } from 'vitest';
import { CLAUDE_WIZARD_INTERVIEW_ARGS } from '../../../renderer/utils/claudeWizard';

describe('CLAUDE_WIZARD_INTERVIEW_ARGS', () => {
	it('denies every tool that can change a file, one flag per tool', () => {
		expect(CLAUDE_WIZARD_INTERVIEW_ARGS).toEqual([
			'--disallowedTools=Bash',
			'--disallowedTools=PowerShell',
			'--disallowedTools=Monitor',
			'--disallowedTools=Write',
			'--disallowedTools=Edit',
			'--disallowedTools=NotebookEdit',
		]);
	});
});
