/** Default YAML template shown when no cue.yaml file exists yet. */
export const CUE_YAML_TEMPLATE = `# .maestro/cue.yaml
# Define event-driven subscriptions for your agents.
#
# subscriptions:
#   - name: "initialize workspace"
#     event: app.startup
#     prompt: prompts/workspace-init.md
#     enabled: true
#
#   - name: "code review on change"
#     event: file.changed
#     watch: "src/**/*.ts"
#     prompt: prompts/review.md
#     enabled: true
#
#   - name: "hourly security audit"
#     event: time.heartbeat
#     interval_minutes: 60
#     prompt: prompts/security-audit.md
#     enabled: true
#
#   - name: "deploy after tests pass"
#     event: agent.completed
#     source_session: "test-runner"
#     prompt: prompts/deploy.md
#     enabled: true
#
#   - name: "review new PRs"
#     event: github.pull_request
#     repo: owner/name             # required: set your repository; never runs without it
#     poll_minutes: 5
#     # retrigger_on_comments: true   # re-fire when a PR receives new activity
#     # max_notifications: 10         # per-PR cap on re-fires (0 = unlimited)
#     prompt: prompts/pr-review.md    # reference {{CUE_NEW_COMMENTS}} for comment context
#     enabled: true
#
#   - name: "triage issues"
#     event: github.issue
#     repo: owner/name             # required: set your repository; never runs without it
#     poll_minutes: 10
#     # retrigger_on_comments: true   # re-fire when an issue receives new activity
#     # max_notifications: 10         # per-issue cap on re-fires (0 = unlimited)
#     prompt: prompts/issue-triage.md # reference {{CUE_NEW_COMMENTS}} for comment context
#     enabled: true
#
#   - name: "work labeled PRs"
#     event: github.label
#     repo: owner/name             # required: set your repository; never runs without it
#     gh_label_target: pr          # pr | issue | both (default both)
#     gh_labels: ["ready-to-merge"] # omit to fire on any label
#     poll_minutes: 2
#     prompt: prompts/labeled-pr.md  # {{CUE_GH_LABEL}} is the label that landed
#     enabled: true
#
#   - name: "process task queue"
#     event: task.pending
#     watch: "tasks/**/*.md"
#     poll_minutes: 1
#     prompt: prompts/process-task.md
#     enabled: true
#
#   - name: "deploy"
#     event: cli.trigger
#     prompt: "Run the deployment pipeline for the current branch"
#     enabled: true
#
#   - name: "welcome back"
#     event: presence.return       # or presence.leave
#     away_minutes: 30             # minimum absence (default 10)
#     settle_minutes: 2            # return only: 0 = fire on the first sign of use
#     prompt: prompts/catch-up.md  # {{CUE_AWAY_MINUTES}} / {{CUE_AWAY_SINCE}}
#     enabled: true
#
#   - name: "on battery"
#     event: power.battery         # or power.ac (plugged in again)
#     prompt: prompts/on-battery.md  # {{CUE_POWER_SOURCE}} / {{CUE_POWER_CHANGED_AT}}
#     enabled: true
#
#   - name: "sync after sleep"
#     event: system.wake
#     min_sleep_minutes: 60        # shortest sleep that fires (default 1)
#     prompt: prompts/sync.md      # {{CUE_SLEEP_MINUTES}} / {{CUE_SLEPT_AT}}
#     enabled: true
#
#   - name: "next backlog item"
#     event: agent.idle
#     idle_minutes: 5              # no work for this long (default 1)
#     prompt: prompts/next-item.md # {{CUE_IDLE_MINUTES}} / {{CUE_IDLE_SINCE}}
#     enabled: true
#
# settings:
#   timeout_minutes: 30
#   timeout_on_fail: break
#   max_concurrent: 1
#   max_concurrent_commands: 4   # optional: separate lane for action: command
#   queue_size: 512
#   failure_alert_threshold: 3
`;
