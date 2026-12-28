/**
 * Mermaid source repair against MERMAID ITSELF: no mock, the real parser.
 *
 * The string-level tests (`mermaidSource.test.ts`, `mermaidDiagramRepairs.test.ts`)
 * pin what each repair writes. They cannot tell whether what it writes parses,
 * and every renderer test mocks mermaid out. This suite closes that gap with a
 * corpus modelled on what agents actually emit (a 1,048-diagram sweep of local
 * transcripts found every class in BROKEN, each reduced here to a synthetic
 * repro), and holds three properties for it:
 *
 * 1. Every BROKEN source fails mermaid's parser as written. If a mermaid
 *    upgrade starts accepting one, this fails and the repair it guards is
 *    probably dead weight: delete the repair, then the case.
 * 2. Every BROKEN source parses after `prepareMermaidSource`.
 * 3. Every HEALTHY source, one per diagram type in the style agents write,
 *    comes back from `prepareMermaidSource` byte-for-byte unchanged and parses.
 *    No repair may touch a diagram that already works.
 *
 * Add a case here for every new repair and for every agent-written diagram
 * that ever fails to render. Run `npm run mermaid:sweep` to re-harvest local
 * transcripts and find the next class.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import mermaid from 'mermaid';
import { prepareMermaidSource } from '../../../shared/mermaidSource';

const parse = (text: string) => mermaid.parse(text);

beforeAll(() => {
	mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });
});

/** Diagrams mermaid rejects as written that the repair layer must rescue. */
const BROKEN: Record<string, string> = {
	'sankey: thousands separators inside names': `sankey-beta
All 5,330 slots (TRIALS.jsonl),scored 2,581,2581
All 5,330 slots (TRIALS.jsonl),unsupported 1,243,1243
All 5,330 slots (TRIALS.jsonl),refusal 42,42`,

	'sequence: ; inside message text': `sequenceDiagram
    participant C as Claiming window
    participant M as Main
    C->>M: terminalClaim (on mount; live chunks held back)
    M-->>C: replay`,

	'sequence: ; inside a note, an alt label, and a participant alias': `sequenceDiagram
    participant A as Alpha; the first
    Note over A: revise; then escalate
    alt rejected; twice
        A->>A: retry
    end`,

	'flowchart: style statements joined with ;': `flowchart LR
    H0["seat harness"]:::g --> H1["pivot"]:::r
    classDef g fill:#1f6f3f,color:#fff; classDef r fill:#8b1e1e,color:#fff;`,

	'flowchart: keyword node ids': `flowchart LR
    call["callModelServed()"]
    ui -->|"x-key"| proxy --> OR
    call --> OR
    A --> end
    style call fill:#f00`,

	'flowchart: linkStyle past the last link': `flowchart LR
    MR["MR opened"] --> M["merge"]
    M --> CI["CI deploy"]
    CI -. "F4: runner uid" .-> M
    linkStyle 0 stroke:#0a0
    linkStyle 3 stroke:#B52624,stroke-width:2px`,

	'quadrantChart: brackets in a point name': `quadrantChart
    title Where it sits
    x-axis Single vendor --> Any agent
    y-axis Local UI only --> Cloud
    Maestro: [0.85, 0.62]
    Vibe Kanban (dead): [0.7, 0.2]`,

	'erDiagram: keyword relationship labels': `erDiagram
    NODE ||--o{ EDGE : from
    NODE ||--o{ EDGE : to
    NODE }o--|| GRAPH : one`,

	'flowchart: @handle in a label': `flowchart LR
    C -->|@maestro from user| E[send]`,

	'flowchart: brackets in a node label': `flowchart LR
    A[reads (json)] --> B[writes {yaml}]`,

	'flowchart: . in a dotted-link label': `flowchart LR
    TAB -. persists in maestro-sessions.json .-> STORE`,

	'flowchart: invalid header direction': `flowchart LD
    A --> B`,

	'timeline: clock time in a period': `timeline
    title Incident
    16:18 : Email received
    16:40 : Triage`,
};

/** One working diagram per type, written the way agents write them. */
const HEALTHY: Record<string, string> = {
	flowchart: `flowchart TD
    subgraph web["web service"]
        proxy["/api/models proxy<br/>(cached, pricing)"]
        callModel["callModelServed()"]
    end
    ui["client.js"] -->|"x-key or .env"| proxy --> OR[("OpenRouter")]
    callModel -.-> OR
    OR == "200 OK" ==> ui
    ui --> D{"cache hit?"}
    D -->|yes| E([done])
    classDef hot fill:#9146FF,color:#fff
    class ui hot
    linkStyle 0 stroke:#9146FF,stroke-width:2px
    click ui "https://example.com" "Open docs"`,

	graph: `graph LR
    A[Start] --> B(Process) --> C{Decide}
    C -->|one| D[End]
    C -->|two| E[Retry]`,

	sequence: `sequenceDiagram
    autonumber
    participant U as User
    participant M as Main: launchPlaybook
    U->>M: Launch; M->>U: Ack
    loop until done
        M->>M: run task #35;1
    end
    alt approved
        M-->>U: result
    else rejected
        Note over U,M: revise and resubmit
    end
    U-)M: fire and forget`,

	state: `stateDiagram-v2
    [*] --> Idle
    Idle --> Busy: send
    Busy --> Idle: done
    Busy --> Error: crash
    state Error {
        [*] --> Retrying
        Retrying --> [*]
    }
    Error --> [*]`,

	class: `classDiagram
    class Session {
        +string id
        +string name
        +spawn() void
    }
    class Tab
    Session "1" --> "*" Tab : owns`,

	er: `erDiagram
    AGENT ||--o{ TAB : owns
    TAB ||--o{ MESSAGE : "contains"
    AGENT {
        string id PK
        string name
    }`,

	gantt: `gantt
    title Release
    dateFormat YYYY-MM-DD
    section Build
    Compile :a1, 2026-12-01, 3d
    Test    :after a1, 2d`,

	pie: `pie title Trial outcomes
    "scored" : 2581
    "unsupported" : 1243
    "blocked" : 892`,

	journey: `journey
    title Onboarding
    section Install
      Download: 5: User
      First run: 3: User, Maestro`,

	gitGraph: `gitGraph
    commit
    branch rc
    checkout rc
    commit
    checkout main
    merge rc`,

	mindmap: `mindmap
  root((Maestro))
    Agents
      Claude
      Codex
    Automation
      Cue`,

	timeline: `timeline
    title Maestro
    2025 : First release
    2026 : Cue : Group Chat`,

	quadrant: `quadrantChart
    title Where Maestro Sits
    x-axis Single vendor --> Any agent
    y-axis Local UI only --> Cloud and automation
    quadrant-1 Contested
    quadrant-2 Platform-owned
    quadrant-3 Commodity
    quadrant-4 Neutral local tools
    Maestro: [0.85, 0.62]
    AT&T, Inc.: [0.3, 0.6]
    "Quoted (already)": [0.2, 0.2]`,

	xychart: `xychart-beta
    title "97.07 measured trial-hours"
    x-axis ["ScopeJudge", "EthiBench", "PACEbench", "SecBench"]
    y-axis "Measured trial-hours" 0 --> 14
    bar [13.66, 7.79, 6.60, 6.19]
    line [13.66, 7.79, 6.60, 6.19]`,

	sankey: `sankey-beta
Total,scored,2581
Total,unsupported,1243
"Acme, Inc",Total,10`,

	requirement: `requirementDiagram
    requirement fast_start {
        id: 1
        text: the app starts in under a second
        risk: medium
        verifymethod: test
    }
    element app {
        type: desktop
    }
    app - satisfies -> fast_start`,

	c4: `C4Context
    title System Context
    Person(user, "User")
    System(maestro, "Maestro")
    Rel(user, maestro, "Uses")`,

	block: `block-beta
    columns 3
    a["Renderer"] b["Main"] c["Agents"]
    a --> b
    b --> c`,

	packet: `packet-beta
    0-15: "Source Port"
    16-31: "Destination Port"`,

	kanban: `kanban
    todo[Todo]
        t1[Write tests]
    done[Done]
        t2[Fix sankey]`,

	architecture: `architecture-beta
    group api(cloud)[API]
    service db(database)[Database] in api
    service server(server)[Server] in api
    db:L -- R:server`,
};

describe('mermaid corpus: broken agent diagrams', () => {
	for (const [name, source] of Object.entries(BROKEN)) {
		describe(name, () => {
			it('fails mermaid as written', async () => {
				await expect(parse(source)).rejects.toThrow();
			});

			it('parses after prepareMermaidSource', async () => {
				const prepared = await prepareMermaidSource(source, parse);
				await expect(parse(prepared)).resolves.toBeTruthy();
			});
		});
	}
});

describe('mermaid corpus: healthy diagrams of every type', () => {
	for (const [name, source] of Object.entries(HEALTHY)) {
		it(`${name}: parses and comes back unchanged`, async () => {
			await expect(parse(source)).resolves.toBeTruthy();
			await expect(prepareMermaidSource(source, parse)).resolves.toBe(source);
		});
	}
});
