import {
	describeHoldoutResult,
	TOKEN_PROXY_HOLDOUT_DESCRIPTION,
	TOKEN_PROXY_HOLDOUT_NEEDS_STATS,
	TOKEN_PROXY_HOLDOUT_NOTE,
	TOKEN_PROXY_HOLDOUT_TITLE,
	TOKEN_PROXY_HOLDOUT_WAITING,
} from '../../../../../shared/local-models/token-proxy-holdout';
import type { TokenProxyReport } from '../../../../../shared/local-models/token-proxy';
import {
	describeProxyMode,
	describeProxyRoute,
} from '../../../../../shared/local-models/token-proxy-report';
import { useSettingsStore } from '../../../../stores/settingsStore';
import type { Theme } from '../../../../types';
import { ProxyReportLines } from '../../../shared/ProxyReportLines';
import { ToggleSwitch } from '../../../ui/ToggleSwitch';
import { CardRowTitle, CardWarning } from './CardParts';

/**
 * The token proxy's holdout test: its switch (`tokenProxyHoldout`, the same one
 * `maestro-cli settings set tokenProxyHoldout` writes) and what it has found, in
 * the sentences `maestro-cli models proxy status` prints. A result stays on screen
 * with the test off: the conversations already in it are still counted.
 */
export function TokenProxyHoldoutSetting({
	theme,
	report,
}: {
	theme: Theme;
	report: TokenProxyReport | null;
}) {
	const enabled = useSettingsStore((s) => s.tokenProxyHoldout);
	const setEnabled = useSettingsStore((s) => s.setTokenProxyHoldout);
	const results = report?.usage?.holdout ?? [];

	return (
		<div className="space-y-2" data-setting-id="local-models-proxy-holdout">
			<div className="flex items-start justify-between gap-3">
				<div className="min-w-0">
					<CardRowTitle theme={theme}>{TOKEN_PROXY_HOLDOUT_TITLE}</CardRowTitle>
					<p className="text-xs opacity-70 mt-0.5 select-text">{TOKEN_PROXY_HOLDOUT_DESCRIPTION}</p>
				</div>
				<ToggleSwitch
					theme={theme}
					checked={enabled}
					onChange={setEnabled}
					size="sm"
					ariaLabel={TOKEN_PROXY_HOLDOUT_TITLE}
				/>
			</div>
			{enabled && report?.holdout?.recording === false && (
				<CardWarning theme={theme}>{TOKEN_PROXY_HOLDOUT_NEEDS_STATS}</CardWarning>
			)}
			{enabled && report?.holdout?.recording !== false && results.length === 0 && (
				<p className="text-xs opacity-70 select-text">{TOKEN_PROXY_HOLDOUT_WAITING}</p>
			)}
			{results.map((result) => (
				<div key={`${result.route}:${result.mode}`} data-testid="token-proxy-holdout-result">
					<p className="text-xs font-medium select-text">
						{describeProxyRoute(result.route)}, {describeProxyMode(result.mode)}
					</p>
					<ProxyReportLines lines={describeHoldoutResult(result)} />
				</div>
			))}
			{results.length > 0 && (
				<p className="text-xs opacity-70 select-text">{TOKEN_PROXY_HOLDOUT_NOTE}</p>
			)}
		</div>
	);
}
