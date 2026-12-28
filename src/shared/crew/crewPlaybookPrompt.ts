/**
 * Pure prompt builders for Crew-compatible Auto Run Playbooks.
 *
 * Zero Electron, Node, or React imports so both shared tests and renderer
 * wizard services can consume these helpers directly.
 */

const CREW_PLAYBOOK_DISCOVERY_ADDENDUM = `## Crew-Compatible Auto Run Playbook Mode

The user opted to generate a **Crew-compatible Auto Run Playbook** that orchestrates Crew personas across planning, decomposition, implementation waves, validation, and adversarial verification.

During this discovery conversation:
- Clarify target scope, affected modules/boundaries, and key technical risks.
- Identify which specialist domains are involved (core engineering, UI/UX, CI/infra/ops, cryptography/security, or documentation) and any preferred verification rigor or test commands.
- Keep discovery concise and do not delay readiness or add unnecessary rounds solely for Crew metadata.
- Continue following the required JSON response format on every turn.`;

const CREW_PLAYBOOK_GENERATION_ADDENDUM = `## Crew-Compatible Auto Run Playbook Requirements

The user selected **Crew-compatible Auto Run Playbook** mode. Structure the generated Auto Run markdown documents so an AI agent executes the work as a Crew-orchestrated workflow while strictly obeying every Maestro Auto Run rule above.

### Non-Negotiable Auto Run Rules
- **Every executable step MUST be a \`- [ ]\` checkbox.** Never leave planning, decomposition, implementation, or verification steps as prose-only sections.
- **Never emit human-only checkboxes.** Do not create \`- [ ]\` items that say "ask user", "visually verify", "manually test", "confirm with the team", or "get sign-off". Put genuinely human follow-ups as plain \`-\` bullets under a trailing \`## Manual Follow-Up (not executed by Auto Run)\` section.

### Required Crew Phase Architecture

1. **Phase 01: Crew Planning & Decomposition**
   - Include concrete \`- [ ]\` tasks invoking Crew planning personas:
     - \`RainMaker\` to lock scope, non-goals, and verifiable acceptance criteria.
     - \`PropellerHead\` to design modular boundaries, interface contracts, and disjoint file-ownership slices.
     - \`Hipster\` to produce UI/UX layout and interaction specs whenever UI work is in scope.
   - Include a \`- [ ]\` task to write a CrewFlashMob slice plan at \`.crew/flashmob/<slug>/plan.json\` and initialize \`.crew/flashmob/<slug>/board.md\` with wave ordering, disjoint file ownership per slice, and realistic \`recommendedMaxTurns\` budgets.
   - Keep Phase 01 fully autonomous (zero user input required) and include baseline scaffolding or runnable setup tasks where appropriate.

2. **Implementation Wave Phase(s) (Phase 02+)**
   - Break implementation into logical wave phase documents with concrete \`- [ ]\` tasks mapped to the matching engineering/domain Crew lanes:
     - \`NeckBeard\` for core application code, services, and state logic.
     - \`Hipster\` for UI/UX components, accessibility, and theme-token styling.
     - \`InfraSmith\` for CI/CD pipelines, build scripts, packaging, and infra/ops.
     - \`CipherPunk\` for cryptography boundaries, key handling, and agile envelopes.
     - \`StoryTeller\` for documentation, guides, and user-facing copy.
   - **Enforce the CrewFlashMob v0.8.10 guardrail explicitly in the tasks:** non-developer lanes (\`RainMaker\`, \`PropellerHead\`, \`EdgeLord\`, \`TinFoil\`, \`MeasureUp\`, \`UserChamp\`) NEVER modify application source code; they emit plans, specs, audits, or review findings while engineering lanes own code changes.
   - Instruct each implementation wave task to append a structured closed HTML post block (slice ID, owned files changed, verification command output) to \`.crew/flashmob/<slug>/board.md\` using the exact board protocol format below so Maestro Crew HQ Stage, Roster, and Model Efficacy parse execution automatically.

3. **Validation & Adversarial Verification Phase (Final Phase)**
   - Include concrete \`- [ ]\` tasks invoking cross-persona Crew verification:
     - \`EdgeLord\` for edge cases, race conditions, error paths, and automated regression tests.
     - \`TinFoil\` for security review, path containment, secret redaction, and fail-closed checks.
     - \`MeasureUp\` (performance/benchmarks) and \`UserChamp\` (end-to-end UX/usability verification) where relevant to the task.
   - Include a final \`- [ ]\` gate task that runs \`crew-flashmob board audit\` (when the \`crew-flashmob\` CLI is available) plus the project's full automated test, typecheck, and lint suites, resolving any blocking findings before completion.

### Required \`board.md\` Protocol Format (for Maestro Crew Parser)
- Start \`.crew/flashmob/<slug>/board.md\` with the exact v1 header line:
  \`<!-- crew-board:v1 flashmob=<slug> -->\`
- Append every update as a strictly monotonically numbered, closed HTML post block (never reuse or skip backward on \`N\`, and always close with \`<!-- /post -->\`):
  \`<!-- post N from=<handle> to=<target> -->\`
  \`...post body...\`
  \`<!-- /post -->\`
- Use Post 1 (\`<!-- post 1 from=coordinator to=all -->\`) to declare the roster line (\`Roster: @<handle> <role> ...\`), and emit per-worker coordinator briefs (\`from=coordinator to=<handle>\`) declaring \`You are <Persona> ...\`, \`You own: <paths>\`, and for verifiers \`Check these workers: <handles>\`.

### Runtime & Telemetry Compatibility
- Author tasks so they execute cleanly via either the \`crew-flashmob\` CLI or lazily loaded installed Crew persona skills (\`~/.claude/skills\`, \`~/.gemini/config/plugins\`, etc.) on demand without preloading all persona files.
- Preserve standard Crew telemetry artifacts under \`.crew/flashmob/<slug>/\` (\`plan.json\` and \`board.md\`) across phases.`;

/**
 * Returns the discovery-phase system prompt addendum when Crew-compatible
 * Auto Run Playbook mode is enabled.
 */
export function buildCrewPlaybookDiscoveryAddendum(): string {
	return CREW_PLAYBOOK_DISCOVERY_ADDENDUM;
}

/**
 * Returns the document-generation prompt addendum when Crew-compatible
 * Auto Run Playbook mode is enabled.
 */
export function buildCrewPlaybookGenerationAddendum(): string {
	return CREW_PLAYBOOK_GENERATION_ADDENDUM;
}
