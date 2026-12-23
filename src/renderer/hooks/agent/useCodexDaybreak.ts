import { useCallback, useEffect, useMemo, useState } from 'react';
import {
	describeCodexDaybreak,
	describeDaybreakRefusal,
	type CodexAccountAccess,
	type CodexCyberAccessProgram,
	type CodexDaybreakControl,
} from '../../../shared/codexCyberAccess';

/**
 * The Daybreak switch a model picker draws for one Codex tab, queued message or
 * agent form, or `null` when the account cannot be judged or has no Daybreak
 * model. The rules live in `shared/codexCyberAccess`; this only memoizes them.
 */
export function useCodexDaybreak(
	access: CodexAccountAccess | null | undefined,
	program: CodexCyberAccessProgram | null | undefined,
	agentProgram: CodexCyberAccessProgram | null | undefined,
	inheritedModel: string
): CodexDaybreakControl | null {
	return useMemo(
		() => describeCodexDaybreak(access, { program, agentProgram, inheritedModel }),
		[access, program, agentProgram, inheritedModel]
	);
}

/**
 * The switch's click behavior: turning Daybreak on for a model that cannot run
 * with it changes nothing and returns the reason to show instead. The reason
 * clears once the model or the setting moves, since it no longer applies.
 */
export function useDaybreakSwitch(
	control: CodexDaybreakControl | null | undefined,
	model: string,
	onChange?: (on: boolean) => void
): { refusal: string | null; toggle: () => void } {
	const [refusal, setRefusal] = useState<string | null>(null);
	const on = control?.on ?? false;
	useEffect(() => setRefusal(null), [model, on]);

	const toggle = useCallback(() => {
		if (!control) return;
		const reason = control.on ? null : describeDaybreakRefusal(control, model);
		setRefusal(reason);
		if (!reason) onChange?.(!control.on);
	}, [control, model, onChange]);

	return { refusal, toggle };
}
