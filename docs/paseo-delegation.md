# Delegation through Paseo

Worker handles simple status/file queries and publication. Substantive research, planning, debugging, review, environment setup, implementation and authorized Wiki work go to one persistent Paseo Orchestrator per Ticket. The Orchestrator may work directly or delegate using its Paseo role definition.

## Worker procedure

Read the system `paseo` skill. For a new delegation, use `mcp__paseo__list_profiles` to see the configured entry role; the binding command reads it again at creation and supplies its exact settings and role notes. Model, thinking and permissions belong to Paseo, not the Worker prompt.

Write the original task, authorization, constraints and needed source context to a UTF-8 file. Use the actual Ticket ID and directory:

```sh
node <plugin>/scripts/paseo-agent.mjs ensure --state <stateDir> --ticket <ticketId> \
  --directory <ticketDirectory> --title '<task title>' --prompt-file <task-file>
node <plugin>/scripts/paseo-agent.mjs wait --state <stateDir> --ticket <ticketId> --seconds 1200
node <plugin>/scripts/paseo-agent.mjs send --state <stateDir> --ticket <ticketId> \
  --request <input-or-ci-result-id> --prompt-file <follow-up-file>
node <plugin>/scripts/paseo-agent.mjs status --state <stateDir> --ticket <ticketId>
```

- `ensure` creates once; subsequent calls reuse the binding without sending a new task. `send` continues that conversation when idle; repeated request IDs are deduplicated. An uncertain receipt requires checking history before retrying.
- Run `wait` as a DSH background job; its completion wakes Worker. External DSH callers do not receive Paseo parent-agent notifications. The adapter also waits for running descendants when the Orchestrator has yielded for their completion notification. Timeout leaves work running; inspect status before another bounded wait. MCP status/activity tools are for targeted queries, not a polling loop.
- Require a completion or blocker report; idle alone is not success. For code changes inspect branch, git status, recent commits and necessary diff statistics. Relay research/Wiki results and links. The Orchestrator owns substantive verification; Worker does not rerun tests or repeat its work.
- Worker pushes the assigned branch, manages Issue/PR/reviews, dispatches runner tests for the actual SHA and replies through the source channel. Send CI failures and review feedback to the same Orchestrator. Research/Wiki work needs no PR unless repository changes are required.
- Report failures and partial results honestly. Missing profiles, quota/authentication failures or an unavailable Agent are blockers, not permission to take over or silently switch model/account.

Use the binding commands for creation, follow-ups and cancellation; they preserve workspace identity and duplicate-dispatch protection. The MCP catalog is limited to discovery and observation. During manual Paseo takeover, hold the Ticket; before resuming, read the new activity and reconcile scope and commits.

## Deployment

Create `<stateDir>/paseo.json` with mode 0600:

```json
{
  "cli": "/absolute/path/to/paseo",
  "home": "/absolute/path/to/.paseo",
  "mcpUrl": "http://127.0.0.1:6767/mcp/agents",
  "profile": "Orchestrator",
  "projectId": "existing-project-id",
  "workRoot": "/absolute/path/to/work",
  "bindingPrefix": "unique-deployment",
  "env": { "GIT_AUTHOR_NAME": "bot", "GIT_AUTHOR_EMAIL": "bot@example.com", "GIT_COMMITTER_NAME": "bot", "GIT_COMMITTER_EMAIL": "bot@example.com" }
}
```

`profile` accepts an exact profile ID (stable across renames) or an unambiguous name. Its current provider/model/mode/thinking/options and role notes are captured at creation. Changing the profile affects future Agents, not existing bindings. Existing legacy Codex bindings continue unchanged. The CLI home and MCP URL must address the same daemon; never use an agent-scoped URL from another Paseo conversation.

The adapter uses MCP to resolve profiles and the Paseo SDK to create in the existing workspace with Git identity and provider options intact. CLI handles follow-ups, status and waiting. Superagent creates worktrees; Paseo registers those directories with local isolation in the selected Project. Neither timeout nor Ticket completion deletes them.

Apply [the optional MCP profile patch](../examples/paseo.cordis.patch.yml). Connect `@deepseek-ai/dsh-mcp-client` to the local Paseo MCP URL with serverName `paseo`. Worker allows only profile/provider discovery and Agent/workspace observation; Router does not gain these tools. Set `DSH_SUPERAGENT_PASEO_SKILL` to the existing system skill directory, e.g. `$HOME/.agents/skills/paseo`, before starting DSH. This narrows Worker's filesystem skill source to that live directory; source-specific Superagent skills remain available. No skill content is copied. Without this opt-in, the original filesystem skill discovery is unchanged.

On stop/shutdown, the executor invokes the binding's `stop`, which interrupts the Orchestrator and its same-host descendants without deleting their history. A process crash cannot guarantee cancellation; reconcile live Paseo Agents before resuming. A missing/archived Agent or changed directory requires explicit reconciliation rather than creating a replacement. Shell permissions remain those of the deployment; these conventions are not an OS sandbox.
