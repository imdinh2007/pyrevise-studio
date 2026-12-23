"""End-to-end API tests: DB seeding, mistakes queue, Strict AI Gate matrix, mock exam, PDF analyze, and backup."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

UEH_PDF = Path("/home/antigravity/upload/2c4a2125-c926-495b-a10c-b5f0d4c2253a/ilovepdf_merged_compressed-lky4rt.pdf")


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("PYREVISE_DATA_DIR", str(tmp_path))
    from backend import database as db
    from backend.app import app

    db.init_db(force_seed=False)
    with TestClient(app) as tc:
        yield tc


def test_seed_decks_chapters_and_gotchas(client):
    decks = client.get("/api/decks").json()["decks"]
    assert len(decks) == 1
    d = decks[0]
    assert d["chapter_count"] == 8
    assert d["mcq_total"] == 79
    assert d["gotcha_total"] == 41
    assert d["coding_total"] == 25
    assert "8-chapter revision bank" in d["description"]

    chs = client.get(f"/api/decks/{d['id']}/chapters").json()["chapters"]
    assert len(chs) == 8
    assert [c["id"] for c in chs] == [f"ch0{i}" for i in range(1, 9)]
    assert all(c["summary_md"] and c["gotchas_md"] for c in chs)
    assert all("File I/O" not in c["title"] and "Exception Handling" not in c["title"] for c in chs)

    gotchas = client.get("/api/mcqs?is_gotcha=true").json()
    assert len(gotchas["items"]) == 41
    assert "Slicing & Indexing" in gotchas["gotcha_tags"]
    assert "Exceptions" not in gotchas["gotcha_tags"]
    assert "File & CSV" not in gotchas["gotcha_tags"]

    # Retired chapters and their questions/exercises are not served anymore.
    assert client.get("/api/chapters/ch09").status_code == 404
    assert client.get("/api/chapters/ch10").status_code == 404
    assert client.get("/api/mcqs?chapter_id=ch09").json()["items"] == []
    assert client.get("/api/mcqs?chapter_id=ch10").json()["items"] == []
    assert client.get("/api/coding/code_ch09_update_csv").status_code == 404
    assert client.get("/api/coding/code_ch10_safe_divide").status_code == 404
    coding_items = client.get("/api/coding").json()["items"]
    assert len(coding_items) == 25
    assert all(p["chapter_id"] not in ("ch09", "ch10") for p in coding_items)


def test_mcq_mistake_lifecycle_and_backup_roundtrip(client):
    mcqs = client.get("/api/mcqs?chapter_id=ch02").json()["items"]
    target = mcqs[0]
    wrong_idx = (target["correct_index"] + 1) % 4

    r1 = client.post(f"/api/mcqs/{target['id']}/answer", json={"selected_index": wrong_idx}).json()
    assert r1["is_correct"] is False
    mistakes = client.get("/api/mistakes").json()
    assert any(m["id"] == target["id"] for m in mistakes["mcqs"])

    # Answer right -> cleared from mistakes automatically
    r2 = client.post(f"/api/mcqs/{target['id']}/answer", json={"selected_index": target["correct_index"]}).json()
    assert r2["is_correct"] is True
    mistakes2 = client.get("/api/mistakes").json()
    assert all(m["id"] != target["id"] for m in mistakes2["mcqs"])

    # Export JSON backup
    exp = client.get("/api/backup/export")
    assert exp.status_code == 200
    backup_bytes = exp.content
    assert json.loads(backup_bytes)["schema_version"] == 1

    # Import back (idempotent merge)
    imp = client.post("/api/backup/import", files={"file": ("backup.json", backup_bytes, "application/json")})
    assert imp.status_code == 200
    assert imp.json()["ok"] is True


def test_coding_run_and_strict_ai_gate_matrix(client):
    prob = client.get("/api/coding/code_ch01_ball_motion").json()
    ref_code = prob["reference_solution"]

    # 1. Sample run works offline
    run_res = client.post("/api/coding/code_ch01_ball_motion/run", json={"code": ref_code}).json()
    assert run_res["passed"] is True

    # 2. Submit without API key -> pending_ai
    sub_off = client.post("/api/coding/code_ch01_ball_motion/submit", json={"code": ref_code}).json()
    assert sub_off["local_passed"] is True
    assert sub_off["ai_status"] == "unconfigured"
    assert sub_off["final_verdict"] == "pending_ai"
    assert "Add OpenCode Go API key" in sub_off["ai_feedback"]["verdict_summary"]

    # Configure fake API key
    s = client.put("/api/settings", json={"opencode_api_key": "oc_sk_fake_9999"}).json()
    assert s["has_api_key"] is True
    assert "9999" in s["api_key_masked"]
    assert "oc_sk_fake_9999" not in json.dumps(s)

    # 3. Tests pass + AI approves => true
    with patch(
        "backend.ai_service.chat_complete",
        return_value=json.dumps({
            "approved": True,
            "hardcoding_detected": False,
            "constraint_violation": False,
            "verdict_summary": "Clean general solution.",
            "logic_analysis": "Correct physics formulas.",
            "edge_cases_feedback": "Handles t=0 and negatives.",
            "improvements": "None needed.",
        }),
    ):
        sub_ok = client.post("/api/coding/code_ch01_ball_motion/submit", json={"code": ref_code}).json()
        assert sub_ok["final_verdict"] == "true"

    # 4. Tests pass + AI flags hardcoding => false
    with patch(
        "backend.ai_service.chat_complete",
        return_value=json.dumps({
            "approved": False,
            "hardcoding_detected": True,
            "constraint_violation": False,
            "verdict_summary": "Hardcoding detected.",
            "logic_analysis": "Suspicious lookup.",
            "edge_cases_feedback": "",
            "improvements": "Compute formula directly.",
        }),
    ):
        sub_hc = client.post("/api/coding/code_ch01_ball_motion/submit", json={"code": ref_code}).json()
        assert sub_hc["local_passed"] is True
        assert sub_hc["final_verdict"] == "false"

    # 5. Tests fail + AI approves => STILL false
    bad_code = "def ball_motion(h0, v0, t):\n    return (0, 0)\n"
    with patch(
        "backend.ai_service.chat_complete",
        return_value=json.dumps({
            "approved": True,
            "hardcoding_detected": False,
            "constraint_violation": False,
            "verdict_summary": "Approved",
            "logic_analysis": "",
            "edge_cases_feedback": "",
            "improvements": "",
        }),
    ):
        sub_bad = client.post("/api/coding/code_ch01_ball_motion/submit", json={"code": bad_code}).json()
        assert sub_bad["local_passed"] is False
        assert sub_bad["final_verdict"] == "false"


def test_mock_exam_flow(client):
    start = client.post("/api/mock-exam/start", json={"deck_id": "deck_ueh_cs_python", "count": 5, "gotchas_only": True}).json()
    assert len(start["questions"]) == 5
    assert "correct_index" not in start["questions"][0]
    answers = [{"mcq_id": q["id"], "selected_index": 0} for q in start["questions"]]
    fin = client.post("/api/mock-exam/finish", json={"deck_id": "deck_ueh_cs_python", "config": {"count": 5}, "answers": answers}).json()
    assert fin["total"] == 5
    assert 0.0 <= fin["score_pct"] <= 100.0
    hist = client.get("/api/mock-exam/history").json()["exams"]
    assert len(hist) == 1


def test_pdf_analyze_on_real_ueh_pdf(client):
    if not UEH_PDF.exists():
        pytest.skip("UEH PDF fixture missing")
    data = UEH_PDF.read_bytes()
    resp = client.post("/api/pdf/analyze", files={"file": ("ueh.pdf", data, "application/pdf")})
    assert resp.status_code == 200
    body = resp.json()
    assert body["page_count"] == 157
    assert body["flagged_count"] > 0
    assert len(body["extracted_text"]) > 10000


def test_clear_progress_erases_history_but_keeps_content_and_settings(client):
    """Clearing progress wipes attempts, submissions and exams only; content and settings survive."""
    from backend import database as db

    # 1. Record one wrong MCQ answer, one coding submission, and one mock exam.
    mcqs = client.get("/api/mcqs?chapter_id=ch02").json()["items"]
    target = mcqs[0]
    wrong_idx = (target["correct_index"] + 1) % 4
    ans = client.post(f"/api/mcqs/{target['id']}/answer", json={"selected_index": wrong_idx})
    assert ans.status_code == 200 and ans.json()["is_correct"] is False

    prob = client.get("/api/coding/code_ch01_ball_motion").json()
    submit = client.post("/api/coding/code_ch01_ball_motion/submit", json={"code": prob["reference_solution"]})
    assert submit.status_code == 200 and submit.json()["final_verdict"] == "pending_ai"

    exam = client.post("/api/mock-exam/start", json={"deck_id": "deck_ueh_cs_python", "count": 3}).json()
    answers = [{"mcq_id": q["id"], "selected_index": 0} for q in exam["questions"]]
    fin = client.post("/api/mock-exam/finish", json={"deck_id": "deck_ueh_cs_python", "config": {"count": 3}, "answers": answers})
    assert fin.status_code == 200

    # 2. Add a generated MCQ and save settings: both must survive the reset.
    db.insert_mcqs("ch02", [{
        "prompt": "Generated practice question?",
        "options": ["A", "B", "C", "D"],
        "correct_index": 0,
        "explanation": "Because.",
    }], source="ai_generated")
    saved_settings = client.put("/api/settings", json={"opencode_api_key": "oc_sk_fake_1234"}).json()
    assert saved_settings["has_api_key"] is True

    deck_before = next(d for d in client.get("/api/decks").json()["decks"] if d["id"] == "deck_ueh_cs_python")
    assert deck_before["chapter_count"] == 8
    assert deck_before["mcq_attempted"] >= 1
    assert deck_before["coding_total"] > 0
    assert len(client.get("/api/mock-exam/history").json()["exams"]) == 1

    # 3. Clear progress.
    res = client.delete("/api/progress")
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["cleared"] == {"mcq_attempts": 4, "coding_submissions": 1, "mock_exams": 1}
    assert body["total_cleared"] == 6

    # Progress is gone everywhere it is surfaced.
    deck_after = next(d for d in client.get("/api/decks").json()["decks"] if d["id"] == "deck_ueh_cs_python")
    assert deck_after["mcq_total"] == deck_before["mcq_total"]
    assert deck_after["coding_total"] == deck_before["coding_total"]
    assert deck_after["gotcha_total"] == deck_before["gotcha_total"]
    assert deck_after["mcq_attempted"] == 0
    assert deck_after["mcq_correct"] == 0
    assert deck_after["coding_passed"] == 0
    assert deck_after["mistake_count"] == 0

    chapters = client.get("/api/decks/deck_ueh_cs_python/chapters").json()["chapters"]
    assert len(chapters) == 8
    assert all(c["mastery_pct"] == 0.0 and c["mcq_attempted"] == 0 and c["coding_passed"] == 0 for c in chapters)

    chapter = client.get("/api/chapters/ch02").json()
    assert chapter["stats"]["mastery_pct"] == 0.0
    assert all(m["last_attempt"] is None for m in chapter["mcqs"])
    assert len(chapter["mcqs"]) == len(mcqs) + 1  # generated question kept
    assert len(chapter["coding_problems"]) > 0

    assert client.get("/api/mistakes").json() == {"mcqs": [], "coding_problems": []}
    assert client.get("/api/mock-exam/history").json()["exams"] == []
    assert client.get("/api/coding/code_ch01_ball_motion/submissions").json()["submissions"] == []

    prob_after = client.get("/api/coding/code_ch01_ball_motion").json()
    assert prob_after["latest_submission"] is None
    assert prob_after["latest_verdict"] is None
    assert prob_after["reference_solution"] == prob["reference_solution"]
    assert prob_after["visible_tests"] == prob["visible_tests"]

    # Settings and generated content are untouched.
    settings = client.get("/api/settings").json()
    assert settings["has_api_key"] is True
    assert settings["api_key_masked"] == saved_settings["api_key_masked"]
    generated = client.get("/api/mcqs?chapter_id=ch02&source=ai_generated").json()["items"]
    assert any(m["prompt"] == "Generated practice question?" for m in generated)

    # 4. Clearing again is a safe no-op.
    again = client.delete("/api/progress").json()
    assert again["ok"] is True
    assert again["cleared"] == {"mcq_attempts": 0, "coding_submissions": 0, "mock_exams": 0}
    assert again["total_cleared"] == 0


def test_init_db_prunes_retired_chapters_from_existing_database(client):
    """Older databases still holding ch09/ch10 are cleaned automatically on startup."""
    from backend import database as db

    # Simulate an older local database that still has the two retired chapters.
    with db.get_conn() as conn:
        conn.execute(
            "INSERT INTO chapters (id, deck_id, order_index, title) VALUES ('ch09', 'deck_ueh_cs_python', 9, 'File I/O & CSV Processing')"
        )
        conn.execute(
            "INSERT INTO chapters (id, deck_id, order_index, title) VALUES ('ch10', 'deck_ueh_cs_python', 10, 'Exception Handling (try / except / finally)')"
        )
        conn.execute(
            "INSERT INTO mcqs (id, chapter_id, prompt, options_json, correct_index, created_at) "
            "VALUES ('legacy_ch09_mcq', 'ch09', 'Legacy file question?', '[\"A\", \"B\", \"C\", \"D\"]', 0, '2026-01-01T00:00:00+00:00')"
        )
        conn.execute(
            "INSERT INTO coding_problems (id, chapter_id, title, description_md, created_at) "
            "VALUES ('legacy_ch10_code', 'ch10', 'Legacy try/except task', 'Legacy.', '2026-01-01T00:00:00+00:00')"
        )
        conn.execute(
            "UPDATE decks SET description = 'Complete 10-chapter revision bank legacy copy' WHERE id = 'deck_ueh_cs_python'"
        )
    db.record_mcq_attempt("legacy_ch09_mcq", 0, mode="practice")
    db.record_coding_submission(
        problem_id="legacy_ch10_code",
        submitted_code="pass",
        local_passed=False,
        ast_passed=False,
        visible_summary={},
        hidden_summary={},
        random_summary={},
        ai_status="unconfigured",
        ai_approved=None,
        ai_feedback={},
        final_verdict="false",
    )

    # Progress and custom content outside the retired chapters must survive.
    kept_mcq = client.get("/api/mcqs?chapter_id=ch02").json()["items"][0]
    answered = client.post(f"/api/mcqs/{kept_mcq['id']}/answer", json={"selected_index": kept_mcq["correct_index"]})
    assert answered.status_code == 200 and answered.json()["is_correct"] is True
    with db.get_conn() as conn:
        conn.execute(
            "INSERT INTO decks (id, title, description, source_pdf, is_seed, created_at) "
            "VALUES ('deck_custom', 'Custom deck', '', '', 0, '2026-01-01T00:00:00+00:00')"
        )
        conn.execute(
            "INSERT INTO chapters (id, deck_id, order_index, title) VALUES ('ch99', 'deck_custom', 1, 'My custom chapter')"
        )

    db.init_db()

    # Retired chapters and everything that belonged only to them are gone.
    assert db.get_chapter_detail("ch09") is None
    assert db.get_chapter_detail("ch10") is None
    seed_chapters = db.list_chapters("deck_ueh_cs_python")
    assert len(seed_chapters) == 8
    assert [c["id"] for c in seed_chapters] == [f"ch0{i}" for i in range(1, 9)]
    with db.get_conn() as conn:
        assert conn.execute("SELECT COUNT(*) FROM mcqs WHERE id = 'legacy_ch09_mcq'").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM coding_problems WHERE id = 'legacy_ch10_code'").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM mcq_attempts WHERE mcq_id = 'legacy_ch09_mcq'").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM coding_submissions WHERE problem_id = 'legacy_ch10_code'").fetchone()[0] == 0
        desc = conn.execute("SELECT description FROM decks WHERE id = 'deck_ueh_cs_python'").fetchone()[0]
        assert desc == "Complete 8-chapter revision bank legacy copy"

    # The custom deck and the learner's progress on remaining chapters are untouched.
    assert len(db.list_chapters("deck_custom")) == 1
    assert db.get_chapter_detail("ch99")["title"] == "My custom chapter"
    deck = next(d for d in db.list_decks() if d["id"] == "deck_ueh_cs_python")
    assert deck["chapter_count"] == 8
    assert deck["mcq_total"] == 79
    assert deck["coding_total"] == 25
    assert deck["mcq_attempted"] == 1
    assert deck["mcq_correct"] == 1
    kept_detail = db.get_chapter_detail("ch02")
    assert any(m["last_attempt"] and m["last_attempt"]["is_correct"] for m in kept_detail["mcqs"])

    # Running init_db again is idempotent.
    db.init_db()
    assert len(db.list_chapters("deck_ueh_cs_python")) == 8
    assert len(db.list_chapters("deck_custom")) == 1


def test_ai_generate_surfaces_truncation_error_without_saving(client):
    """A reasoning-budget cutoff returns an actionable 502 message and saves nothing."""
    from backend.opencode_client import OpenCodeError

    client.put("/api/settings", json={"opencode_api_key": "oc_sk_fake_1234"})
    before = client.get("/api/mcqs?chapter_id=ch01").json()["items"]
    err = OpenCodeError(
        "The model hit its output-token limit while reasoning and did not finish its final answer "
        "(3,600 output tokens used; 3,600 reasoning tokens) [chat-completions]. "
        "Increase the token budget or request fewer items.",
        error_type="truncated_response",
    )
    with patch("backend.ai_service.chat_complete", side_effect=err):
        resp = client.post(
            "/api/ai/generate",
            json={"chapter_id": "ch01", "question_kind": "mcq", "count": 8, "difficulty": "hard", "focus_gotchas": True},
        )
    assert resp.status_code == 502
    detail = resp.json()["detail"]
    assert "output-token limit while reasoning" in detail
    assert "3,600 reasoning tokens" in detail
    after = client.get("/api/mcqs?chapter_id=ch01").json()["items"]
    assert len(after) == len(before)


def test_delete_coding_exercise_removes_it_and_its_submissions(client):
    """Deleting one coding exercise removes only that exercise and its history."""
    from backend import database as db

    before = client.get("/api/coding?chapter_id=ch01").json()["items"]
    assert len(before) >= 2
    target = before[0]
    survivor = before[1]

    db.record_coding_submission(
        target["id"],
        "def solution():\n    return 1\n",
        True,
        True,
        {"passed": 1, "total": 1},
        {"passed": 1, "total": 1},
        {"passed": 1, "total": 1},
        "approved",
        True,
        {"verdict_summary": "Clean solution."},
        "true",
    )
    assert len(client.get(f"/api/coding/{target['id']}/submissions").json()["submissions"]) == 1

    resp = client.delete(f"/api/coding/{target['id']}")
    assert resp.status_code == 200
    assert resp.json() == {"ok": True, "deleted": target["id"]}

    assert client.get(f"/api/coding/{target['id']}").status_code == 404
    assert client.get(f"/api/coding/{target['id']}/submissions").json()["submissions"] == []
    remaining_ids = [p["id"] for p in client.get("/api/coding?chapter_id=ch01").json()["items"]]
    assert target["id"] not in remaining_ids
    assert survivor["id"] in remaining_ids

    # The survivor's content is untouched and the deck count drops by one.
    assert client.get(f"/api/coding/{survivor['id']}").status_code == 200
    deck = client.get("/api/decks").json()["decks"][0]
    assert deck["coding_total"] == 24

    # A normal app restart runs init_db(); the deliberately deleted seed item must stay gone.
    db.init_db()
    assert client.get(f"/api/coding/{target['id']}").status_code == 404

    # Deleting the same exercise twice returns a clear 404.
    assert client.delete(f"/api/coding/{target['id']}").status_code == 404
