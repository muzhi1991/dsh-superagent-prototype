"""Deployment entrypoint: signed Gitea webhooks, restricted to /review.

The upstream app still verifies signatures and performs all review work.
No provider or model implementation is replaced.
"""
import os

from pr_agent.servers import gitea_app

original_handle_request = gitea_app.handle_request
allowed_repositories = set(os.environ["REVIEW_REPOSITORIES"].split(","))
allowed_senders = set(os.environ["REVIEW_SENDERS"].split(","))
origin = os.environ["GITEA__URL"].rstrip("/")


async def review_only(body, event):
    repository = body.get("repository", {}).get("full_name", "")
    sender = body.get("sender", {}).get("login", "")
    if repository not in allowed_repositories or sender == "bot-reviewer":
        return
    if event == "issue_comment":
        comment = body.get("comment", {})
        if sender not in allowed_senders or comment.get("body", "").strip() != "/review":
            return
        issue = body.get("issue", {})
        if not issue.get("pull_request") or issue.get("state") != "open":
            return
        number = issue.get("number")
    elif event == "pull_request" and body.get("action") in ("opened", "reopened"):
        pr = body.get("pull_request", {})
        if pr.get("draft") or pr.get("state") != "open":
            return
        number = pr.get("number")
    else:
        return
    if not isinstance(number, int) or number < 1:
        return
    # Forgejo issue_comment carries issue.pull_request rather than a top-level PR.
    body = {**body, "pull_request": {**body.get("pull_request", {}),
        "url": f"{origin}/api/v1/repos/{repository}/pulls/{number}"}}
    await original_handle_request(body, event)


gitea_app.handle_request = review_only
app = gitea_app.app
