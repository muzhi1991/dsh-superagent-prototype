"""Exercise deployment filtering without credentials or network calls."""
import asyncio
import importlib.util
import os
import sys
import types
from unittest.mock import AsyncMock

os.environ.update(REVIEW_REPOSITORIES="team/repo", REVIEW_SENDERS="alice,ds-superagent", GITEA__URL="https://git.example")
original = AsyncMock()
upstream = types.SimpleNamespace(handle_request=original, app=object())
sys.modules["pr_agent"] = types.ModuleType("pr_agent")
sys.modules["pr_agent.servers"] = types.SimpleNamespace(gitea_app=upstream)
spec = importlib.util.spec_from_file_location("review_only", os.path.join(os.path.dirname(__file__), "review_only.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


async def check():
    base = {"action": "created", "repository": {"full_name": "team/repo"}, "sender": {"login": "alice"},
            "issue": {"number": 7, "state": "open", "pull_request": {"url": "ignored"}},
            "comment": {"body": "/review"}}
    await module.review_only(base, "issue_comment")
    assert original.await_count == 1
    assert original.call_args.args[0]["pull_request"]["url"] == "https://git.example/api/v1/repos/team/repo/pulls/7"
    for changes in [
        {"comment": {"body": "/improve"}}, {"comment": {"body": "/review --config.model=other"}},
        {"sender": {"login": "bot-reviewer"}}, {"sender": {"login": "stranger"}},
        {"repository": {"full_name": "other/repo"}}, {"issue": {"number": 7, "state": "open"}},
        {"issue": {"number": 7, "state": "closed", "pull_request": {"url": "ignored"}}},
    ]:
        await module.review_only({**base, **changes}, "issue_comment")
    assert original.await_count == 1
    opened = {**base, "action": "opened", "pull_request": {"number": 7, "state": "open"}}
    await module.review_only(opened, "pull_request")
    assert original.await_count == 2
    await module.review_only({**opened, "action": "synchronized"}, "pull_request")
    await module.review_only({**opened, "pull_request": {"number": 7, "state": "open", "draft": True}}, "pull_request")
    assert original.await_count == 2


asyncio.run(check())
print("review-only ingress: 11 cases passed")
