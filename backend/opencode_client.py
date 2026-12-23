"""Protocol-aware OpenCode Go API client (catalog, usage meter, and chat inference)."""

from __future__ import annotations

import json
import re
import time
from datetime import datetime, timezone
from typing import Any

import httpx

from .config import (
    DEFAULT_MODEL,
    get_effective_model,
    load_config,
    load_models_cache,
    save_models_cache,
)

USER_AGENT = "pyrevise-studio/1.0"
MODELS_URL = "https://opencode.ai/inference/go/v1/models"
USAGE_URL = "https://opencode.ai/inference/go/v1/usage"
DEFAULT_CHAT_BASE = "https://opencode.ai/inference/go/openai/v1"


class OpenCodeError(RuntimeError):
    """Structured error raised for OpenCode Go API failures."""

    def __init__(self, message: str, status_code: int | None = None, error_type: str = "api_error"):
        super().__init__(message)
        self.status_code = status_code
        self.error_type = error_type


# Reasoning models (e.g. deepseek-v4.1-flash, muse-ember-1.1) spend completion
# tokens on hidden reasoning before emitting their final message. If the first
# attempt hits the token ceiling, retry once with a doubled budget.
MAX_RETRY_OUTPUT_TOKENS = 32000

# Connection-test pings also need enough room for reasoning models to answer
# "OK"; tiny budgets (e.g. 32) get consumed entirely by hidden reasoning.
PING_MAX_TOKENS = 2048


def _reasoning_chars(*values: Any) -> int:
    total = 0
    for value in values:
        if isinstance(value, str):
            total += len(value)
        elif isinstance(value, list):
            for item in value:
                if isinstance(item, dict):
                    total += len(str(item.get("text") or item.get("thinking") or ""))
                elif isinstance(item, str):
                    total += len(item)
    return total


def _token_budget_error(protocol: str, data: dict[str, Any], reasoning_chars: int = 0, partial_chars: int = 0) -> OpenCodeError:
    usage = data.get("usage") or data.get("usageMetadata") or {}
    details = usage.get("completion_tokens_details") or usage.get("output_tokens_details") or {}
    used = usage.get("completion_tokens")
    if used is None:
        used = usage.get("output_tokens")
    if used is None:
        used = usage.get("candidatesTokenCount")
    reasoning_tokens = details.get("reasoning_tokens")
    if reasoning_tokens is None:
        reasoning_tokens = usage.get("thoughtsTokenCount")

    bits: list[str] = []
    if isinstance(used, (int, float)):
        bits.append(f"{int(used):,} output tokens used")
    if isinstance(reasoning_tokens, (int, float)) and reasoning_tokens > 0:
        bits.append(f"{int(reasoning_tokens):,} reasoning tokens")
    if reasoning_chars > 0:
        bits.append(f"{reasoning_chars:,} reasoning chars")
    if partial_chars > 0:
        bits.append(f"only {partial_chars:,} chars of final text before cutoff")
    stats = f" ({'; '.join(bits)})" if bits else ""
    return OpenCodeError(
        f"The model hit its output-token limit while reasoning and did not finish its final answer{stats} "
        f"[{protocol}]. Increase the token budget or request fewer items.",
        error_type="truncated_response",
    )


def _empty_response_error(protocol: str, finish_reason: str = "") -> OpenCodeError:
    reason = f" (finish_reason={finish_reason})" if finish_reason else ""
    return OpenCodeError(
        f"The model returned an empty final message from the {protocol} endpoint{reason}. Try again or choose another model.",
        error_type="empty_response",
    )


def _build_headers(api_key: str | None = None, session_id: str | None = None, include_auth: bool = True) -> dict[str, str]:
    cfg = load_config()
    key = (api_key if api_key is not None else cfg.get("opencode_api_key", "")).strip()
    sid = (session_id or cfg.get("session_id") or "pyrevise-default-session").strip()
    headers = {
        "User-Agent": USER_AGENT,
        "x-opencode-session": sid,
        "Content-Type": "application/json",
    }
    if include_auth and key:
        headers["Authorization"] = f"Bearer {key}"
    return headers


def _parse_model_item(raw: dict[str, Any]) -> dict[str, Any] | None:
    if raw.get("type") not in (None, "chat"):
        return None
    mid = raw.get("id")
    if not mid:
        return None
    api_map = raw.get("api") if isinstance(raw.get("api"), dict) else {}
    protocol = "chat-completions"
    base_url = DEFAULT_CHAT_BASE
    for candidate in ("chat-completions", "responses", "messages", "generate-content"):
        if candidate in api_map and isinstance(api_map[candidate], dict):
            protocol = candidate
            base_url = str(api_map[candidate].get("base_url") or DEFAULT_CHAT_BASE).rstrip("/")
            break
    else:
        for proto, info in api_map.items():
            if isinstance(info, dict) and info.get("base_url"):
                protocol = proto
                base_url = str(info["base_url"]).rstrip("/")
                break

    modalities_in = (raw.get("modalities") or {}).get("input") or []
    limit = raw.get("limit") or {}
    go_meta = raw.get("go") or {}
    return {
        "id": mid,
        "name": raw.get("name") or mid,
        "context": limit.get("context"),
        "output_limit": limit.get("output"),
        "protocol": protocol,
        "base_url": base_url,
        "supports_vision": any(m.startswith("image/") for m in modalities_in),
        "supports_pdf": "application/pdf" in modalities_in,
        "family": raw.get("family", ""),
        "go": {
            "monthly_usage": go_meta.get("monthly_usage"),
            "training": go_meta.get("training"),
            "zdr": go_meta.get("zdr"),
            "limited_regions": go_meta.get("limited_regions"),
        } if go_meta else {},
    }


def fetch_models(force_refresh: bool = False, api_key: str | None = None) -> dict[str, Any]:
    """Fetch live OpenCode Go chat models catalog, falling back to local cache if offline."""
    cached = load_models_cache()
    if cached and not force_refresh:
        return {"models": cached["models"], "fetched_at": cached["fetched_at"], "source": "cache"}

    headers = _build_headers(api_key=api_key, include_auth=True)
    try:
        with httpx.Client(timeout=15.0) as client:
            resp = client.get(MODELS_URL, headers=headers)
        if resp.status_code == 401 and headers.get("Authorization"):
            # Retry unauthenticated public catalog so user still sees model choices
            headers.pop("Authorization", None)
            with httpx.Client(timeout=15.0) as client:
                resp = client.get(MODELS_URL, headers=headers)
        if resp.status_code >= 400:
            raise OpenCodeError(f"Failed to fetch models (HTTP {resp.status_code})", resp.status_code)
        data = resp.json()
        raw_list = data.get("data", []) if isinstance(data, dict) else []
        models = [m for item in raw_list if (m := _parse_model_item(item)) is not None]
        models.sort(key=lambda m: (m["name"].lower(), m["id"].lower()))
        fetched_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
        save_models_cache(models, fetched_at)
        return {"models": models, "fetched_at": fetched_at, "source": "live"}
    except Exception as exc:
        if cached:
            return {
                "models": cached["models"],
                "fetched_at": cached["fetched_at"],
                "source": "cache_fallback",
                "warning": str(exc),
            }
        raise OpenCodeError(f"Could not fetch OpenCode Go models: {exc}") from exc


def get_model_meta(model_id: str) -> dict[str, Any]:
    """Lookup protocol/base_url for a model ID in cache, defaulting to chat-completions."""
    cached = load_models_cache()
    if cached:
        for m in cached.get("models", []):
            if m.get("id") == model_id:
                return m
    return {
        "id": model_id,
        "name": model_id,
        "protocol": "chat-completions",
        "base_url": DEFAULT_CHAT_BASE,
        "supports_vision": False,
    }


def fetch_usage(api_key: str | None = None) -> dict[str, Any]:
    """Fetch OpenCode Go rolling (5h), weekly, and monthly allowance meters."""
    cfg = load_config()
    key = (api_key if api_key is not None else cfg.get("opencode_api_key", "")).strip()
    if not key:
        return {"status": "unconfigured", "message": "No OpenCode Go API key configured.", "usage": None}

    headers = _build_headers(api_key=key, include_auth=True)
    try:
        with httpx.Client(timeout=12.0) as client:
            resp = client.get(USAGE_URL, headers=headers)
    except Exception as exc:
        return {"status": "network_error", "message": f"Network error: {exc}", "usage": None}

    if resp.status_code == 401:
        return {"status": "invalid_key", "message": "Invalid or expired OpenCode Go API key (HTTP 401).", "usage": None}
    if resp.status_code == 403:
        msg = "This API key is not covered by an active OpenCode Go subscription (HTTP 403)."
        try:
            body = resp.json()
            if isinstance(body, dict) and body.get("error", {}).get("message"):
                msg = body["error"]["message"]
        except Exception:
            pass
        return {"status": "no_subscription", "message": msg, "usage": None}
    if resp.status_code >= 400:
        return {"status": "error", "message": f"Usage API returned HTTP {resp.status_code}.", "usage": None}

    try:
        body = resp.json()
        usage = body.get("usage") if isinstance(body, dict) else None
        return {"status": "ok", "usage": usage, "message": "ok"}
    except Exception as exc:
        return {"status": "error", "message": f"Malformed usage response: {exc}", "usage": None}


def _extract_error_message(resp: httpx.Response) -> str:
    try:
        body = resp.json()
        if isinstance(body, dict):
            err = body.get("error")
            if isinstance(err, dict) and err.get("message"):
                return str(err["message"])
            if isinstance(err, str):
                return err
            if body.get("message"):
                return str(body["message"])
    except Exception:
        pass
    return resp.text[:300] or f"HTTP {resp.status_code}"


def _build_and_send(
    client: httpx.Client,
    protocol: str,
    base_url: str,
    model_id: str,
    headers: dict[str, str],
    system_prompt: str,
    user_content: str,
    images_b64: list[str] | None,
    max_tokens: int,
    temperature: float,
) -> str:
    base = base_url.rstrip("/")

    if protocol == "chat-completions":
        if images_b64:
            user_payload: Any = [{"type": "text", "text": user_content}]
            for img in images_b64:
                user_payload.append({"type": "image_url", "image_url": {"url": f"data:image/png;base64,{img}"}})
        else:
            user_payload = user_content
        payload = {
            "model": model_id,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_payload},
            ],
            "temperature": temperature,
            "max_tokens": max_tokens,
        }
        resp = client.post(f"{base}/chat/completions", headers=headers, json=payload)
        if resp.status_code >= 400:
            raise OpenCodeError(_extract_error_message(resp), resp.status_code)
        data = resp.json()
        choices = data.get("choices") or []
        if not choices:
            raise OpenCodeError(
                "The provider returned no choices from the chat-completions endpoint.",
                error_type="empty_response",
            )
        choice = choices[0] if isinstance(choices[0], dict) else {}
        message = choice.get("message") if isinstance(choice.get("message"), dict) else {}
        content = message.get("content", "")
        if isinstance(content, list):
            text = "".join(
                str(part.get("text", ""))
                for part in content
                if isinstance(part, dict) and part.get("type") in (None, "text", "output_text")
            )
        else:
            text = "" if content is None else str(content)
        finish_reason = str(choice.get("finish_reason") or "")
        if finish_reason in ("length", "max_tokens"):
            reasoning_chars = _reasoning_chars(
                message.get("reasoning_content"),
                message.get("reasoning"),
                message.get("reasoning_details"),
            )
            raise _token_budget_error(
                "chat-completions",
                data,
                reasoning_chars=reasoning_chars,
                partial_chars=len(text.strip()),
            )
        if text.strip():
            return text
        raise _empty_response_error("chat-completions", finish_reason)

    if protocol == "responses":
        if images_b64:
            content_parts: list[dict[str, Any]] = [{"type": "input_text", "text": user_content}]
            for img in images_b64:
                content_parts.append({"type": "input_image", "image_url": f"data:image/png;base64,{img}"})
            input_payload: Any = [{"role": "user", "content": content_parts}]
        else:
            input_payload = user_content
        payload = {
            "model": model_id,
            "instructions": system_prompt,
            "input": input_payload,
            "max_output_tokens": max_tokens,
        }
        resp = client.post(f"{base}/responses", headers=headers, json=payload)
        if resp.status_code >= 400:
            raise OpenCodeError(_extract_error_message(resp), resp.status_code)
        data = resp.json()
        chunks: list[str] = []
        if isinstance(data.get("output_text"), str) and data["output_text"]:
            chunks.append(data["output_text"])
        else:
            for out_item in data.get("output") or []:
                if not isinstance(out_item, dict):
                    continue
                for block in out_item.get("content") or []:
                    if (
                        isinstance(block, dict)
                        and block.get("type") in (None, "output_text", "text")
                        and block.get("text")
                    ):
                        chunks.append(str(block["text"]))
        text = "".join(chunks)
        incomplete = data.get("incomplete_details") if isinstance(data.get("incomplete_details"), dict) else {}
        incomplete_reason = str(incomplete.get("reason") or "")
        if data.get("status") == "incomplete" and incomplete_reason in ("", "max_output_tokens", "max_tokens"):
            raise _token_budget_error(
                "responses",
                data,
                reasoning_chars=_reasoning_chars(data.get("output"), data.get("reasoning")),
                partial_chars=len(text.strip()),
            )
        if text.strip():
            return text
        raise _empty_response_error("responses", incomplete_reason or str(data.get("status") or ""))

    if protocol == "messages":
        if images_b64:
            user_blocks: list[dict[str, Any]] = [{"type": "text", "text": user_content}]
            for img in images_b64:
                user_blocks.append(
                    {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": img}}
                )
            msg_content: Any = user_blocks
        else:
            msg_content = user_content
        payload = {
            "model": model_id,
            "system": system_prompt,
            "max_tokens": max_tokens,
            "temperature": temperature,
            "messages": [{"role": "user", "content": msg_content}],
        }
        resp = client.post(f"{base}/messages", headers=headers, json=payload)
        if resp.status_code >= 400:
            raise OpenCodeError(_extract_error_message(resp), resp.status_code)
        data = resp.json()
        blocks = data.get("content") or []
        text = "".join(
            str(b.get("text", ""))
            for b in blocks
            if isinstance(b, dict) and b.get("type") == "text"
        )
        stop_reason = str(data.get("stop_reason") or "")
        if stop_reason in ("max_tokens", "length"):
            thinking_chars = sum(
                len(str(b.get("thinking") or ""))
                for b in blocks
                if isinstance(b, dict) and b.get("type") in ("thinking", "reasoning")
            )
            raise _token_budget_error(
                "messages",
                data,
                reasoning_chars=thinking_chars,
                partial_chars=len(text.strip()),
            )
        if text.strip():
            return text
        raise _empty_response_error("messages", stop_reason)

    if protocol == "generate-content":
        parts: list[dict[str, Any]] = [{"text": user_content}]
        for img in (images_b64 or []):
            parts.append({"inlineData": {"mimeType": "image/png", "data": img}})
        payload = {
            "systemInstruction": {"parts": [{"text": system_prompt}]},
            "contents": [{"role": "user", "parts": parts}],
            "generationConfig": {"temperature": temperature, "maxOutputTokens": max_tokens},
        }
        url = f"{base}/models/{model_id}:generateContent"
        resp = client.post(url, headers=headers, json=payload)
        if resp.status_code >= 400:
            raise OpenCodeError(_extract_error_message(resp), resp.status_code)
        data = resp.json()
        cands = data.get("candidates") or []
        if cands and isinstance(cands[0], dict):
            candidate = cands[0]
            c_parts = (candidate.get("content") or {}).get("parts") or []
            text = "".join(
                str(p.get("text", ""))
                for p in c_parts
                if isinstance(p, dict) and not p.get("thought")
            )
            finish_reason = str(candidate.get("finishReason") or "")
            if finish_reason in ("MAX_TOKENS", "max_tokens", "length"):
                thought_chars = sum(
                    len(str(p.get("text", "")))
                    for p in c_parts
                    if isinstance(p, dict) and p.get("thought")
                )
                raise _token_budget_error(
                    "generate-content",
                    data,
                    reasoning_chars=thought_chars,
                    partial_chars=len(text.strip()),
                )
            if text.strip():
                return text
            raise _empty_response_error("generate-content", finish_reason)
        raise _empty_response_error("generate-content")

    raise OpenCodeError(f"Unsupported protocol: {protocol}")


def chat_complete(
    model_id: str | None,
    system_prompt: str,
    user_content: str,
    images_b64: list[str] | None = None,
    max_tokens: int = 4096,
    temperature: float = 0.2,
    timeout: float = 90.0,
    api_key: str | None = None,
) -> str:
    """Send a protocol-aware completion request to OpenCode Go.

    Features chat-completions fallback and one automatic retry with a larger
    output budget when a reasoning model exhausts tokens before answering.
    """
    cfg = load_config()
    key = (api_key if api_key is not None else cfg.get("opencode_api_key", "")).strip()
    if not key:
        raise OpenCodeError("No OpenCode Go API key configured.", status_code=401, error_type="unconfigured")

    target_model = (model_id or get_effective_model("default", cfg) or DEFAULT_MODEL).strip()
    meta = get_model_meta(target_model)
    protocol = meta.get("protocol") or "chat-completions"
    base_url = meta.get("base_url") or DEFAULT_CHAT_BASE
    headers = _build_headers(api_key=key, include_auth=True)

    output_limit = meta.get("output_limit")
    limit_cap = int(output_limit) if isinstance(output_limit, (int, float)) and output_limit > 0 else None
    first_budget = max(1, int(max_tokens))
    if limit_cap is not None:
        first_budget = min(first_budget, limit_cap)
    retry_cap = MAX_RETRY_OUTPUT_TOKENS if limit_cap is None else min(MAX_RETRY_OUTPUT_TOKENS, limit_cap)

    with httpx.Client(timeout=timeout) as client:
        active_protocol = protocol
        active_base = base_url

        def send(token_budget: int) -> str:
            nonlocal active_protocol, active_base
            try:
                return _build_and_send(
                    client, active_protocol, active_base, target_model, headers,
                    system_prompt, user_content, images_b64, token_budget, temperature,
                )
            except OpenCodeError as exc:
                # OpenCode Console translates text models across APIs; fall back on 400/404 if not already chat-completions
                if exc.status_code in (400, 404) and active_protocol != "chat-completions":
                    active_protocol = "chat-completions"
                    active_base = DEFAULT_CHAT_BASE
                    return _build_and_send(
                        client, active_protocol, active_base, target_model, headers,
                        system_prompt, user_content, images_b64, token_budget, temperature,
                    )
                raise

        try:
            return send(first_budget)
        except OpenCodeError as exc:
            if exc.error_type != "truncated_response" or first_budget >= retry_cap:
                raise
            retry_budget = min(retry_cap, max(first_budget * 2, first_budget + 2000))
            return send(retry_budget)


def extract_json_object(raw_text: str) -> Any:
    """Robustly extract the first JSON object or array from an LLM response."""
    text = (raw_text or "").strip()
    if not text:
        raise ValueError("Empty model response.")

    # Strip ```json ... ``` fences
    fenced = re.findall(r"```(?:json)?\s*(.*?)\s*```", text, flags=re.S | re.I)
    for candidate in fenced:
        try:
            return json.loads(candidate)
        except json.JSONDecodeError:
            pass

    # Direct parse
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass

    # Find outermost {...} or [...]
    decoder = json.JSONDecoder()
    for idx, ch in enumerate(text):
        if ch in "{[":
            try:
                obj, _ = decoder.raw_decode(text[idx:])
                return obj
            except json.JSONDecodeError:
                continue
    raise ValueError(f"Could not parse JSON from model response: {text[:240]}")


def test_connection(api_key: str | None = None, model_id: str | None = None) -> dict[str, Any]:
    """Verify API key validity, OpenCode Go entitlement, usage meter, and ping latency."""
    cfg = load_config()
    key = (api_key if api_key is not None else cfg.get("opencode_api_key", "")).strip()
    if not key:
        return {"ok": False, "status": "unconfigured", "message": "Please enter an OpenCode Go API key first."}

    target_model = (model_id or get_effective_model("default", cfg) or DEFAULT_MODEL).strip()
    usage_res = fetch_usage(api_key=key)
    if usage_res["status"] in ("invalid_key", "no_subscription"):
        return {
            "ok": False,
            "status": usage_res["status"],
            "message": usage_res["message"],
            "usage": None,
            "model": target_model,
        }

    t0 = time.perf_counter()
    try:
        reply = chat_complete(
            model_id=target_model,
            system_prompt="Reply with the single word OK.",
            user_content="ping",
            max_tokens=PING_MAX_TOKENS,
            temperature=0.0,
            timeout=30.0,
            api_key=key,
        )
        latency_ms = round((time.perf_counter() - t0) * 1000)
        return {
            "ok": True,
            "status": "ok",
            "message": f"Connected to {target_model} ({latency_ms} ms).",
            "latency_ms": latency_ms,
            "model": target_model,
            "reply_preview": reply.strip()[:40],
            "usage": usage_res.get("usage"),
        }
    except OpenCodeError as exc:
        return {
            "ok": False,
            "status": "model_error",
            "message": f"Model ping failed: {exc}",
            "model": target_model,
            "usage": usage_res.get("usage"),
        }
    except Exception as exc:
        return {
            "ok": False,
            "status": "error",
            "message": f"Connection error: {exc}",
            "model": target_model,
            "usage": usage_res.get("usage"),
        }
