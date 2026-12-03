# Delegation through Paseo

Worker stays a thin coordination layer: simple status/file queries, remote publication, and reporting stay in Worker; substantive research, planning, debugging, review, environment setup, implementation, and authorized Wiki work are delegated to one persistent Paseo Orchestrator per Ticket.

## Worker procedure

Write the original task, authorization, constraints, and needed source context to a UTF-8 file, then run the binding script with the Ticket ID and directory:

```sh
node <plugin>/scripts/paseo-agent.mjs ensure --state <stateDir> --ticket <ticketId> \
  --directory <ticketDirectory> --title '<task title>' --prompt-file <task-file>
node <plugin>/scripts/paseo-agent.mjs wait --state <stateDir> --ticket <ticketId> --seconds 1200
node <plugin>/scripts/paseo-agent.mjs send --state <stateDir> --ticket <ticketId> \
  --request <input-or-ci-result-id> --prompt-file <follow-up-file>
node <plugin>/scripts/paseo-agent.mjs status --state <stateDir> --ticket <ticketId>
```

## Workflow & Responsibilities

- **Creation & continuation**: `ensure` creates the Ticket's Paseo binding once (and automatically unarchives/reloads it after a reclaimed worktree is restored); subsequent calls reuse the binding without sending a duplicate task. `send` continues the same conversation when idle; pass a unique `--request` ID (e.g. source input or CI run ID) for deduplication. On an uncertain receipt (`dispatching`), inspect history before retrying — never blind-resend.
- **Waiting**: Run `wait` as a DSH background job so completion wakes Worker; never poll in a loop. The adapter waits for running descendants when the Orchestrator yields for subagent notifications. On timeout, inspect `status` before starting another bounded wait.
- **Role boundaries**:
  - **Paseo Orchestrator** owns substantive investigation, planning, implementation, local tests, self-review, and small local commits with the configured Git identity.
  - **Worker** checks branch, `git status`, recent commits, and necessary diff statistics; pushes the assigned branch; manages Issue/PR/reviews; dispatches remote CI for the actual SHA; forwards CI failures and review feedback to the same Orchestrator; and replies through the source channel. Do not rerun the Orchestrator's tests or repeat its work. Research/Wiki tasks need no PR unless repository changes are required.
- **Failures & manual takeover**: Require a completion or blocker report; idle alone is not success. Report missing profiles, quota/authentication errors, or unavailable Agents honestly without silently switching model/account or taking over delegated work. During manual Paseo takeover, hold the Ticket; before resuming, read recent activity and reconcile scope and commits.
- **Observability**: Use read-only Paseo MCP tools only for targeted status/activity inspection — always perform creation, follow-ups, and stopping through `paseo-agent.mjs` to preserve workspace binding and duplicate-dispatch safety.
