# Forgejo, WeCom and Codex

This fork adds optional Sources to the original Router → Ticket → DSH Worker design. The Worker delegates substantive work to a persistent Paseo Orchestrator selected from live Agent profiles, retaining lightweight result checks, remote publication and reporting. See [Paseo delegation](paseo-delegation.md) for the current MCP/SDK/CLI setup. The official one-shot Codex provider below remains an alternative for deployments that do not need continuation. The domain engine and authorization model are unchanged.

## Install into an independent profile

Use the installed DSH Desktop CLI (on macOS, `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`). Do not install the older global version from the upstream deployment example. This integration was exercised with Desktop **0.2.2-rc.1**, official Codex provider **0.2.2-rc.1**, and WeCom SDK **1.0.7**.

For a **new, nonexistent** profile only:

```sh
pnpm install --frozen-lockfile
pnpm build
dsh superagent-dev --from-default-profile web --dump-config > /dev/null
dsh plugin --profile superagent-dev add "link:$PWD"
dsh plugin --profile superagent-dev add @deepseek-ai/dsh-subagent-codex@0.2.2-rc.1
```

Use [the profile patch example](../examples/forgejo-wecom.cordis.patch.yml), replacing all absolute paths. Configure the profile's model provider as usual. Starting the existing profile must not recreate it. The model used by Router/Worker is independent of the model in the Codex account/configuration.

`approve-for-me` configures the official Codex provider for workspace writes and its automatic approval reviewer. The default `never` mode can inherit a read-only Codex sandbox: the first live test reproduced that failure. Do not claim Codex implementation succeeded if it merely returned text for the Worker to transcribe.

## Private credentials and repository setup

Keep credentials outside the checkout in a mode-0700 directory and mode-0600 JSON files. Settings contain **paths**, not secrets.

Forgejo file:

```json
{"url":"https://forgejo.example:60443","login":"agent-user","token":"YOUR_TOKEN"}
```

WeCom file:

```json
{"botId":"YOUR_BOT_ID","secret":"YOUR_BOT_SECRET"}
```

Create a Forgejo account, grant it write access to the target repository, and create its personal access token with `read:user`, `write:repository`, and `write:issue`. Use HTTPS with a trusted certificate. The repository is configured as `owner/name`; no server deployment or database access is required by the plugin.

Use a dedicated `tea` login/configuration and a wrapper that sets its own `XDG_CONFIG_HOME`, then executes the installed `tea`. Configure that wrapper in the Forgejo Source's `cli` field. Do not point the Worker at an administrator's personal login. The git credential helper validates the requested origin, including the port, before returning credentials. Worker shims are account guardrails, not an OS security sandbox.

In the Superagent panel, set:

- Forgejo Source: repository, credentials file, bot `tea` wrapper, polling interval. Disable the GitHub Source in this profile.
- WeCom Source: credentials file and whether to accept private messages. The optional `chats` list filters delivered group messages.
- Policy: allowed Forgejo usernames and allowed WeCom sender IDs. Obtain the latter from an actual received message, not from a guess about the corporate userid format. Unknown senders are not automatically trusted.
- Executor: maximum parallel Workers and worktree preparation command.

Clone the repository using the bot's credential helper (never embed tokens in remote URLs). A minimal prepare command, with the repository clone's absolute path substituted, is:

```sh
git -C /absolute/base-clone fetch origin && git -C /absolute/base-clone worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" origin/HEAD
```

This runs once per new Ticket directory. Continuations reuse that directory. Existing-PR tasks must inspect and check out the PR's head before editing; this default prepare command starts from the default branch. The plugin does not automatically delete worktrees or merge PRs. Retain worktrees while a Ticket may resume; prune them deliberately after reviewing local changes.

For the optional one-shot provider (not the Paseo deployment), add to the delivery prompt: use `tea` for Forgejo; use `subagent_codex` with the current Ticket directory for implementation; wait for its completion, inspect the diff and run tests; Worker commits/pushes and creates or updates the PR; report permission failures truthfully. Set the bot's commit identity explicitly. Keep automatic merging disabled unless separately authorized.

## Message and lifecycle behavior

Forgejo polls new Issues, Issue/PR comments, reviews, inline review comments, open PRs, followed PR closures/merges, and commit-status changes. It reads the associated Issue description and conversation for context. It posts replies as the bot with an outbox marker to avoid reposting an already acknowledged message. PRs are bound only if they are the source PR or belong to the Ticket's branch and bot account.

WeCom uses the official SDK's long connection, without a CLI or inbound public HTTP endpoint. It archives all delivered messages before task admission, including text, voice transcription, mixed messages and media, as well as successful bot replies. It cannot obtain messages never delivered to the bot. Supplied quoted text is marked as such. Each received message has its own source thread; Router can attach related messages to an existing Ticket instead of treating an entire chat as one task.

Receiving a message does not guarantee a task or a reply. Authorization and assessment still apply. In particular, “联调验证” without a requested outcome was correctly ignored in the live test. Code tasks from an allowed sender can be accepted and acknowledged in the original chat, then receive progress/result replies. PR terminal notices can also be delivered to that chat.

Only one connection should use a given WeCom bot's credentials. The plugin reconnects automatically. Incoming message IDs deduplicate redelivery. Outgoing IDs are persisted after SDK acknowledgement; an ambiguous network failure after server acceptance can still cause a duplicate retry, since the SDK does not expose a server-side idempotency key for this operation.

## Isolation and operations

Use independent profile, plugin checkout, state database, session root and storage root. Different repositories **must not reuse the same state database**: numeric Issue/PR thread IDs and polling cursors belong to one repository. Keep a separate state directory when moving from a test repository to a real project. An independent profile is configuration/data isolation, not a separate OS user; Codex still uses the existing local Codex account unless configured otherwise.

The locally installed `dsh-superagent-dev` manager starts/stops only this profile; it supports the Desktop CLI process layout. The original `superagent` profile can run alongside it on another port. Use the web authentication link printed in the service log to enter the panel.

Known scope limits: no automatic OCR in WeCom; no unseen group-history retrieval; polling currently scans open PRs and subscribed threads, so large repositories should use a longer interval. Secrets are deliberately absent from this document and the example patch.

## Recorded integration verification (2026-11-12)

The bot-owned test repository was `ds-superagent/dsh-superagent-integration` on the deployment's Forgejo instance. A human Issue mention produced a Ticket and PR #2. After selecting `approve-for-me`, Codex directly added a test, executed `node --test sum.test.mjs` (4 passed), and the Worker independently verified and pushed commit `c98b73d` to that PR. A delivered WeCom private message produced a second Ticket and PR #3 (`2bad520`), with the acknowledgement and ready reply acknowledged by the SDK. Closing the test PRs without merging ended their Tickets and delivered the PR #3 closure notice back to WeCom. A generic test greeting was ignored rather than converted into work.

The deployed Forgejo version returns `statuses: null` for commits without CI. This case is normalized to an empty status list and has a regression test. The complete regression run passed 1205 tests; the added null-status regression and the relevant reader/document/model-surface suites then passed as well. Typecheck and bundle build succeeded. No test changes were merged into the target project. Group mentions use the same delivered-message adapter but were not exercised live in this run.

## Source skills and profile prompt overrides

The bundled skills now include `dsh-superagent-forgejo` and `dsh-superagent-wecom`. Built-in skills are registered only for installed, enabled and configured Sources; GitHub is no longer unconditional. GitHub is available on a GitHub deployment, Forgejo on a Forgejo deployment, Feishu when its bot is configured, and WeCom when its Source has a credentials-file path. A temporary network outage does not remove the skill. Custom team skills remain available independently.

Use the Source enable switches in the management panel to select the corresponding operational skills. This couples the skill to the Source, rather than adding a second independent enable switch. The full-prompt dropdown shows the resulting available skills plus the two role previews. Both roles refresh their registered skills on the next model request when the source set changes, even if the prompt revision stays the same. Text previously read into session history is not erased by disabling a skill.

Forgejo context uses `forgejo/...` resources and the isolated `tea` wrapper. PR conversation comments are distinct from inline reviews; commit statuses do not imply Actions log support. WeCom uses trigger-anchored `wecom/<trigger-id>/...` local history resources and the existing host reply pipeline, not a CLI or unseen chat history. Neither new skill inherits the GitHub/Feishu CLI appendix.

Keep upstream `prompts/*.md` defaults intact for deployments using those platforms. Adapt a Forgejo/WeCom profile through the existing versioned prompt configuration: override the platform-specific runtime parts, and edit that profile's Communication and Delivery sections. Use each built-in part's current `base` so upstream changes remain reviewable. In particular, replace GitHub-only account/CLI instructions, Feishu history assumptions, unconditional review-thread resolution, GitHub coauthor-history rewrites and auto-merge commands with the actual platform capabilities and deployment policy. Skill text describes operations; it does not override contradictory role or team instructions automatically. Saving a prompt revision updates the next request and retains the previous version for rollback.

## Forgejo 17 API adaptation

Commit status responses use `status`, normalized to the shared CI `state`; an empty list is not reported as passed. Actions resources expose runs, jobs, steps and text logs through repository-scoped reads.

Inline discussions are paginated across all reviews and comments, strictly validated, and grouped by review ID, stored path, old/new side and display line (start plus `extra_lines_count`). The `threads` resource exposes every group; a `thread/<comment-id>` read returns the selected group to both workers and assessments. `reply_to` expresses conversation membership under its first comment, not an unavailable per-reply parent relationship. Resolution metadata is retained. Forgejo UI reverse-blame can remap display locations after history changes; stored API coordinates are preserved rather than guessed. Normal Issue/PR conversation comments remain a separate paginated timeline.

The deployed Forgejo 17.0.1 has no public resolve/unresolve API or GitHub-style `in_reply_to` write field. Reading a full conversation does not add support for posting inline replies through REST.


## WeCom local history

The SDK `message` event is archived before Router admission. `<stateDir>/wecom-history/messages.sqlite` stores sender userid, platform timestamp (or explicitly marked receipt time), text, supplied quotes and attachment metadata, isolated by bot ID, direct/group kind and conversation ID. Repeated msgids are deduplicated. Successful outgoing Markdown messages are archived as bot messages. This archive does not change per-message source threads, authorization or Ticket assignment.

SDK downloads decrypt delivered images, files, videos and quoted/mixed images into `wecom-history/files/<message-hash>/`. Downloads start on receipt because source URLs expire in five minutes; each SDK request times out after 10 seconds. Files above 50 MiB are not retained (the SDK buffers the download before this check). File names are sanitized, directories are private, SQLite/files are owner-readable only. URLs, AES keys and response tokens are not retained. Failed downloads stay visible as failed and can retry on platform redelivery; originals that expired cannot be recovered by this adapter. Voice callbacks provide transcription, not an original recording URL.

`orchestrator_read` accepts `wecom/<trigger-id>/message`, `/thread`, `/around`, `/root`, `/parent`. The trigger access check is the same as Feishu: a Worker needs access to the anchor trigger of its Ticket. History stays inside that anchor's conversation; both thread and around currently expose the retained conversation, newest page first with up to 20 entries in chronological order and `next_resource` for older pages. Follow `next_offset` to finish a large response snapshot. Message resources include saved local attachment paths for existing file/image tools. Root/parent return unavailable with any supplied quote, since the callback does not provide a reliable parent ID. Context reads never authorize work or emit messages.

Persistence starts when this version connects. Old retained triggers can be imported with explicit provenance; neither unseen history nor previously discarded media is reconstructed. No retention deletion job is installed.

Upstream Forgejo PR [14873](https://codeberg.org/forgejo/forgejo/pulls/14873), merged 2026-10-31, adds POST `pulls/comments/{id}/resolve` and `/unresolve`; the live 17.0.1 Swagger has neither. Local tea 0.16.0 exposes `pulls resolve` and `pulls unresolve`, but these still require a compatible server. Issue timeline comments themselves are not resolvable review threads.


## Forgejo execution identity

Forgejo exports `DSH_SUPERAGENT_FORGEJO_ACCOUNT`, `COMMIT_EMAIL`, `LOGIN`, `REPOSITORY` and `URL` (all share the `DSH_SUPERAGENT_FORGEJO_` prefix) from the resolved deployment. Both role prompts, workspace prepare commands and child-process environments use these same non-secret values. The login alias may differ from the Forgejo username; tea commands specify `--login` and `--repo`. Startup validates the isolated tea configuration's alias, account, origin and default against the API-verified identity. It does not change the operator's personal tea configuration.

The optional Source fields `teaLogin` and `commitEmail` override the default alias (bot username) and email (authenticated `/user` response). Missing usable email fails setup rather than inventing an address from the server hostname. Worker instructions keep the original precedence: Delivery's named author first, otherwise bot account and email, overriding local Git defaults. Git authentication remains separately bound by the origin-scoped credential helper; a commit author does not select a login token.

`DSH_SUPERAGENT_FORGEJO_NUMBER` and `DSH_SUPERAGENT_FORGEJO_PR_HEAD` are per-Ticket values in its prompt and prepare-command environment; they are empty for non-Forgejo origins, and the head is empty for ordinary Issues. They are not exported globally across concurrent Tickets. Codex inherits deployment-level variables when launched as a child, while the Worker must still include the task-specific context in its delegation.
