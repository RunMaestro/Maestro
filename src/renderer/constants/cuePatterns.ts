export interface CuePattern {
	id: string;
	name: string;
	description: string;
	explanation: string;
	yaml: string;
}

export const CUE_PATTERNS: CuePattern[] = [
	{
		id: 'startup',
		name: 'Startup',
		description: 'Run once when the application starts',
		explanation:
			'Fires a single time when the Maestro application launches. Perfect for workspace setup, dependency installation, or health checks. Does not re-fire on YAML hot-reload or when toggling Cue on/off.',
		yaml: `subscriptions:
  - name: "Initialize Workspace"
    event: app.startup
    prompt_file: prompts/workspace-init.md
    enabled: true
`,
	},
	{
		id: 'heartbeat-task',
		name: 'Heartbeat',
		description: 'Single agent on a recurring timer',
		explanation:
			'Runs a prompt on a fixed interval (e.g. every 60 minutes). Fires immediately on start, then repeats. Great for periodic maintenance, status checks, or recurring reports. Adjust interval_minutes and point prompt to your markdown file.',
		yaml: `subscriptions:
  - name: "Heartbeat Task"
    event: time.heartbeat
    interval_minutes: 60
    prompt_file: prompts/scheduled-task.md
    enabled: true
`,
	},
	{
		id: 'scheduled-times',
		name: 'Scheduled',
		description: 'Run at specific times and days',
		explanation:
			'Fires at exact clock times on specific days of the week. Unlike heartbeat (every N minutes), scheduled triggers use schedule_times for HH:MM times and optional schedule_days to limit to certain days. Perfect for morning standups, end-of-day reports, or weekly maintenance.',
		yaml: `subscriptions:
  - name: "Morning Standup"
    event: time.scheduled
    schedule_times:
      - "09:00"
    schedule_days:
      - mon
      - tue
      - wed
      - thu
      - fri
    prompt_file: prompts/standup.md
    enabled: true
`,
	},
	{
		id: 'file-enrichment',
		name: 'File Enrichment',
		description: 'React to file changes',
		explanation:
			'Triggers whenever files matching the watch glob are created or modified. Use for auto-generating docs, running linters, updating tests, or enriching files with metadata. Adjust the watch pattern to target specific directories or file types.',
		yaml: `subscriptions:
  - name: "File Enrichment"
    event: file.changed
    watch: "src/**/*"
    prompt_file: prompts/enrich.md
    enabled: true
`,
	},
	{
		id: 'reactive',
		name: 'Reactive',
		description: 'Trigger on agent completion',
		explanation:
			'Fires when a specific agent session finishes its work. Use to chain agents - e.g. run tests after code generation, or deploy after tests pass. Set source_session to the name of the agent you want to react to.',
		yaml: `subscriptions:
  - name: "React to Completion"
    event: agent.completed
    source_session: "trigger-session"
    prompt_file: prompts/react.md
    enabled: true
`,
	},
	{
		id: 'research-swarm',
		name: 'Research Swarm',
		description: 'Fan-out to multiple agents, fan-in to synthesize',
		explanation:
			'Sends the same prompt to multiple agents in parallel (fan-out), then waits for all to finish before running a synthesis prompt (fan-in). Perfect for research, competitive analysis, or getting diverse perspectives on a problem.',
		yaml: `# Orchestrator session: fans out research, then synthesizes
subscriptions:
  - name: "Fan-out Research"
    event: time.heartbeat
    interval_minutes: 1440  # Daily
    prompt_file: prompts/research-question.md
    fan_out:
      - "researcher-1"
      - "researcher-2"
      - "researcher-3"
    enabled: true

  - name: "Synthesize Results"
    event: agent.completed
    source_session:
      - "researcher-1"
      - "researcher-2"
      - "researcher-3"
    prompt_file: prompts/synthesize.md
    enabled: true
`,
	},
	{
		id: 'sequential-chain',
		name: 'Sequential Chain',
		description: 'Agent A \u2192 Agent B \u2192 Agent C pipeline',
		explanation:
			'Creates a multi-step pipeline where each agent triggers the next via agent.completed events. The first session starts on a timer; subsequent sessions each listen for the previous one to finish. Each session needs its own cue.yaml - commented sections show what goes where.',
		yaml: `# Session A config:
subscriptions:
  - name: "Step 1"
    event: time.heartbeat
    interval_minutes: 120
    prompt_file: prompts/step-1.md
    enabled: true

# Session B config (separate .maestro/cue.yaml):
# subscriptions:
#   - name: "Step 2"
#     event: agent.completed
#     source_session: "session-a"
#     prompt_file: prompts/step-2.md

# Session C config (separate .maestro/cue.yaml):
# subscriptions:
#   - name: "Step 3"
#     event: agent.completed
#     source_session: "session-b"
#     prompt_file: prompts/step-3.md
`,
	},
	{
		id: 'debate',
		name: 'Debate',
		description: 'Two agents take turns, moderator synthesizes',
		explanation:
			'Fans out a topic to two opposing agents (pro/con), then synthesizes their arguments once both finish. Use for decision-making, design reviews, or any scenario where you want contrasting perspectives before reaching a conclusion.',
		yaml: `# Moderator session: kicks off debate, synthesizes at end
subscriptions:
  - name: "Start Debate"
    event: time.heartbeat
    interval_minutes: 1440
    prompt_file: prompts/debate-topic.md
    fan_out:
      - "debater-pro"
      - "debater-con"
    enabled: true

  - name: "Synthesize Debate"
    event: agent.completed
    source_session:
      - "debater-pro"
      - "debater-con"
    prompt_file: prompts/debate-synthesis.md
    enabled: true
`,
	},
	{
		id: 'pr-review',
		name: 'PR Review',
		description: 'Auto-review new GitHub pull requests',
		explanation:
			'Polls GitHub for new pull requests at a configurable interval. Filters let you skip drafts, bot PRs, or target specific labels. Set repo to the repository to watch (owner/name): the trigger never runs without it. Reference {{CUE_NEW_COMMENTS}} in your prompt to receive comments posted since the last fire when re-trigger is enabled.',
		yaml: `subscriptions:
  - name: "Review New PRs"
    event: github.pull_request
    # repo: "owner/repo"  # required - uncomment and set your repository; the trigger never runs without it
    poll_minutes: 5
    # retrigger_on_comments: true   # re-fire on new activity (comments, edits, reviews)
    # max_notifications: 10         # per-PR cap on re-fires (0 = unlimited)
    prompt_file: prompts/pr-review.md
    filter:
      author: "!dependabot[bot]"
      draft: false
    enabled: true
`,
	},
	{
		id: 'issue-triage',
		name: 'Issue Triage',
		description: 'Auto-triage new GitHub issues',
		explanation:
			'Polls GitHub for new issues and runs a triage prompt against each one. Useful for auto-labeling, prioritizing, assigning, or responding to incoming issues. Set repo to the repository to watch (owner/name): the trigger never runs without it. Add filters to narrow by label, author, or other fields. Reference {{CUE_NEW_COMMENTS}} in your prompt to receive comments posted since the last fire when re-trigger is enabled.',
		yaml: `subscriptions:
  - name: "Triage New Issues"
    event: github.issue
    # repo: "owner/repo"  # required - uncomment and set your repository; the trigger never runs without it
    poll_minutes: 10
    # retrigger_on_comments: true   # re-fire on new activity (comments, edits, labels)
    # max_notifications: 10         # per-issue cap on re-fires (0 = unlimited)
    prompt_file: prompts/issue-triage.md
    enabled: true
`,
	},
	{
		id: 'label-routing',
		name: 'Label Routing',
		description: 'Run an agent the moment a label lands on a PR or issue',
		explanation:
			'Watches GitHub label activity and fires when a label is added, so applying a label becomes the button that starts the work. Set repo to the repository to watch (owner/name), since the trigger never runs without it. Choose whether to watch pull requests, issues, or both, and list the labels that should fire (omit gh_labels to fire on any label). {{CUE_GH_LABEL}} carries the label that landed and {{CUE_GH_LABEL_ACTOR}} carries who applied it. Labels already present when the subscription is first saved never fire - only new ones do.',
		yaml: `subscriptions:
  - name: "Work Labeled PRs"
    event: github.label
    # repo: "owner/repo"  # required - uncomment and set your repository; the trigger never runs without it
    gh_label_target: pr   # pr | issue | both (default: both)
    gh_labels:
      - "ready-to-merge"
    poll_minutes: 2
    prompt_file: prompts/labeled-pr.md
    enabled: true
`,
	},
	{
		id: 'task-queue',
		name: 'Task Queue',
		description: 'Process pending markdown tasks from a directory',
		explanation:
			'Watches markdown files for unchecked task items (- [ ]) and processes them one at a time. Template variables like {{CUE_TASK_FILE}} and {{CUE_TASK_LIST}} are available in your prompt so the agent knows exactly what to work on.',
		yaml: `subscriptions:
  - name: "Process Task Queue"
    event: task.pending
    watch: "tasks/**/*.md"
    poll_minutes: 1
    prompt_file: prompts/process-task.md
    enabled: true

# Template variables available in your prompt:
#   {{CUE_TASK_FILE}}      - Full path to the file with pending tasks
#   {{CUE_TASK_FILE_NAME}} - File name (e.g., "sprint-tasks.md")
#   {{CUE_TASK_COUNT}}     - Number of unchecked tasks found
#   {{CUE_TASK_LIST}}      - Formatted list of pending tasks with line numbers
#   {{CUE_TASK_CONTENT}}   - Full file content (truncated to 10K chars)
`,
	},
	{
		id: 'cli-trigger',
		name: 'CLI Trigger',
		description: 'On-demand trigger via maestro-cli',
		explanation:
			'Fires only when explicitly triggered from the command line with `maestro-cli cue trigger <name>`. Supports an optional `--prompt` flag to override or supply the prompt at invocation time. Ideal for deployment scripts, CI/CD integration, or ad-hoc automation.',
		yaml: `subscriptions:
  - name: "deploy"
    event: cli.trigger
    prompt: "Run the deployment pipeline for the current branch"
    enabled: true

# Usage:
#   maestro-cli cue trigger deploy
#   maestro-cli cue trigger deploy --prompt "Deploy to staging only"
#
# Template variables available in your prompt:
#   {{CUE_CLI_PROMPT}} - The prompt text passed via --prompt flag (empty if not provided)
`,
	},
	{
		id: 'presence-return',
		name: 'Welcome Back',
		description: 'Catch up when you return to the machine',
		explanation:
			'Fires when you come back to this machine (unlock, or your first keystroke after going idle) after being away at least `away_minutes`. Add `settle_minutes` to wait until you have actually sat back down, so a quick glance at the screen does not fire it. Pair it with `presence.leave` to post an away status when you step out.',
		yaml: `subscriptions:
  - name: "welcome back"
    event: presence.return
    away_minutes: 30      # ignore coffee breaks
    settle_minutes: 2     # 0 or omitted = fire on the first sign of use
    prompt: "I was away for {{CUE_AWAY_MINUTES}} minutes. Summarize what changed in this project since {{CUE_AWAY_SINCE}}."
    enabled: true

  - name: "stepped away"
    event: presence.leave
    away_minutes: 15
    prompt: "I stepped away. Pause anything that needs my review and leave a status note."
    enabled: true

# Template variables available in your prompt:
#   {{CUE_AWAY_MINUTES}}    - Whole minutes you were away
#   {{CUE_AWAY_SINCE}}      - When the absence began (your last input)
#   {{CUE_PRESENCE_REASON}} - unlock / input (return) or lock / idle / suspend (leave)
`,
	},
	{
		id: 'power-source',
		name: 'Battery and Mains',
		description: 'Act when this computer is unplugged or plugged in',
		explanation:
			'`power.battery` fires when this computer switches to battery, `power.ac` when it is back on mains power. Each fires once per change, after the new source has lasted two minutes, so a bumped cable does nothing. Starting Maestro on battery is not a change. `power.battery` never waits for power, so Save battery does not stop it.',
		yaml: `subscriptions:
  - name: "unplugged"
    event: power.battery
    prompt: "This computer switched to battery at {{CUE_POWER_CHANGED_AT}}. Stop the dev server and any background build you started."
    enabled: true

  - name: "plugged in"
    event: power.ac
    prompt: "This computer is on mains power again. Run the full test suite and report what fails."
    enabled: true

# Template variables available in your prompt:
#   {{CUE_POWER_SOURCE}}     - battery or ac
#   {{CUE_POWER_CHANGED_AT}} - When the power source changed
`,
	},
	{
		id: 'agent-idle',
		name: 'When Idle',
		description: 'Give an agent its next job when it runs out of work',
		explanation:
			'Fires once when the agent has had no turn, Auto Run, queued message or Cue run for `idle_minutes`. Work this trigger starts does not fire it again, so it cannot loop: it is ready again after the agent does something else. Use `system.wake` to act when the computer itself wakes from sleep.',
		yaml: `subscriptions:
  - name: "next backlog item"
    event: agent.idle
    idle_minutes: 5
    prompt: "You have had no work since {{CUE_IDLE_SINCE}}. Take the next open item from BACKLOG.md and finish it."
    enabled: true

  - name: "sync after sleep"
    event: system.wake
    min_sleep_minutes: 60   # ignore short naps
    prompt: "This computer slept for {{CUE_SLEEP_MINUTES}} minutes. Fetch the remote and summarize what changed on main."
    enabled: true

# Template variables available in your prompt:
#   {{CUE_IDLE_MINUTES}} / {{CUE_IDLE_SINCE}}  - How long the agent has been idle, and since when
#   {{CUE_SLEEP_MINUTES}} / {{CUE_SLEPT_AT}}   - How long the computer slept, and since when
`,
	},
	{
		id: 'webhook-received',
		name: 'Webhook',
		description: 'Trigger from any external service over HTTP',
		explanation:
			'Maestro runs a local HTTP listener (default port 17997, loopback only) that turns an inbound POST into a Cue run. Any service that can send a webhook works: GitHub, GitLab, Slack, CI systems, your own scripts. Every subscription needs a secret - set `secret_env` to keep the value out of the committed cue.yaml. Use `signature_header` for senders that sign the body (GitHub, GitLab) instead of presenting the secret directly. Filters read the payload, so one endpoint can drive different pipelines per event type. To take deliveries from the internet, point a tunnel (ngrok, cloudflared) or a reverse proxy at the loopback port rather than binding it publicly.',
		yaml: `subscriptions:
  - name: "pr-opened"
    event: webhook.received
    webhook:
      path: gh-pr
      secret_env: GH_WEBHOOK_SECRET
      signature_header: X-Hub-Signature-256
    filter:
      webhook_event: pull_request
      body.action: opened
    prompt: |
      A pull request was just opened. Review it.

      {{CUE_WEBHOOK_BODY}}
    enabled: true

# Delivery URL:
#   POST http://127.0.0.1:17997/cue/gh-pr
#
# Without signature_header, the sender presents the secret instead:
#   X-Maestro-Cue-Secret: <secret>   (or  Authorization: Bearer <secret>)
#
# Override the listener with MAESTRO_CUE_WEBHOOK_PORT / MAESTRO_CUE_WEBHOOK_HOST.
#
# Template variables available in your prompt:
#   {{CUE_WEBHOOK_BODY}}        - Payload, pretty-printed JSON (raw text if not JSON)
#   {{CUE_WEBHOOK_EVENT}}       - Vendor event name (e.g. "pull_request")
#   {{CUE_WEBHOOK_PATH}}        - Path segment the delivery arrived on
#   {{CUE_WEBHOOK_DELIVERY_ID}} - Vendor delivery id
#   {{CUE_WEBHOOK_HEADERS}}     - Request headers, secrets redacted
`,
	},
];
