import { getClaudeTokenSourceFields } from '../../shared/claudeTokenMode';
import type { HelperTurnLaunch } from '../../shared/helperTurnLaunch';
import type { AITab, Session, ToolType } from '../types';
import { codifyTurnSettings, projectTabProvider } from './providerTabSessions';

/**
 * How a tab's agent launches, for a helper turn main runs about that tab.
 * `as` launches it on another provider than the tab's; the model is still the tab's.
 */
export function helperTurnLaunch(session: Session, tab: AITab, as?: ToolType): HelperTurnLaunch {
	const provider = projectTabProvider(session, tab, as).agent;
	return {
		agentType: provider.toolType,
		cwd: session.cwd,
		sessionSshRemoteConfig: session.sessionSshRemoteConfig,
		customPath: provider.customPath,
		customArgs: provider.customArgs,
		customEnvVars: provider.customEnvVars,
		customModel: codifyTurnSettings(tab, session).turnModel,
		claudeTokenSource: getClaudeTokenSourceFields(provider),
	};
}
