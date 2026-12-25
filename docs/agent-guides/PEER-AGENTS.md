# Peer Agents, Consults, and the Delegation Graph

Guide to the code an agent touches when it works on peer grants (who may consult or delegate to whom), the consult budget, Group Leads, or the Delegation Graph. The Delegation Graph's feature notes live in [CLAUDE-FEATURES.md](../../CLAUDE-FEATURES.md); cross-agent `@mention` consults are indexed in `CLAUDE.md` under "Cross-agent consults".

## Commonly-reimplemented functions: peer agents, consults, and the Delegation Graph

These lines are part of the "Commonly-reimplemented functions" index in `CLAUDE.md`. They live here because `CLAUDE.md` is loaded into every session and has a size budget. The same rules apply: one line per entry, symbols and paths only, and the full entry under the same title in [CANONICAL-UTILITIES.md](CANONICAL-UTILITIES.md). `npm run docs:verify` checks these lines together with the `CLAUDE.md` index.

#### Cross-agent consults

- **The consultation budget setting (peer consults and delegations per user message):** `MAX_CONSULTATIONS_PER_TURN_SETTING`, `DEFAULT_MAX_CONSULTATIONS_PER_TURN`, `normalizeMaxConsultationsPerTurn()` in `src/shared/consultBudget.ts` (`0` is a real value; never `|| 25`)
- **Spending a consult chain's budget (the shared counter):** `spendConsultBudget()`, `readConsultBudgetSpent()`, `sweepExpiredChains()`, `newConsultChainId()` in `src/main/peer-consults/consult-budget.ts`; `isConsultChainId()` in `src/shared/consultBudget.ts` (fails closed; tests pass `dataDir`)
- **Which consult chain a spawned agent is in (`MAESTRO_CONSULT_CHAIN` / `MAESTRO_CONSULT_DEPTH`):** `readConsultChainEnv()`, `buildConsultChainEnv()`, `childConsultChain()`, `parseConsultChain()`, `withoutConsultChainEnv()`, `ConsultChain` in `src/shared/consultBudget.ts`
- **Which consult chain a turn ran in, after it ended:** `noteTurnConsultChain()`, `getTurnConsultChain()` in `src/main/peer-consults/running-chains.ts`
- **Admitting a consult or delegation (spend, refuse, place the target):** `admitConsult()` in `src/main/peer-consults/consult-budget.ts`; `admitCliConsult()` in `src/cli/services/consult-budget-guard.ts`; `describeConsultBudgetRefusal()` in `src/shared/consultBudget.ts`; `SpawnAgentOptions.consultChain`
- **Telling an agent what is left of its consult budget (the Peer Agents sentence):** `readConsultBudgetStatus(turn, options?)` in `src/main/peer-consults/consult-budget.ts`; `ConsultBudgetStatus`, `remainingConsultBudget()` in `src/shared/consultBudget.ts`; `PeerPromptOptions.budget` in `src/shared/peerAgents.ts`
- **The fleet's peer relationships as one directed graph (the Delegation Graph):** `buildDelegationGraph(scope, sessions)`, `edgeBetween()`, `isMutual()`, `delegationEdgeId()`, `connectedAgentIds()`, `delegationGraphStats()` in `src/shared/delegationGraph.ts` (calls `resolvePeerRoster()`; never restate precedence)
- **Where an agent sits on the Delegation Graph (saved per scope):** `useDelegationGraphLayout(scope)` in `src/renderer/components/DelegationGraph/useDelegationGraphLayout.ts`; `scopeStorageKey()`, `mergeSavedPositions()`, `prunePositions()` in `src/shared/delegationGraphLayout.ts` (never `saveNodePositions()`)
- **The Delegation Graph's layout names and edge line:** `nextDelegationLayout()`, `isDelegationLayoutType()` in `src/renderer/components/DelegationGraph/delegationLayoutTypes.ts`; `graphEdgeGeometry()` in `src/renderer/utils/graphEdgeGeometry.ts`
- **Drawing and arranging the Delegation Graph:** `<DelegationGraphModal>`, `<DelegationGraphView>`, `useDelegationGraphModel(scope)`, `arrangeDelegationGraph()`, `computeDelegationLayout()` in `src/renderer/components/DelegationGraph/`; `delegationRosterEquality()` in `src/renderer/stores/sessionEquality.ts`
- **Writing a relationship from the Delegation Graph:** `writeDelegationEdge()`, `deleteDelegationEdge()` in `src/renderer/services/delegationGraphEdits.ts`; `peerAgentEditsProblem()`, `resolveGrantedPeer()` in `src/shared/peerAgents.ts`; `<DelegationEdgeEditor>` in `src/renderer/components/DelegationGraph/`
- **A group's Group Lead (its gateway agent):** `groupLeadId()`, `resolveGroupLeads()`, `groupLedBy()`, `groupLeadProblem()`, `withGroupLead()` in `src/shared/groupLead.ts`; `<GroupLeadField>` in `src/renderer/components/GroupSettingsModal/GroupLeadField.tsx`
