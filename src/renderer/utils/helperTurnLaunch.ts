import { getClaudeTokenSourceFields } from '../../shared/claudeTokenMode';
import type { HelperTurnLaunch } from '../../shared/helperTurnLaunch';
import type { AITab, Session } from '../types';
import { codifyTurnSettings, projectTabProvider } from './providerTabSessions';

/** How a tab's agent launches, for a helper turn main runs about that tab. */
export function helperTurnLaunch(session: Session, tab: AITab): HelperTurnLaunch {
	const provider = projectTabProvider(session, tab).agent;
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
