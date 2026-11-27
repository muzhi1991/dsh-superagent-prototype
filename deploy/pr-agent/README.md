# Forgejo PR-Agent reviewer

This deployment uses upstream PR-Agent **v0.50.0**, its `gitea_app` Docker target,
and an independent `bot-reviewer` identity. The deployment wrapper limits signed
webhooks to configured repositories and `/review`; upstream performs the review.
It also maps Forgejo's `issue.pull_request` comment payload to the upstream entrypoint.

## Deployment

1. Check out `https://github.com/The-PR-Agent/pr-agent.git` at `v0.50.0` and build:
   `docker build -t pr-agent:v0.50.0-gitea --target gitea_app -f docker/Dockerfile .`.
2. Copy these deployment files to a private server directory. Copy
   `reviewer.env.example` to `reviewer.env`, fill credentials and webhook secret,
   and set mode `0600`. Keep this file out of Git.
3. Adjust the external Docker network in `compose.yaml` to Forgejo's network.
   Allow `pr-agent-reviewer` in Forgejo's `[webhook] ALLOWED_HOST_LIST`, preserving
   any existing allowed hosts; restart Forgejo after changing that setting.
4. Grant the reviewer repository write access. Create a **Gitea** webhook for
   `pull_request` and `issue_comment`, JSON content, URL
   `http://pr-agent-reviewer:3000/api/v1/gitea_webhooks`, and the matching secret.
5. Run `docker compose up -d`. No host/public port is exposed. Set repository and
   command-sender allowlists in `reviewer.env`. Verify on an isolated test PR first.

The primary model is `openai/glm-5.3` through an OpenAI-compatible API; LiteLLM strips
the provider prefix. `CONFIG__FALLBACK_MODELS=[]` explicitly disables upstream
defaults. A list of fallback model IDs may be supplied later; these are retries,
not parallel reviews. The current input/context cap is 32,000 tokens and output
cap is 8,192 tokens, including model reasoning where the endpoint counts it.

## Review behavior

- New/reopened, non-draft PRs trigger `/review`. Push events do not trigger reviews.
- Authorized senders request another run with a comment containing exactly
  `/review`. Arguments, other commands and the review bot's own events are ignored.
- Repository `.pr_agent.toml` overrides are disabled for this deployment so they
  cannot enable other automatic commands or substitute models.
- Summary comments are retained separately per run; inline findings are enabled.
  This preserves evidence for Superagent's existing three-round accounting rule.
- The three-round limit is enforced by the Superagent workflow, not a server-side
  quota: direct human `/review` requests are not counted or capped by this wrapper.
- PR-Agent provides advisory comments; it does not implement changes, approve or
  merge. Forgejo 17.0.1 still lacks the upstream resolve/unresolve API; this
  deployment does not pretend to resolve threads.

Configure `policy.sources.forgejo.bots = [{"id":"bot-reviewer"}]` in Superagent.
Runtime intake marks listed ordinary accounts as non-human before engine routing.
Name the bot in communication prompts and add the `/review` request to deployment
delivery instructions, keeping the existing three-round rule. Exact `/review`
comments need an exception to the usual automated-agent message prefix.

Run `python3 test_review_only.py` to verify command, sender, repository and event
filtering without dependencies. Integration verification should cover automatic
review, a concrete inline finding, push and `/improve` suppression, and `/review`
after a fix. Close the disposable PR without merging.

## Operations

On `server.home`, files are in `/opt/pr-agent`; container is `pr-agent-reviewer`.
Use `docker compose logs --tail 100`, `docker compose restart`, or
`docker compose down` there. Back up `reviewer.env` privately. To disable the
integration, disable the repository webhooks before stopping the container.
Keep credentials out of logs, reports, source control and image layers.
