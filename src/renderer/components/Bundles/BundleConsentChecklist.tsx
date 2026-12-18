/**
 * BundleConsentChecklist - Safe-by-default granular opt-in capability review
 * for third-party Cue/Agent bundle imports (`Journey C` in `ux-design.md`).
 *
 * Defaults:
 * - `refuseShellCommands: true` (`allowShellCommands: false`)
 * - `useLocal: false`
 * - `allowMcpCommands: false`
 * - `allowExecutables: false`
 * - `startPaused: true`
 *
 * Surfaces exact shell commands, `.mcp.json` server launch commands/args,
 * executable scripts, `local.json` machine settings, and Tier 0 blocked/stripped
 * forbidden paths with expandable `max-h-40` lists so no execution path is hidden.
 */

import { memo, useState } from 'react';
import {
	ChevronDown,
	ChevronRight,
	ShieldAlert,
	ShieldCheck,
	ShieldOff,
	SlidersHorizontal,
} from 'lucide-react';
import type { CueBundleValidationIssue } from '../../../main/cue/bundle/cue-bundle-validator';
import type { CueBundleImportPlan } from '../../../main/cue/bundle/cue-bundle-importer';
import type { Theme } from '../../types';

export interface BundleConsentState {
	/** When true (default), refuses shell commands (`allowShellCommands = !refuseShellCommands`). */
	refuseShellCommands: boolean;
	/** Opt-in to restore `local.json` machine settings/secrets. Defaults to false. */
	useLocal: boolean;
	/** Opt-in to merge `.mcp.json` MCP server definitions. Defaults to false. */
	allowMcpCommands: boolean;
	/** Opt-in to install `executable: true` scripts (`chmod +x`). Defaults to false. */
	allowExecutables: boolean;
	/** Keep imported Cue triggers paused (`enabled: false`). Defaults to true. */
	startPaused: boolean;
}

export const DEFAULT_BUNDLE_CONSENT_STATE: BundleConsentState = Object.freeze({
	refuseShellCommands: true,
	useLocal: false,
	allowMcpCommands: false,
	allowExecutables: false,
	startPaused: true,
});

export interface BundleConsentChecklistProps {
	theme: Theme;
	plan: CueBundleImportPlan | null;
	isExactCopy: boolean;
	forbiddenIssues?: CueBundleValidationIssue[];
	consent: BundleConsentState;
	onChange: (next: BundleConsentState) => void;
	disabled?: boolean;
}

function formatMcpServerLine(server: CueBundleImportPlan['mcpServers'][number]): string {
	if (server.command) {
		const args = server.args?.length ? ` ${server.args.join(' ')}` : '';
		return `${server.name}: ${server.command}${args}`;
	}
	if (server.url) {
		return `${server.name}: ${server.url}`;
	}
	return server.name;
}

function BundleConsentChecklistInner({
	theme,
	plan,
	isExactCopy,
	forbiddenIssues = [],
	consent,
	onChange,
	disabled = false,
}: BundleConsentChecklistProps) {
	const [expandedSection, setExpandedSection] = useState<Record<string, boolean>>({});

	const shellCommands = plan?.shellCommands ?? [];
	const mcpServers = plan?.mcpServers ?? [];
	const executables = plan?.executables ?? [];
	const pausedSubs = plan?.pausedSubscriptions ?? [];
	const cueSubCount =
		pausedSubs.length ||
		(plan?.cueConfigs.reduce((acc, c) => acc + c.added.length + c.replaced.length, 0) ?? 0);
	const localBinaries =
		plan?.local?.agents.flatMap((a) => a.binaries.map((b) => `${a.agentName}: ${b}`)) ?? [];

	const hasAnyRiskySurface =
		forbiddenIssues.length > 0 ||
		shellCommands.length > 0 ||
		mcpServers.length > 0 ||
		executables.length > 0 ||
		isExactCopy ||
		cueSubCount > 0;

	const toggleSection = (key: string) =>
		setExpandedSection((prev) => ({ ...prev, [key]: !prev[key] }));

	if (!hasAnyRiskySurface && plan) {
		return (
			<div
				className="rounded-md border px-3 py-2 text-xs flex items-center gap-2"
				style={{
					backgroundColor: `${theme.colors.success}12`,
					borderColor: `${theme.colors.success}45`,
					color: theme.colors.success,
				}}
				data-testid="bundle-consent-clean"
			>
				<ShieldCheck className="w-4 h-4 shrink-0" aria-hidden="true" />
				<span>No elevated capabilities requested by this bundle.</span>
			</div>
		);
	}

	return (
		<div
			className="rounded-lg border p-3 space-y-2.5 text-xs"
			style={{
				backgroundColor: theme.colors.bgActivity,
				borderColor: theme.colors.border,
			}}
			data-testid="bundle-consent-checklist"
		>
			<div className="flex items-center justify-between gap-2">
				<span
					className="font-bold uppercase tracking-wider text-2xs"
					style={{ color: theme.colors.textDim }}
				>
					Safety &amp; Capability Review (All risky items OFF by default)
				</span>
			</div>

			{/* Tier 0: Stripped / Blocked forbidden paths */}
			{forbiddenIssues.length > 0 && (
				<div
					role="alert"
					className="rounded border px-2.5 py-2 space-y-1"
					style={{
						backgroundColor: `${theme.colors.error}15`,
						borderColor: `${theme.colors.error}60`,
					}}
					data-testid="bundle-forbidden-paths"
				>
					<div
						className="flex items-center gap-1.5 font-semibold"
						style={{ color: theme.colors.error }}
					>
						<ShieldOff className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
						<span>
							BLOCKED (Tier 0 - Cannot import): {forbiddenIssues.length} forbidden{' '}
							{forbiddenIssues.length === 1 ? 'path' : 'paths'}
						</span>
					</div>
					<ul
						className="list-disc pl-5 font-mono text-2xs space-y-0.5 max-h-40 overflow-y-auto"
						style={{ color: theme.colors.textMain }}
					>
						{forbiddenIssues.map((issue, idx) => (
							<li key={`${issue.code}:${issue.file ?? idx}`}>
								{issue.file ? `${issue.file} - ` : ''}
								{issue.message}
							</li>
						))}
					</ul>
				</div>
			)}

			{/* 1. Shell commands in Cue subscriptions */}
			{shellCommands.length > 0 && (
				<div
					className="rounded border px-2.5 py-2 space-y-1.5"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: !consent.refuseShellCommands
							? `${theme.colors.warning}70`
							: theme.colors.border,
					}}
					data-testid="bundle-consent-shell"
				>
					<div className="flex items-start justify-between gap-2">
						<label className="flex items-start gap-2 cursor-pointer flex-1">
							<input
								type="checkbox"
								checked={!consent.refuseShellCommands}
								disabled={disabled}
								onChange={(e) => onChange({ ...consent, refuseShellCommands: !e.target.checked })}
								className="mt-0.5"
								data-testid="bundle-opt-in-shell"
							/>
							<span className="font-medium" style={{ color: theme.colors.textMain }}>
								Allow shell commands in Cue subscriptions ({shellCommands.length}{' '}
								{shellCommands.length === 1 ? 'command' : 'commands'})
							</span>
						</label>
						<span
							className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-2xs font-bold shrink-0"
							style={{
								backgroundColor: `${theme.colors.warning}18`,
								color: theme.colors.warning,
							}}
						>
							<ShieldAlert className="w-3 h-3" aria-hidden="true" />
							HIGH RISK
						</span>
					</div>

					<button
						type="button"
						aria-expanded={!!expandedSection.shell}
						onClick={() => toggleSection('shell')}
						className="inline-flex items-center gap-1 text-2xs font-medium cursor-pointer"
						style={{ color: theme.colors.textDim }}
					>
						{expandedSection.shell ? (
							<ChevronDown className="w-3 h-3" />
						) : (
							<ChevronRight className="w-3 h-3" />
						)}
						{expandedSection.shell ? 'Hide exact commands' : 'Expand to inspect exact commands'}
					</button>

					{expandedSection.shell && (
						<ul
							className="rounded p-2 font-mono text-2xs space-y-1 max-h-40 overflow-y-auto"
							style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textMain }}
						>
							{shellCommands.map((c) => (
								<li key={`${c.workspace}:${c.subscription}`} className="break-all">
									<strong>{c.subscription}:</strong> {c.command}
								</li>
							))}
						</ul>
					)}
				</div>
			)}

			{/* 2. MCP servers from .mcp.json */}
			{mcpServers.length > 0 && (
				<div
					className="rounded border px-2.5 py-2 space-y-1.5"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: consent.allowMcpCommands
							? `${theme.colors.warning}70`
							: theme.colors.border,
					}}
					data-testid="bundle-consent-mcp"
				>
					<div className="flex items-start justify-between gap-2">
						<label className="flex items-start gap-2 cursor-pointer flex-1">
							<input
								type="checkbox"
								checked={consent.allowMcpCommands}
								disabled={disabled}
								onChange={(e) => onChange({ ...consent, allowMcpCommands: e.target.checked })}
								className="mt-0.5"
								data-testid="bundle-opt-in-mcp"
							/>
							<span className="font-medium" style={{ color: theme.colors.textMain }}>
								Allow MCP servers from .mcp.json ({mcpServers.length}{' '}
								{mcpServers.length === 1 ? 'server' : 'servers'})
							</span>
						</label>
						<span
							className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-2xs font-bold shrink-0"
							style={{
								backgroundColor: `${theme.colors.warning}18`,
								color: theme.colors.warning,
							}}
						>
							<ShieldAlert className="w-3 h-3" aria-hidden="true" />
							HIGH RISK
						</span>
					</div>

					<button
						type="button"
						aria-expanded={!!expandedSection.mcp}
						onClick={() => toggleSection('mcp')}
						className="inline-flex items-center gap-1 text-2xs font-medium cursor-pointer"
						style={{ color: theme.colors.textDim }}
					>
						{expandedSection.mcp ? (
							<ChevronDown className="w-3 h-3" />
						) : (
							<ChevronRight className="w-3 h-3" />
						)}
						{expandedSection.mcp
							? 'Hide MCP launch commands'
							: 'Expand to inspect MCP launch commands'}
					</button>

					{expandedSection.mcp && (
						<ul
							className="rounded p-2 font-mono text-2xs space-y-1 max-h-40 overflow-y-auto"
							style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textMain }}
						>
							{mcpServers.map((s) => (
								<li key={`${s.workspace}:${s.name}`} className="break-all">
									{formatMcpServerLine(s)}
								</li>
							))}
						</ul>
					)}
				</div>
			)}

			{/* 3. Executable files (chmod +x) */}
			{executables.length > 0 && (
				<div
					className="rounded border px-2.5 py-2 space-y-1.5"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: consent.allowExecutables
							? `${theme.colors.warning}70`
							: theme.colors.border,
					}}
					data-testid="bundle-consent-executables"
				>
					<div className="flex items-start justify-between gap-2">
						<label className="flex items-start gap-2 cursor-pointer flex-1">
							<input
								type="checkbox"
								checked={consent.allowExecutables}
								disabled={disabled}
								onChange={(e) => onChange({ ...consent, allowExecutables: e.target.checked })}
								className="mt-0.5"
								data-testid="bundle-opt-in-executables"
							/>
							<span className="font-medium" style={{ color: theme.colors.textMain }}>
								Allow executable files (chmod +x) ({executables.length}{' '}
								{executables.length === 1 ? 'file' : 'files'})
							</span>
						</label>
						<span
							className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-2xs font-bold shrink-0"
							style={{
								backgroundColor: `${theme.colors.warning}18`,
								color: theme.colors.warning,
							}}
						>
							<ShieldAlert className="w-3 h-3" aria-hidden="true" />
							HIGH RISK
						</span>
					</div>

					<button
						type="button"
						aria-expanded={!!expandedSection.executables}
						onClick={() => toggleSection('executables')}
						className="inline-flex items-center gap-1 text-2xs font-medium cursor-pointer"
						style={{ color: theme.colors.textDim }}
					>
						{expandedSection.executables ? (
							<ChevronDown className="w-3 h-3" />
						) : (
							<ChevronRight className="w-3 h-3" />
						)}
						{expandedSection.executables
							? 'Hide executable paths'
							: 'Expand to inspect executable paths'}
					</button>

					{expandedSection.executables && (
						<ul
							className="rounded p-2 font-mono text-2xs space-y-1 max-h-40 overflow-y-auto"
							style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textMain }}
						>
							{executables.map((ex) => (
								<li key={`${ex.workspace}:${ex.source}`} className="break-all">
									{ex.source} → {ex.target}
								</li>
							))}
						</ul>
					)}
				</div>
			)}

			{/* 4. Exact-copy machine settings & secrets (local.json) */}
			{isExactCopy && (
				<div
					className="rounded border px-2.5 py-2 space-y-1.5"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: consent.useLocal ? `${theme.colors.warning}70` : theme.colors.border,
					}}
					data-testid="bundle-consent-local"
				>
					<div className="flex items-start justify-between gap-2">
						<label className="flex items-start gap-2 cursor-pointer flex-1">
							<input
								type="checkbox"
								checked={consent.useLocal}
								disabled={disabled}
								onChange={(e) => onChange({ ...consent, useLocal: e.target.checked })}
								className="mt-0.5"
								data-testid="bundle-opt-in-local"
							/>
							<div>
								<div className="font-medium" style={{ color: theme.colors.textMain }}>
									Restore machine settings &amp; secrets (local.json)
								</div>
								<div className="text-2xs" style={{ color: theme.colors.textDim }}>
									Only check this for an exact-copy backup you exported yourself (env values,
									binaries, SSH settings, folders).
								</div>
							</div>
						</label>
						<span
							className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-2xs font-bold shrink-0"
							style={{
								backgroundColor: `${theme.colors.warning}18`,
								color: theme.colors.warning,
							}}
						>
							<ShieldAlert className="w-3 h-3" aria-hidden="true" />
							HIGH RISK
						</span>
					</div>

					{localBinaries.length > 0 && (
						<ul
							className="rounded p-2 font-mono text-2xs space-y-0.5 max-h-40 overflow-y-auto"
							style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textMain }}
						>
							{localBinaries.map((b) => (
								<li key={b} className="break-all">
									{b}
								</li>
							))}
						</ul>
					)}
				</div>
			)}

			{/* 5. Start Cue triggers immediately vs paused (safe default: paused) */}
			{cueSubCount > 0 && (
				<div
					className="rounded border px-2.5 py-2 space-y-1"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: !consent.startPaused ? `${theme.colors.warning}60` : theme.colors.border,
					}}
					data-testid="bundle-consent-start-active"
				>
					<div className="flex items-start justify-between gap-2">
						<label className="flex items-start gap-2 cursor-pointer flex-1">
							<input
								type="checkbox"
								checked={!consent.startPaused}
								disabled={disabled}
								onChange={(e) => onChange({ ...consent, startPaused: !e.target.checked })}
								className="mt-0.5"
								data-testid="bundle-opt-in-start-active"
							/>
							<div>
								<div className="font-medium" style={{ color: theme.colors.textMain }}>
									Start Cue triggers immediately after import
								</div>
								<div className="text-2xs" style={{ color: theme.colors.textDim }}>
									{consent.startPaused
										? `Unchecked (Recommended): ${cueSubCount} ${cueSubCount === 1 ? 'trigger imports' : 'triggers import'} PAUSED so you can inspect them before anything runs.`
										: `${cueSubCount} ${cueSubCount === 1 ? 'trigger will arm' : 'triggers will arm'} immediately on import.`}
								</div>
							</div>
						</label>
						<span
							className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-2xs font-bold shrink-0"
							style={{
								backgroundColor: `${theme.colors.accent}18`,
								color: theme.colors.accent,
							}}
						>
							<SlidersHorizontal className="w-3 h-3" aria-hidden="true" />
							GUARDRAIL
						</span>
					</div>
				</div>
			)}
		</div>
	);
}

export const BundleConsentChecklist = memo(BundleConsentChecklistInner);
