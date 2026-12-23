"""OpenCode Go live catalog, multi-protocol routing, headers, usage meter, and JSON extraction tests."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch

import httpx
import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from backend import config, opencode_client


@pytest.fixture(autouse=True)
def isolated_data_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("PYREVISE_DATA_DIR", str(tmp_path))
    config.save_config({"opencode_api_key": "oc_sk_test_1234567890", "default_model": "deepseek-v4.1-flash"})
    return tmp_path


def test_live_public_models_catalog():
    res = opencode_client.fetch_models(force_refresh=True, api_key="")
    models = res["models"]
    assert res["source"] == "live"
    assert len(models) >= 5
    protos = {m["protocol"] for m in models}
    assert "chat-completions" in protos
    assert all(m["id"] and m["base_url"].startswith("https://opencode.ai/inference/go") for m in models)


@pytest.mark.parametrize(
    "protocol,base_url,expected_path,fake_body",
    [
        (
            "chat-completions",
            "https://opencode.ai/inference/go/openai/v1",
            "/chat/completions",
            {"choices": [{"message": {"content": '{"approved": true}'}}]},
        ),
        (
            "responses",
            "https://opencode.ai/inference/go/openai/v1",
            "/responses",
            {"output_text": '{"approved": true}'},
        ),
        (
            "messages",
            "https://opencode.ai/inference/go/anthropic/v1",
            "/messages",
            {"content": [{"type": "text", "text": '{"approved": true}'}]},
        ),
        (
            "generate-content",
            "https://opencode.ai/inference/go/google/v1beta",
            "/models/gemini-test:generateContent",
            {"candidates": [{"content": {"parts": [{"text": '{"approved": true}'}]}}]},
        ),
    ],
)
def test_protocol_dispatch_and_required_headers(protocol, base_url, expected_path, fake_body):
    model_id = "gemini-test" if protocol == "generate-content" else f"model-{protocol}"
    config.save_models_cache(
        [{"id": model_id, "name": model_id, "protocol": protocol, "base_url": base_url}],
        "2026-12-23T00:00:00+00:00",
    )

    captured = {}

    def fake_post(url, headers=None, json=None):
        captured["url"] = url
        captured["headers"] = headers
        captured["json"] = json
        resp = MagicMock()
        resp.status_code = 200
        resp.json.return_value = fake_body
        return resp

    with patch.object(httpx.Client, "post", side_effect=fake_post):
        out = opencode_client.chat_complete(model_id, "sys", "usr")

    assert json.loads(out) == {"approved": True}
    assert captured["url"].endswith(expected_path)
    assert captured["headers"]["User-Agent"] == "pyrevise-studio/1.0"
    assert captured["headers"]["x-opencode-session"]
    assert captured["headers"]["Authorization"] == "Bearer oc_sk_test_1234567890"
    if protocol == "messages":
        assert captured["json"]["max_tokens"] > 0


@pytest.mark.parametrize(
    "status_code,body,expected_status",
    [
        (200, {"usage": {"rolling": {"status": "ok", "percent": 25}, "weekly": {"status": "ok", "percent": 40}, "monthly": {"status": "ok", "percent": 15}}}, "ok"),
        (401, {"error": {"message": "Unauthorized"}}, "invalid_key"),
        (403, {"error": {"type": "EntitlementError", "message": "OpenCode Go subscription required."}}, "no_subscription"),
    ],
)
def test_usage_meter_status_handling(status_code, body, expected_status):
    def fake_get(url, headers=None):
        resp = MagicMock()
        resp.status_code = status_code
        resp.json.return_value = body
        return resp

    with patch.object(httpx.Client, "get", side_effect=fake_get):
        res = opencode_client.fetch_usage()
    assert res["status"] == expected_status


def test_extract_json_object_with_markdown_and_prose():
    raw = 'Here is my analysis:\n```json\n{"approved": false, "hardcoding_detected": true}\n```\nHope that helps.'
    parsed = opencode_client.extract_json_object(raw)
    assert parsed == {"approved": False, "hardcoding_detected": True}


def _save_test_model(protocol: str, base_url: str, output_limit: int, model_id: str = "deepseek-v4.1-flash"):
    config.save_models_cache(
        [{
            "id": model_id,
            "name": model_id,
            "protocol": protocol,
            "base_url": base_url,
            "output_limit": output_limit,
        }],
        "2026-12-23T00:00:00+00:00",
    )


def test_chat_complete_retries_truncated_reasoning_with_doubled_budget():
    """A 200 response cut off during reasoning is retried once with more tokens."""
    _save_test_model("chat-completions", "https://opencode.ai/inference/go/openai/v1", 384000)
    truncated_body = {
        "choices": [{
            "finish_reason": "length",
            "message": {"role": "assistant", "content": "", "reasoning_content": "thinking " * 400},
        }],
        "usage": {"completion_tokens": 16000, "completion_tokens_details": {"reasoning_tokens": 16000}},
    }
    ok_body = {
        "choices": [{"finish_reason": "stop", "message": {"role": "assistant", "content": '{"mcqs": []}'}}],
        "usage": {"completion_tokens": 9000, "completion_tokens_details": {"reasoning_tokens": 7000}},
    }
    budgets = []

    def fake_post(url, headers=None, json=None):
        budgets.append(json["max_tokens"])
        resp = MagicMock()
        resp.status_code = 200
        resp.json.return_value = truncated_body if len(budgets) == 1 else ok_body
        return resp

    with patch.object(httpx.Client, "post", side_effect=fake_post):
        out = opencode_client.chat_complete("deepseek-v4.1-flash", "sys", "usr", max_tokens=16000)

    assert out == '{"mcqs": []}'
    assert budgets == [16000, 32000]


def test_truncated_reasoning_without_retry_room_raises_clear_error():
    _save_test_model("chat-completions", "https://opencode.ai/inference/go/openai/v1", 384000)
    truncated_body = {
        "choices": [{
            "finish_reason": "length",
            "message": {"role": "assistant", "content": "", "reasoning_content": "still thinking"},
        }],
        "usage": {"completion_tokens": 32000, "completion_tokens_details": {"reasoning_tokens": 32000}},
    }
    budgets = []

    def fake_post(url, headers=None, json=None):
        budgets.append(json["max_tokens"])
        resp = MagicMock()
        resp.status_code = 200
        resp.json.return_value = truncated_body
        return resp

    with patch.object(httpx.Client, "post", side_effect=fake_post):
        with pytest.raises(opencode_client.OpenCodeError) as exc_info:
            opencode_client.chat_complete("deepseek-v4.1-flash", "sys", "usr", max_tokens=32000)

    err = exc_info.value
    assert err.error_type == "truncated_response"
    assert err.status_code is None
    msg = str(err)
    assert "output-token limit while reasoning" in msg
    assert "32,000 output tokens used" in msg and "32,000 reasoning tokens" in msg
    assert "chat-completions" in msg
    assert budgets == [32000]


def test_empty_final_message_is_reported_without_retry():
    _save_test_model("chat-completions", "https://opencode.ai/inference/go/openai/v1", 384000)
    empty_body = {
        "choices": [{
            "finish_reason": "stop",
            "message": {"role": "assistant", "content": "   \n", "reasoning_content": "reasoned but said nothing"},
        }],
        "usage": {"completion_tokens": 40},
    }
    calls = []

    def fake_post(url, headers=None, json=None):
        calls.append(json["max_tokens"])
        resp = MagicMock()
        resp.status_code = 200
        resp.json.return_value = empty_body
        return resp

    with patch.object(httpx.Client, "post", side_effect=fake_post):
        with pytest.raises(opencode_client.OpenCodeError) as exc_info:
            opencode_client.chat_complete("deepseek-v4.1-flash", "sys", "usr", max_tokens=16000)

    assert exc_info.value.error_type == "empty_response"
    assert "empty final message" in str(exc_info.value)
    assert "finish_reason=stop" in str(exc_info.value)
    assert calls == [16000]


def test_responses_protocol_truncation_retries_and_skips_reasoning_blocks():
    """The Responses API route (e.g. muse-ember-1.1) gets the same budget recovery."""
    model_id = "muse-ember-1.1"
    _save_test_model("responses", "https://opencode.ai/inference/go/openai/v1", 270000, model_id=model_id)
    truncated_body = {
        "status": "incomplete",
        "incomplete_details": {"reason": "max_output_tokens"},
        "output": [{"type": "reasoning", "summary": [{"type": "summary_text", "text": "thinking"}]}],
        "usage": {"output_tokens": 16000, "output_tokens_details": {"reasoning_tokens": 16000}},
    }
    ok_body = {
        "status": "completed",
        "output": [
            {"type": "reasoning", "summary": [{"type": "summary_text", "text": "done thinking"}]},
            {"type": "message", "content": [{"type": "output_text", "text": '{"mcqs": []}'}]},
        ],
        "usage": {"output_tokens": 9500, "output_tokens_details": {"reasoning_tokens": 7000}},
    }
    calls = []

    def fake_post(url, headers=None, json=None):
        calls.append((url, json["max_output_tokens"]))
        resp = MagicMock()
        resp.status_code = 200
        resp.json.return_value = truncated_body if len(calls) == 1 else ok_body
        return resp

    with patch.object(httpx.Client, "post", side_effect=fake_post):
        out = opencode_client.chat_complete(model_id, "sys", "usr", max_tokens=16000)

    assert out == '{"mcqs": []}'
    assert calls == [
        ("https://opencode.ai/inference/go/openai/v1/responses", 16000),
        ("https://opencode.ai/inference/go/openai/v1/responses", 32000),
    ]


def test_generation_and_analysis_use_reasoning_safe_token_budgets():
    from backend import ai_service

    seen_budgets = []
    replies = [
        '{"mcqs": []}',
        json.dumps({
            "approved": True,
            "hardcoding_detected": False,
            "constraint_violation": False,
            "verdict_summary": "Clean solution.",
            "logic_analysis": "Correct.",
            "edge_cases_feedback": "",
            "improvements": "",
        }),
    ]

    def fake_chat_complete(**kwargs):
        seen_budgets.append(kwargs["max_tokens"])
        return replies[len(seen_budgets) - 1]

    eval_result = {
        "local_passed": True,
        "ast_passed": True,
        "ast": {"violations": [], "warnings": []},
        "visible": {"passed_count": 1, "total": 1},
        "hidden": {"passed_count": 1, "total": 1, "failures": []},
        "random": {"passed_count": 1, "total": 1, "failures": []},
    }
    chapter = {"title": "Operators, math Module & Boolean Logic", "subtitle_vi": "", "summary_md": "notes", "gotchas_md": "gotchas"}
    problem = {"title": "Demo", "runner_type": "function", "entry_point": "f", "description_md": "demo", "constraints": {}, "visible_tests": []}

    with patch("backend.ai_service.chat_complete", side_effect=fake_chat_complete):
        assert ai_service.generate_mcqs(chapter, count=8, difficulty="hard") == []
        res = ai_service.analyze_coding_submission(problem, "def f():\n    return 1\n", eval_result)

    assert res["final_verdict"] == "true"
    assert seen_budgets == [ai_service.GENERATION_MAX_TOKENS, ai_service.ANALYSIS_MAX_TOKENS]
    assert ai_service.GENERATION_MAX_TOKENS >= 16000
    assert ai_service.ANALYSIS_MAX_TOKENS >= 8000


def test_test_connection_ping_budget_works_for_reasoning_models(monkeypatch):
    seen = []

    def fake_chat_complete(**kwargs):
        seen.append(kwargs["max_tokens"])
        return "OK"

    monkeypatch.setattr(opencode_client, "fetch_usage", lambda api_key=None: {"status": "ok", "usage": {"rolling": {"percent": 1}}})
    monkeypatch.setattr(opencode_client, "chat_complete", fake_chat_complete)

    res = opencode_client.test_connection(model_id="muse-ember-1.1")

    assert res["ok"] is True
    assert res["status"] == "ok"
    assert res["reply_preview"] == "OK"
    assert seen == [opencode_client.PING_MAX_TOKENS]
    assert opencode_client.PING_MAX_TOKENS >= 1024


def test_test_connection_reports_model_error_clearly(monkeypatch):
    def fake_chat_complete(**kwargs):
        raise opencode_client._token_budget_error(
            "responses",
            {"usage": {"output_tokens": 32000, "output_tokens_details": {"reasoning_tokens": 32000}}},
        )

    monkeypatch.setattr(opencode_client, "fetch_usage", lambda api_key=None: {"status": "ok", "usage": {"rolling": {"percent": 1}}})
    monkeypatch.setattr(opencode_client, "chat_complete", fake_chat_complete)

    res = opencode_client.test_connection(model_id="muse-ember-1.1")

    assert res["ok"] is False
    assert res["status"] == "model_error"
    assert "Model ping failed:" in res["message"]
    assert "output-token limit while reasoning" in res["message"]
    assert "Empty response" not in res["message"]
