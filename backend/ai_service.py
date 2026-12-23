"""AI analysis, Strict AI Gate grading, and self-verified question generation services."""

from __future__ import annotations

import json
from typing import Any

from .config import get_effective_model, load_config
from .opencode_client import OpenCodeError, chat_complete, extract_json_object
from .test_runner import run_full_evaluation

# Reasoning models spend part of the completion budget on hidden reasoning
# before emitting final JSON, so analysis and generation need generous headroom.
ANALYSIS_MAX_TOKENS = 8000
GENERATION_MAX_TOKENS = 16000


def _lang_instruction(lang: str) -> str:
    if lang == "vi":
        return "Write all explanations, feedback, prompts, and summaries in Vietnamese (keeping Python code and function names verbatim in English)."
    return "Write all explanations, feedback, prompts, and summaries in clear English (keeping Python code and original function names verbatim)."


def analyze_coding_submission(
    problem: dict[str, Any],
    student_code: str,
    eval_result: dict[str, Any],
) -> dict[str, Any]:
    """Run OpenCode Go anti-hardcoding & logic analysis, enforcing the Strict AI Gate verdict."""
    cfg = load_config()
    api_key = (cfg.get("opencode_api_key") or "").strip()
    local_passed = bool(eval_result.get("local_passed"))
    ast_passed = bool(eval_result.get("ast_passed"))

    if not api_key:
        if local_passed and ast_passed:
            return {
                "ai_status": "unconfigured",
                "ai_approved": None,
                "ai_feedback": {
                    "verdict_summary": "Tests Passed — Add OpenCode Go API key for AI verification",
                    "logic_analysis": "All visible, hidden edge-case, and randomized local tests passed. Configure your OpenCode Go API key in Settings to unlock AI anti-hardcoding review and earn a final True verdict.",
                    "edge_cases_feedback": "",
                    "improvements": "",
                },
                "final_verdict": "pending_ai",
            }
        return {
            "ai_status": "unconfigured",
            "ai_approved": None,
            "ai_feedback": {
                "verdict_summary": "Local tests or constraints failed (AI review unavailable without API key).",
                "logic_analysis": "Fix the failing test cases or AST constraint violations above. Add your OpenCode Go API key in Settings for detailed AI debugging analysis.",
                "edge_cases_feedback": "",
                "improvements": "",
            },
            "final_verdict": "false",
        }

    lang = cfg.get("ai_language", "en")
    model_id = get_effective_model("analysis", cfg)

    system_prompt = (
        "You are a strict computer science teaching assistant grading a student's Python submission. "
        "Your job is to verify genuine algorithmic understanding and detect:\n"
        "1. Hardcoding visible example inputs/outputs (if/elif lookup tables or literal branches copying sample cases).\n"
        "2. Constraint circumvention (e.g., aliasing/obfuscating forbidden built-ins like max/sorted, or bypassing required try/except or loops).\n"
        "3. Hidden edge-case bugs or poor logic.\n"
        f"{_lang_instruction(lang)}\n"
        "Respond ONLY with a valid JSON object matching this exact schema:\n"
        "{\n"
        '  "approved": boolean,\n'
        '  "hardcoding_detected": boolean,\n'
        '  "constraint_violation": boolean,\n'
        '  "verdict_summary": string,\n'
        '  "logic_analysis": string,\n'
        '  "edge_cases_feedback": string,\n'
        '  "improvements": string\n'
        "}"
    )

    user_payload = {
        "problem_title": problem.get("title"),
        "runner_type": problem.get("runner_type"),
        "entry_point": problem.get("entry_point"),
        "problem_description": problem.get("description_md"),
        "constraints": problem.get("constraints", {}),
        "visible_examples": problem.get("visible_tests", []),
        "student_code": student_code,
        "local_evaluation": {
            "local_passed": local_passed,
            "ast_passed": ast_passed,
            "ast_violations": eval_result.get("ast", {}).get("violations", []),
            "ast_warnings": eval_result.get("ast", {}).get("warnings", []),
            "visible_passed": f"{eval_result['visible']['passed_count']}/{eval_result['visible']['total']}",
            "hidden_passed": f"{eval_result['hidden']['passed_count']}/{eval_result['hidden']['total']}",
            "random_passed": f"{eval_result['random']['passed_count']}/{eval_result['random']['total']}",
            "hidden_failures": eval_result["hidden"].get("failures", []),
            "random_failures": eval_result["random"].get("failures", []),
        },
    }

    try:
        raw = chat_complete(
            model_id=model_id,
            system_prompt=system_prompt,
            user_content=json.dumps(user_payload, ensure_ascii=False, indent=2),
            max_tokens=ANALYSIS_MAX_TOKENS,
            temperature=0.1,
        )
        parsed = extract_json_object(raw)
        if not isinstance(parsed, dict):
            raise ValueError("AI response was not a JSON object.")
        approved = bool(parsed.get("approved", False))
        hardcoding = bool(parsed.get("hardcoding_detected", False))
        constraint_viol = bool(parsed.get("constraint_violation", False))
        strict_ok = local_passed and ast_passed and approved and (not hardcoding) and (not constraint_viol)
        feedback = {
            "verdict_summary": str(parsed.get("verdict_summary") or ("Approved" if strict_ok else "Needs revision")),
            "logic_analysis": str(parsed.get("logic_analysis") or ""),
            "edge_cases_feedback": str(parsed.get("edge_cases_feedback") or ""),
            "improvements": str(parsed.get("improvements") or ""),
            "hardcoding_detected": hardcoding,
            "constraint_violation": constraint_viol,
            "model_used": model_id,
        }
        return {
            "ai_status": "ok",
            "ai_approved": bool(approved and not hardcoding and not constraint_viol),
            "ai_feedback": feedback,
            "final_verdict": "true" if strict_ok else "false",
        }
    except (OpenCodeError, ValueError, Exception) as exc:
        return {
            "ai_status": "error",
            "ai_approved": None,
            "ai_feedback": {
                "verdict_summary": f"AI verification failed: {exc}",
                "logic_analysis": "Local tests completed, but OpenCode Go could not return a valid review. Please retry Submit once connectivity/model settings are verified.",
                "edge_cases_feedback": "",
                "improvements": "",
                "model_used": model_id,
            },
            "final_verdict": "pending_ai" if (local_passed and ast_passed) else "false",
        }


def generate_mcqs(
    chapter: dict[str, Any],
    count: int = 4,
    difficulty: str = "medium",
    focus_gotchas: bool = True,
    language: str | None = None,
) -> list[dict[str, Any]]:
    """Generate fresh MCQs tailored to a chapter using OpenCode Go."""
    cfg = load_config()
    lang = language or cfg.get("ai_language", "en")
    model_id = get_effective_model("generation", cfg)

    gotcha_clause = (
        "Focus heavily on subtle Python edge cases and gotchas (out-of-bounds slicing like a[0:100] vs a[100], "
        "negative steps, // vs /, mutable aliasing, sort() returning None, {} vs set(), (5,) vs (5), "
        "scope errors, float precision, CSV string sorting, etc.). Mark them is_gotcha: true and question_type: 'edge_case_trap'."
        if focus_gotchas
        else "Mix conceptual, output_tracing, bug_spotting, and edge_case_trap question types evenly."
    )

    system_prompt = (
        "You are an expert computer science professor writing rigorous multiple-choice revision questions for Python. "
        f"{_lang_instruction(lang)}\n"
        f"{gotcha_clause}\n"
        "Every code snippet MUST execute accurately in Python 3.12 and match the single correct option index (0-3).\n"
        "Respond ONLY with a valid JSON object: {\"mcqs\": [ ... ]} where each item has:\n"
        "{\n"
        '  "question_type": "conceptual" | "output_tracing" | "bug_spotting" | "edge_case_trap",\n'
        '  "is_gotcha": boolean,\n'
        '  "gotcha_tag": string (e.g. "Slicing & Indexing", "Division & Math", "Mutability & Aliasing", "Collections", "range() & Loops", "NumPy Views & Broadcasting", "Scope & Functions", "File & CSV", "Exceptions", or ""),\n'
        '  "difficulty": "easy" | "medium" | "hard",\n'
        '  "prompt": string,\n'
        '  "code_snippet": string (empty if pure theory),\n'
        '  "options": [string, string, string, string],\n'
        '  "correct_index": 0 | 1 | 2 | 3,\n'
        '  "explanation": string\n'
        "}"
    )

    user_content = (
        f"Chapter: {chapter.get('title')}\n"
        f"Vietnamese topic label: {chapter.get('subtitle_vi', '')}\n"
        f"Chapter notes:\n{chapter.get('summary_md', '')}\n\n"
        f"Gotchas reference:\n{chapter.get('gotchas_md', '')}\n\n"
        f"Generate exactly {count} NEW, non-trivial MCQs at '{difficulty}' difficulty."
    )

    raw = chat_complete(
        model_id=model_id,
        system_prompt=system_prompt,
        user_content=user_content,
        max_tokens=GENERATION_MAX_TOKENS,
        temperature=0.45,
    )
    data = extract_json_object(raw)
    items = data.get("mcqs", data) if isinstance(data, dict) else data
    if not isinstance(items, list):
        raise ValueError("Model did not return a JSON list of MCQs.")
    cleaned = []
    for item in items:
        if not isinstance(item, dict):
            continue
        opts = item.get("options")
        if not isinstance(opts, list) or len(opts) != 4:
            continue
        cleaned.append(item)
    return cleaned


def _verify_coding_candidate(candidate: dict[str, Any]) -> tuple[bool, dict[str, Any]]:
    """Run local anti-hardcoding evaluation on the candidate's own reference_solution."""
    if not candidate.get("reference_solution") or not candidate.get("visible_tests"):
        return False, {"error": "Missing reference_solution or visible_tests"}
    eval_res = run_full_evaluation(candidate, candidate["reference_solution"], random_count=4)
    return bool(eval_res.get("local_passed") and eval_res.get("ast_passed")), eval_res


def generate_coding_problem(
    chapter: dict[str, Any],
    difficulty: str = "medium",
    focus_gotchas: bool = True,
    language: str | None = None,
) -> dict[str, Any]:
    """Generate a single runnable Python coding problem and self-verify it locally (1 repair retry)."""
    cfg = load_config()
    lang = language or cfg.get("ai_language", "en")
    model_id = get_effective_model("generation", cfg)

    preferred_runner = "function"
    title_low = (chapter.get("title") or "").lower()
    if "numpy" in title_low:
        preferred_runner = "numpy_function"
    elif "file" in title_low or "csv" in title_low:
        preferred_runner = "file_csv"

    system_prompt = (
        "You are an expert computer science instructor creating a self-contained runnable Python coding exercise "
        "with strict anti-hardcoding tests.\n"
        f"{_lang_instruction(lang)}\n"
        "Respond ONLY with ONE valid JSON object matching this exact schema:\n"
        "{\n"
        '  "title": string,\n'
        '  "difficulty": "easy" | "medium" | "hard",\n'
        f'  "runner_type": "{preferred_runner}" (or "function" / "stdin_stdout"),\n'
        '  "entry_point": string (function name, or "" for stdin_stdout),\n'
        '  "description_md": string,\n'
        '  "starter_code": string,\n'
        '  "reference_solution": string (complete working Python 3.12 code),\n'
        '  "hints": [string, string],\n'
        '  "constraints": {"forbidden_calls": [string], "required_constructs": [string]},\n'
        '  "visible_tests": [{"label": string, "args": [...], "expected": ...} OR {"label": string, "stdin": "...", "expected_stdout": "..."}],\n'
        '  "hidden_tests": [4-6 edge case tests matching visible_tests format],\n'
        '  "random_generator_code": "def generate_cases(rng, count):\\n    ..." (returns list of test dicts with ONLY inputs, no expected values; use standard Python `rng` methods like randint/uniform/choice/sample)\n'
        "}\n"
        "IMPORTANT: For numpy arrays in JSON, wrap them as {\"__ndarray__\": [[...]], \"dtype\": \"int64\"} or \"float64\". "
        "Ensure reference_solution passes every single visible, hidden, and random test and satisfies constraints! "
        "For file_csv exercises, use setup_files and args referencing relative filenames."
    )

    user_prompt = (
        f"Chapter: {chapter.get('title')}\n"
        f"Summary:\n{chapter.get('summary_md', '')}\n\n"
        f"Gotchas to emphasize: {'Yes — include an edge-case trap in hidden tests!' if focus_gotchas else 'Standard coverage.'}\n"
        f"Gotchas ref:\n{chapter.get('gotchas_md', '')}\n\n"
        f"Create 1 original, crisp '{difficulty}' coding problem for this chapter."
    )

    last_err = ""
    for attempt in range(2):
        prompt = user_prompt if attempt == 0 else (
            f"{user_prompt}\n\nYour previous attempt failed local self-verification with this error:\n{last_err}\n"
            "Return a corrected complete JSON coding problem whose reference_solution passes 100% of its own tests."
        )
        raw = chat_complete(
            model_id=model_id,
            system_prompt=system_prompt,
            user_content=prompt,
            max_tokens=GENERATION_MAX_TOKENS,
            temperature=0.35 if attempt == 0 else 0.15,
        )
        candidate = extract_json_object(raw)
        if not isinstance(candidate, dict):
            last_err = "Response was not a JSON object."
            continue
        ok, eval_res = _verify_coding_candidate(candidate)
        if ok:
            candidate["self_verified"] = True
            return candidate
        last_err = json.dumps(eval_res, ensure_ascii=False)[:1200]

    raise ValueError(f"Generated coding problem failed local self-verification after retry: {last_err[:300]}")
