# Delegation through Paseo

With the default configuration, Worker stays a thin coordination layer: simple status/file queries, remote publication, and reporting stay in Worker; substantive research, planning, debugging, review, environment setup, implementation, and authorized Wiki work are delegated to one persistent Paseo Orchestrator per Ticket.

## End-to-end delivery

Set `"ownsDelivery": true` in the deployment's `paseo.json` to select the end-to-end assignment prompt for newly launched Paseo agents. In the DSH panel, also save matching Worker instructions in `runtime/worker`, `runtime/work` and the team delivery section. Check any custom scope or communication rules that assign CI or publication to Worker. Saved prompt revisions apply on the next request. An existing Paseo conversation receives the updated boundaries in its next handoff.

In this mode, Worker acknowledges the request, packages the original context, publication identity, scope and acceptance criteria, and hands every task to the bound Paseo Orchestrator. Include the applicable deployment review, privacy, branch and delivery rules in the initial assignment and when continuing an older binding. The Orchestrator owns authorized push, CI/live verification, review and PR operations, including fixes and verification of the final SHA. Configure its repository-scoped Git helper and Forge CLI. Worker waits through the adapter, binds the returned PR and hands the outcome back through DSH. Forward genuinely new human input once. Keep routine CI progress within Paseo. Merges stay with the human.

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
- **Default role boundaries** (without `ownsDelivery`):
  - **Paseo Orchestrator** owns substantive investigation, planning, implementation, local tests, self-review, and small local commits with the configured Git identity.
  - **Worker** checks branch, `git status`, recent commits, and necessary diff statistics; pushes the assigned branch; manages Issue/PR/reviews; dispatches remote CI for the actual SHA; forwards CI failures and review feedback to the same Orchestrator; and replies through the source channel. Do not rerun the Orchestrator's tests or repeat its work. Research/Wiki tasks need no PR unless repository changes are required.
- **Failures & manual takeover**: Require a completion or blocker report; idle alone is not success. Report missing profiles, quota/authentication errors, or unavailable Agents honestly without silently switching model/account or taking over delegated work. During manual Paseo takeover, hold the Ticket; before resuming, read recent activity and reconcile scope and commits.
- **Observability**: Use read-only Paseo MCP tools only for targeted status/activity inspection — always perform creation, follow-ups, and stopping through `paseo-agent.mjs` to preserve workspace binding and duplicate-dispatch safety.
