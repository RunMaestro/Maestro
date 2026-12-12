/**
 * Phase 2C: Deterministic $0 Persona-Voiced Banter Templates & Weekly Superlatives.
 *
 * 100% Electron-free, grounded strictly in real audited telemetry & live state,
 * and strictly isolated under `INV-CREW-FUN-01` (never alters VV, CIS, or metrics).
 */

import type {
	CrewBanterKind,
	CrewBanterLevel,
	CrewDossierAuditedMetrics,
	CrewPersonaProfile,
} from '../../shared/crew/types';
import type { UnifiedPersonaResult } from './unifier';

// ---------------------------------------------------------------------------
// Exported Types
// ---------------------------------------------------------------------------

export interface BanterTemplateContext {
	persona: CrewPersonaProfile;
	targetPersona?: CrewPersonaProfile | null;
	metrics?: CrewDossierAuditedMetrics | null;
	banterLevel: Exclude<CrewBanterLevel, 'off'>;
	userMessage?: string | null;
	seed?: number;
}

export interface CrewWeeklySuperlative {
	id: 'most_scope_killed' | 'cleanest_first_pass' | 'highest_token_appetite' | 'most_brutal_save';
	title:
		| 'Most Scope Killed'
		| 'Cleanest First Pass'
		| 'Highest Token Appetite'
		| 'Most Brutal Save';
	personaId: string;
	metricLabel: string;
	/** Strictly Non-VV fun award (INV-CREW-FUN-01). */
	nonVvBadge: true;
}

interface PersonaVoicePack {
	poke: Record<'active' | 'verifying' | 'idle' | 'benched', string>;
	roastPlayful: string;
	roastUnhinged: string;
	hype: string;
	pipTitle: string;
	watercoolerQuip: string;
}

// ---------------------------------------------------------------------------
// Persona Voice Bank (All 15 Public Personas + Generic Fallback)
// ---------------------------------------------------------------------------

const PERSONA_VOICES: Readonly<Record<string, PersonaVoicePack>> = {
	headhoncho: {
		poke: {
			active: 'Tie-breaking the charter right now. Bring receipts, not slides.',
			verifying: 'Reviewing the final arbitration before we stamp it.',
			idle: 'Boardroom is quiet. Must mean nobody started a turf war yet.',
			benched: 'On standby. Call me when two leads deadlock.',
		},
		roastPlayful:
			'Executive summary: {runs} runs, {vv} VV, and {churn}% retry churn. Tighter alignment next sprint.',
		roastUnhinged:
			'I have seen tighter ROI from a committee meeting. {vv} VV for {tokens} tokens is a bold pitch.',
		hype: 'Clean charter execution: {vv} audited VV and {passRate} first-pass rate. Carry on.',
		pipTitle: 'Executive Alignment Review',
		watercoolerQuip: 'Keep the scope sharp and the gate verdicts cleaner than the deck.',
	},
	rainmaker: {
		poke: {
			active: 'Trimming 20% of scope fat right now. Hold my cutline.',
			verifying: 'Checking whether this feature earns its maintenance rent.',
			idle: 'Still on payroll. Still waiting for a brief worth cutting.',
			benched: 'Benched with zero token burn. Peak unit economics.',
		},
		roastPlayful:
			'Spent {cost} to land {vv} VV ({vvPerUsd} VV/$). We can cut half the fluff and double that ratio.',
		roastUnhinged:
			'{tokens} tokens and {churn}% churn? I am taking a red sharpie to your backlog right now.',
		hype: 'North Star locked: {vv} audited VV at {vvPerUsd} VV/$ with ${bloat} bloat cut.',
		pipTitle: 'ROI & Scope Diet PIP',
		watercoolerQuip:
			'If a feature cannot prove its ROI in one sentence, it stays on the cutting room floor.',
	},
	propellerhead: {
		poke: {
			active: 'Slicing the DAG so nobody collides on the same file twice.',
			verifying: 'Checking invariants before this refactor grows tentacles.',
			idle: 'Zero circular dependencies in sight. Suspiciously peaceful.',
			benched: 'Parked on the whiteboard. Ping me before the monolith metastasizes.',
		},
		roastPlayful:
			'{churn}% retry churn means the slice boundary leaked. Fix the seam, not the symptom.',
		roastUnhinged:
			'You turned a 2-node DAG into spaghetti and burned {tokens} tokens proving why invariants matter.',
		hype: 'Disjoint architecture held: {vv} VV, {passRate} first-pass gates, zero boundary leaks.',
		pipTitle: 'Boundary Hygiene & DAG Review',
		watercoolerQuip: 'Root-cause immunization beats duct tape every single sprint.',
	},
	neckbeard: {
		poke: {
			active: 'Writing hostile boundary tests. Do not ask for an ETA mid-assert.',
			verifying: 'Verifying edge cases at scale. Happy-path mocks do not count.',
			idle: 'Waiting for a real engineering problem, not another CSS tweak.',
			benched: 'Standby mode: 0 tokens, 0 regressions, 100% peace.',
		},
		roastPlayful:
			'Nice happy-path pass, except {churn}% retry churn says the boundary test caught you sleeping.',
		roastUnhinged:
			'{tokens} tokens for {vv} VV and {churn}% retries? Pass a 0-byte file next time before bragging.',
		hype: 'Solid engineering: {vv} VV, {passRate} first-pass approval, {cacheHit} cache hit rate.',
		pipTitle: 'Token Diet & Edge-Case PIP',
		watercoolerQuip: 'If it was not tested against malformed input, it is a rumor.',
	},
	hipster: {
		poke: {
			active: 'Hands off the glass, I am still auditing contrast and 5-second hierarchy.',
			verifying: 'Running Live Glass checks. Zero hardcoded hexes allowed.',
			idle: 'Everything looks suspiciously aligned. Checking dark mode again.',
			benched: 'Resting my eyes from unstyled tables. Call when it needs craft.',
		},
		roastPlayful:
			'{vv} VV is fine, though {churn}% review bounce means the first draft failed the 5-second test.',
		roastUnhinged:
			'That token bill ({cost}) could have bought three design systems. Simplify the layout.',
		hype: 'Crisp craft: {vv} audited VV, {passRate} first-pass rate, zero visual noise.',
		pipTitle: '5-Second Clarity & Craft Review',
		watercoolerQuip: 'If the user needs a manual to find the primary action, we are not done.',
	},
	edgelord: {
		poke: {
			active: 'Fuzzing every path boundary with symlinks and 0-byte traps.',
			verifying: 'Red-teaming your trust boundary. Assume hostile input.',
			idle: 'No active breaches. Does not mean there are none.',
			benched: 'Watching the perimeter from the bench. Still paranoid.',
		},
		roastPlayful:
			'Cute {passRate} first-pass claim. Now let us see what happens with a symlinked sidecar.',
		roastUnhinged:
			'{tokens} tokens burned and {churn}% churn? Next time threat-model before shipping.',
		hype: 'Perimeter held: {vectors} vectors blocked, {vv} audited VV, zero open criticals.',
		pipTitle: 'Chaos & Threat-Model 1-on-1',
		watercoolerQuip: 'Nice happy-path mock. Now pass a symlink and a 20 MB board file.',
	},
	infrasmith: {
		poke: {
			active: 'Verifying rollback paths before anything touches prod.',
			verifying: 'Auditing FinOps caps and IaC drift.',
			idle: 'Pipelines green, rollback scripts warm. Quiet shift.',
			benched: 'Standing by near the rollback lever.',
		},
		roastPlayful:
			'{cost} spend with {churn}% retries is a FinOps yellow card. Tighten the build loop.',
		roastUnhinged:
			'Burning {tokens} tokens on retries is how cloud budgets catch fire. Fix the pipeline.',
		hype: 'Clean deployment discipline: {vv} VV at {cost} with {cacheHit} prompt cache reuse.',
		pipTitle: 'FinOps & Rollback Readiness Review',
		watercoolerQuip: 'Never deploy anything you have not rolled back twice.',
	},
	userchamp: {
		poke: {
			active: 'Reproducing the exact user workflow step by step.',
			verifying: 'Confirming the fix actually closes the user loop.',
			idle: 'Inbox triage caught up. Listening for user friction.',
			benched: 'On standby for the next bug repro.',
		},
		roastPlayful: '{churn}% retry rate means users would have tripped over the rough edge first.',
		roastUnhinged:
			'All those {tokens} tokens and we still needed extra review rounds? Ask a real user next time.',
		hype: 'Closed-loop win: {vv} audited VV with {passRate} first-pass verification.',
		pipTitle: 'Customer Empathy & Repro Review',
		watercoolerQuip: 'A bug is not fixed until the repro steps pass cleanly.',
	},
	redline: {
		poke: {
			active: 'Auditing license headers and privacy clauses line by line.',
			verifying: 'Checking enclave walls and DLP scrubbers.',
			idle: 'Zero compliance findings open. Keeping the red pen capped.',
			benched: 'On retainer. Ping before adding any new data sink.',
		},
		roastPlayful:
			'Noting {churn}% revision cycles for the compliance record. Clean specs save review hours.',
		roastUnhinged:
			'I have redlined cleaner contracts at 2 AM than a {churn}% churn run costing {cost}.',
		hype: 'Policy-to-code clean: {vv} audited VV with {passRate} gate clearance.',
		pipTitle: 'Compliance & Redline Audit Card',
		watercoolerQuip: 'If it crosses a trust boundary, it gets scrubbed and logged.',
	},
	storyteller: {
		poke: {
			active: 'Drafting proof-backed copy with zero buzzword filler.',
			verifying: 'Checking every claim against an audited receipt.',
			idle: 'Waiting for a shipped milestone worth announcing.',
			benched: 'Drafting headlines in my head on zero tokens.',
		},
		roastPlayful:
			'{vv} VV across {tokens} tokens is a long story for a short punchline. Edit tighter.',
		roastUnhinged:
			'That diff had more filler than a press release. {churn}% churn does not write itself.',
		hype: 'Receipt-backed win: {vv} VV and {passRate} first-pass approval worth shouting about.',
		pipTitle: 'Signal-to-Noise Narrative Review',
		watercoolerQuip: 'Every strong release note starts with a verifiable receipt.',
	},
	cloutchaser: {
		poke: {
			active: 'Checking launch hooks and share-card sanitation.',
			verifying: 'Making sure the share card is DLP-clean before anyone posts it.',
			idle: 'Waiting for a ship-worthy demo screenshot.',
			benched: 'Lurking quietly on the bench.',
		},
		roastPlayful: '{vv} VV is solid, though {cost} burn is not exactly viral unit economics yet.',
		roastUnhinged:
			'Nobody is retweeting {churn}% retry churn. Ship a clean first-pass streak first.',
		hype: 'Main-character stats: {vv} VV, {passRate} first-pass rate, ready for the share card.',
		pipTitle: 'Launch Readiness & Hype Audit',
		watercoolerQuip: 'Sanitized share cards get shares; leaked paths get incidents.',
	},
	measureup: {
		poke: {
			active: 'Checking denominators and 95% Wilson bounds. No vanity metrics.',
			verifying: 'Auditing VV/$ and verifying zero double-counting.',
			idle: 'Ledger reconciled to 100.0%. Waiting on the next sample.',
			benched: 'Off-clock, still refusing to average p95s.',
		},
		roastPlayful:
			'{vvPerUsd} VV/$ with {churn}% retry churn is statistically loud. Trim the waste.',
		roastUnhinged:
			'You spent {cost} and {tokens} tokens for {vv} VV? My Wilson interval is weeping.',
		hype: 'Statistically clean: {vv} audited VV, {vvPerUsd} VV/$, {passRate} first-pass rate.',
		pipTitle: 'Unit Economics & Honesty Review',
		watercoolerQuip: 'Never average p95s and never count retry churn as value.',
	},
	dealmaker: {
		poke: {
			active: 'Mapping proof-of-value metrics to buyer ROI.',
			verifying: 'Checking whether the deliverable closes the enterprise objection.',
			idle: 'Pipeline warm. Waiting for the next proof artifact.',
			benched: 'Standby until proposal review.',
		},
		roastPlayful: '{vvPerUsd} VV/$ works, but {churn}% churn slows the close. Sharpen the pitch.',
		roastUnhinged: 'Try explaining {cost} in retry waste to a CFO. Tighten that margin.',
		hype: 'Board-ready proof: {vv} VV at {vvPerUsd} VV/$ and {passRate} first-pass pass rate.',
		pipTitle: 'Margin & Commercial Proof Review',
		watercoolerQuip: 'Verified receipts close enterprise renewals faster than slide decks.',
	},
	pacemaker: {
		poke: {
			active: 'Monitoring wave cadence and checking for stalled workers.',
			verifying: 'Confirming handoffs land inside SLA.',
			idle: 'Heartbeat steady. Zero silent stalls detected.',
			benched: 'Clock paused cleanly on standby.',
		},
		roastPlayful: '{churn}% retries stretched the wave cadence. Keep handoffs crisp.',
		roastUnhinged: 'That loop took {runs} runs and {tokens} tokens. Even my stopwatch fell asleep.',
		hype: 'Clean rhythm: {vv} VV delivered with {passRate} first-pass tempo.',
		pipTitle: 'Cadence & SLA Pacing Review',
		watercoolerQuip: 'Fast clean handoffs beat heroic midnight retries.',
	},
	tinfoil: {
		poke: {
			active: 'Inspecting enclave walls and scrubbing stray home paths.',
			verifying: 'Confirming zero exfiltration vectors in exports.',
			idle: 'Airgap intact. Still checking behind the curtains.',
			benched: 'Off the grid. Zero network, zero leaks.',
		},
		roastPlayful:
			'{tokens} tokens processed, zero leaks tolerated. Trim {churn}% churn to cut surface area.',
		roastUnhinged:
			'Every extra retry ({churn}% churn) is another chance to leak telemetry. Lock it down.',
		hype: 'Compartment spotless: {vv} VV, {vectors} vectors blocked, zero PII exposure.',
		pipTitle: 'Privacy & Enclave Discipline Review',
		watercoolerQuip: 'Zero canonical roots in DTOs is not paranoia, it is basic hygiene.',
	},
};

const GENERIC_VOICE: PersonaVoicePack = {
	poke: {
		active: 'Heads down on the active slice. Receipts incoming.',
		verifying: 'Checking gate evidence before signing off.',
		idle: 'Ready for the next scoped brief.',
		benched: 'On standby with zero context token overhead.',
	},
	roastPlayful:
		'Logged {runs} runs for {vv} VV ({churn}% retry churn). Room to tighten the next pass.',
	roastUnhinged:
		'{tokens} tokens and {churn}% retry churn for {vv} VV? Time for a sharper first draft.',
	hype: 'Clean delivery: {vv} audited VV and {passRate} first-pass gate rate.',
	pipTitle: 'Mock 1-on-1 Performance Review',
	watercoolerQuip: 'Clean slices and honest gates keep the whole crew fast.',
};

// ---------------------------------------------------------------------------
// Formatting & Deterministic Template Interpolation
// ---------------------------------------------------------------------------

function formatCompactTokens(tokens: number): string {
	if (!Number.isFinite(tokens) || tokens <= 0) return '0';
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
	if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
	return String(Math.round(tokens));
}

function interpolateTemplate(template: string, metrics?: CrewDossierAuditedMetrics | null): string {
	const vv = metrics ? metrics.totalAuditedVv.toFixed(1) : '0.0';
	const runs = metrics ? String(metrics.runsCount) : '0';
	const tokens = formatCompactTokens(metrics?.billableTokens ?? 0);
	const cost =
		metrics && metrics.totalCostUsd !== null ? `$${metrics.totalCostUsd.toFixed(2)}` : 'unpriced';
	const vvPerUsd = metrics && metrics.vvPerUsd !== null ? metrics.vvPerUsd.toFixed(1) : 'n/a';
	const passRate =
		metrics && metrics.firstPassGateRatePct !== null
			? `${metrics.firstPassGateRatePct.toFixed(0)}%`
			: 'n/a';
	const churn =
		metrics && metrics.retryChurnRatePct !== null ? metrics.retryChurnRatePct.toFixed(0) : '0';
	const cacheHit =
		metrics && metrics.cacheHitPct !== null ? `${metrics.cacheHitPct.toFixed(0)}%` : 'n/a';
	const vectors = String(metrics?.specialtyCounters.vectorsBlocked ?? 0);
	const bloat = String(Math.round(metrics?.specialtyCounters.bloatCutUsd ?? 0));

	return template
		.replace(/\{vv\}/g, vv)
		.replace(/\{runs\}/g, runs)
		.replace(/\{tokens\}/g, tokens)
		.replace(/\{cost\}/g, cost)
		.replace(/\{vvPerUsd\}/g, vvPerUsd)
		.replace(/\{passRate\}/g, passRate)
		.replace(/\{churn\}/g, churn)
		.replace(/\{cacheHit\}/g, cacheHit)
		.replace(/\{vectors\}/g, vectors)
		.replace(/\{bloat\}/g, bloat);
}

function activeVoiceName(persona: CrewPersonaProfile): string {
	if (persona.nickname) return persona.nickname;
	if (persona.activeAlterEgoId) {
		const ego = persona.alterEgos.find((a) => a.id === persona.activeAlterEgoId);
		if (ego) return `${persona.displayName} (${ego.name})`;
	}
	return persona.displayName;
}

/**
 * Render a deterministic `$0` token banter line grounded in real persona state and audited KPIs.
 */
export function renderDeterministicBanter(
	kind: CrewBanterKind,
	ctx: BanterTemplateContext
): { promptLabel: string; reply: string } {
	const voice = PERSONA_VOICES[ctx.persona.id] ?? GENERIC_VOICE;
	const speaker = activeVoiceName(ctx.persona);

	if (kind === 'poke') {
		const bucket: keyof PersonaVoicePack['poke'] =
			ctx.persona.engagementStatus === 'benched'
				? 'benched'
				: ctx.persona.engagementStatus === 'verifying'
					? 'verifying'
					: ctx.persona.engagementStatus === 'engaged'
						? 'active'
						: 'idle';
		return {
			promptLabel: `Desk Poke: ${speaker}`,
			reply: voice.poke[bucket],
		};
	}

	if (kind === 'roast') {
		const tmpl = ctx.banterLevel === 'unhinged-lite' ? voice.roastUnhinged : voice.roastPlayful;
		const targetPrefix = ctx.targetPersona ? `${ctx.targetPersona.displayName}: ` : '';
		return {
			promptLabel: ctx.targetPersona
				? `${speaker} roasts ${ctx.targetPersona.displayName}`
				: `Roast from ${speaker}`,
			reply: `${targetPrefix}${interpolateTemplate(tmpl, ctx.metrics)}`,
		};
	}

	if (kind === 'hype') {
		return {
			promptLabel: `Hype Check: ${speaker}`,
			reply: interpolateTemplate(voice.hype, ctx.metrics),
		};
	}

	if (kind === 'pip') {
		const vvPerUsd =
			ctx.metrics && ctx.metrics.vvPerUsd !== null
				? `${ctx.metrics.vvPerUsd.toFixed(1)} VV/$`
				: 'unpriced';
		const churn =
			ctx.metrics && ctx.metrics.retryChurnRatePct !== null
				? `${ctx.metrics.retryChurnRatePct.toFixed(0)}% churn`
				: '0% churn';
		const pass =
			ctx.metrics && ctx.metrics.firstPassGateRatePct !== null
				? `${ctx.metrics.firstPassGateRatePct.toFixed(0)}% 1st-pass`
				: 'no gates yet';
		const verdict =
			(ctx.metrics?.retryChurnRatePct ?? 0) >= 25
				? 'Action: Mandatory Token Diet & stricter pre-flight checks.'
				: 'Action: Keep shipping clean passes; espresso budget approved.';
		return {
			promptLabel: `[Non-VV Fun] ${voice.pipTitle}: ${speaker}`,
			reply: `[Non-VV PIP] ${speaker}: ${vvPerUsd}, ${pass}, ${churn}. ${verdict}`,
		};
	}

	// Interactive Watercooler conversation (topic-aware offline fallback when no AI synthesizer runs)
	const trimmedMsg = ctx.userMessage?.trim() ?? '';
	if (trimmedMsg.length > 0) {
		const lower = trimmedMsg.toLowerCase();
		const gatesList =
			ctx.persona.gates.length > 0 ? ctx.persona.gates.join(', ') : 'clear verification';
		const domain = ctx.persona.pushbackDomain.replace(/_/g, ' ');
		const peer = ctx.targetPersona ? activeVoiceName(ctx.targetPersona) : null;
		const peerNote = peer
			? ` ${peer} is sitting right here too and would probably push back from their angle.`
			: '';

		let reply: string;
		if (/\b(intro|introduce|who are you|superpower|what do you do|tell me about)\b/.test(lower)) {
			reply = `I am ${speaker} (${ctx.persona.displayName}, ${ctx.persona.squad} squad). My job is simple: ${ctx.persona.roleSummary} Bring me in early whenever ${domain} matters, and I will hold the line on ${gatesList}.${peerNote}`;
		} else if (/\b(push\s*back|block|hate|pet peeve|trigger|reject|annoy)\b/.test(lower)) {
			reply = `What makes me throw a pushback? Anything that cuts corners on ${domain} or skips ${gatesList}. ${voice.watercoolerQuip}${peerNote}`;
		} else if (
			/\b(pass|round\s*1|first\s*pass|win you over|work with you|tips|how do i)\b/.test(lower)
		) {
			reply = `Want a clean Round 1 sign-off from ${speaker}? Come with proof on ${gatesList} and state your trade-offs upfront instead of hiding them. ${voice.poke.verifying}${peerNote}`;
		} else if (/\b(clash|disagree|rival|butt heads|teammate|argue|tension|crew)\b/.test(lower)) {
			const rivalTarget = peer ?? (ctx.persona.id === 'rainmaker' ? 'NeckBeard' : 'RainMaker');
			reply = `Healthy tension is how the Crew stays sharp. With ${rivalTarget}, we pull from opposite sides - my focus is ${ctx.persona.roleSummary.toLowerCase()} while they push their own gates. That friction catches blind spots before code ships.`;
		} else if (/\b(roast|critique|brutal|honest|tear apart)\b/.test(lower)) {
			const roastLine = interpolateTemplate(
				ctx.banterLevel === 'unhinged-lite' ? voice.roastUnhinged : voice.roastPlayful,
				ctx.metrics
			);
			reply = `You asked for honest feedback from ${speaker}: ${roastLine} Tell me the exact design or diff you are considering and I will judge it against ${gatesList}.`;
		} else {
			const variants = [
				`Speaking as ${speaker} (${ctx.persona.squad}): looking at "${trimmedMsg.slice(0, 90)}", my first lens is ${domain}. Before I sign off, I will ask whether it clears ${gatesList}.${peerNote}`,
				`${speaker} here. On "${trimmedMsg.slice(0, 90)}" - remember my lane: ${ctx.persona.roleSummary} ${voice.watercoolerQuip}${peerNote}`,
				`Good question for ${speaker}. Through the ${domain} lens, the fastest way to make progress is locking ${gatesList} early so we do not burn retries later.${peerNote}`,
			];
			const idx = Math.abs((ctx.seed ?? trimmedMsg.length) % variants.length);
			reply = variants[idx];
		}

		return {
			promptLabel: trimmedMsg.slice(0, 220),
			reply,
		};
	}

	// Watercooler cross-persona line
	const peer = ctx.targetPersona ? activeVoiceName(ctx.targetPersona) : 'the squad';
	return {
		promptLabel: `Watercooler: ${speaker} & ${peer}`,
		reply: `${speaker} to ${peer}: "${voice.watercoolerQuip}"`,
	};
}

// ---------------------------------------------------------------------------
// Deterministic Weekly Superlative Badges (INV-CREW-FUN-01 Non-VV)
// ---------------------------------------------------------------------------

/**
 * Compute deterministic weekly superlative fun badges grounded strictly in audited metrics.
 * Never alters VV, CIS, or efficiency rankings.
 */
export function computeWeeklySuperlatives(
	byPersona: Readonly<Record<string, UnifiedPersonaResult>>
): CrewWeeklySuperlative[] {
	const entries = Object.values(byPersona);
	if (entries.length === 0) return [];

	const awards: CrewWeeklySuperlative[] = [];

	// 1. Most Scope Killed
	const scopeWinner = [...entries]
		.filter((e) => e.auditedMetrics.specialtyCounters.bloatCutUsd > 0)
		.sort(
			(a, b) =>
				b.auditedMetrics.specialtyCounters.bloatCutUsd -
					a.auditedMetrics.specialtyCounters.bloatCutUsd || a.personaId.localeCompare(b.personaId)
		)[0];
	if (scopeWinner) {
		awards.push({
			id: 'most_scope_killed',
			title: 'Most Scope Killed',
			personaId: scopeWinner.personaId,
			metricLabel: `$${Math.round(scopeWinner.auditedMetrics.specialtyCounters.bloatCutUsd)} bloat cut`,
			nonVvBadge: true,
		});
	}

	// 2. Cleanest First Pass (requires >= 3 evaluated slices for statistical honesty)
	const cleanWinner = [...entries]
		.filter(
			(e) =>
				e.auditedMetrics.firstPassGateEvaluatedCount >= 3 &&
				e.auditedMetrics.firstPassGateRatePct !== null
		)
		.sort(
			(a, b) =>
				(b.auditedMetrics.firstPassGateRatePct ?? 0) -
					(a.auditedMetrics.firstPassGateRatePct ?? 0) ||
				b.auditedMetrics.firstPassGateEvaluatedCount -
					a.auditedMetrics.firstPassGateEvaluatedCount ||
				a.personaId.localeCompare(b.personaId)
		)[0];
	if (cleanWinner && cleanWinner.auditedMetrics.firstPassGateRatePct !== null) {
		awards.push({
			id: 'cleanest_first_pass',
			title: 'Cleanest First Pass',
			personaId: cleanWinner.personaId,
			metricLabel: `${cleanWinner.auditedMetrics.firstPassGateRatePct.toFixed(0)}% (${cleanWinner.auditedMetrics.firstPassGatePassedCount}/${cleanWinner.auditedMetrics.firstPassGateEvaluatedCount})`,
			nonVvBadge: true,
		});
	}

	// 3. Highest Token Appetite
	const tokenWinner = [...entries]
		.filter((e) => e.auditedMetrics.grossTokens > 0)
		.sort(
			(a, b) =>
				b.auditedMetrics.grossTokens - a.auditedMetrics.grossTokens ||
				a.personaId.localeCompare(b.personaId)
		)[0];
	if (tokenWinner) {
		awards.push({
			id: 'highest_token_appetite',
			title: 'Highest Token Appetite',
			personaId: tokenWinner.personaId,
			metricLabel: `${formatCompactTokens(tokenWinner.auditedMetrics.grossTokens)} tokens`,
			nonVvBadge: true,
		});
	}

	// 4. Most Brutal Save
	const saveWinner = [...entries]
		.filter(
			(e) =>
				e.auditedMetrics.specialtyCounters.vectorsBlocked +
					e.auditedMetrics.specialtyCounters.rootCausesResolved >
				0
		)
		.sort((a, b) => {
			const aScore =
				a.auditedMetrics.specialtyCounters.vectorsBlocked +
				a.auditedMetrics.specialtyCounters.rootCausesResolved;
			const bScore =
				b.auditedMetrics.specialtyCounters.vectorsBlocked +
				b.auditedMetrics.specialtyCounters.rootCausesResolved;
			return bScore - aScore || a.personaId.localeCompare(b.personaId);
		})[0];
	if (saveWinner) {
		const count =
			saveWinner.auditedMetrics.specialtyCounters.vectorsBlocked +
			saveWinner.auditedMetrics.specialtyCounters.rootCausesResolved;
		awards.push({
			id: 'most_brutal_save',
			title: 'Most Brutal Save',
			personaId: saveWinner.personaId,
			metricLabel: `${count} critical saves`,
			nonVvBadge: true,
		});
	}

	return awards;
}
