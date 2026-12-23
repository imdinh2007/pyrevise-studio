"""SQLite database layer, idempotent seeding, mastery stats, and JSON backup."""

from __future__ import annotations

import json
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Iterator

from .config import SEED_PATH, get_db_path


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


@contextmanager
def get_conn() -> Iterator[sqlite3.Connection]:
    db_path = get_db_path()
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=15.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS decks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT DEFAULT '',
    source_pdf TEXT DEFAULT '',
    is_seed INTEGER DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chapters (
    id TEXT PRIMARY KEY,
    deck_id TEXT NOT NULL,
    order_index INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    subtitle_vi TEXT DEFAULT '',
    page_range TEXT DEFAULT '',
    summary_md TEXT DEFAULT '',
    gotchas_md TEXT DEFAULT '',
    FOREIGN KEY (deck_id) REFERENCES decks(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS mcqs (
    id TEXT PRIMARY KEY,
    chapter_id TEXT NOT NULL,
    question_type TEXT NOT NULL DEFAULT 'conceptual',
    is_gotcha INTEGER DEFAULT 0,
    gotcha_tag TEXT DEFAULT '',
    difficulty TEXT DEFAULT 'medium',
    source TEXT DEFAULT 'pdf_original',
    prompt TEXT NOT NULL,
    code_snippet TEXT DEFAULT '',
    options_json TEXT NOT NULL,
    correct_index INTEGER NOT NULL,
    explanation TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    FOREIGN KEY (chapter_id) REFERENCES chapters(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS mcq_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mcq_id TEXT NOT NULL,
    selected_index INTEGER NOT NULL,
    is_correct INTEGER NOT NULL,
    mode TEXT DEFAULT 'practice',
    created_at TEXT NOT NULL,
    FOREIGN KEY (mcq_id) REFERENCES mcqs(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS coding_problems (
    id TEXT PRIMARY KEY,
    chapter_id TEXT NOT NULL,
    title TEXT NOT NULL,
    difficulty TEXT DEFAULT 'medium',
    source TEXT DEFAULT 'pdf_original',
    runner_type TEXT NOT NULL DEFAULT 'function',
    entry_point TEXT DEFAULT '',
    description_md TEXT NOT NULL,
    starter_code TEXT DEFAULT '',
    reference_solution TEXT DEFAULT '',
    hints_json TEXT DEFAULT '[]',
    constraints_json TEXT DEFAULT '{}',
    visible_tests_json TEXT DEFAULT '[]',
    hidden_tests_json TEXT DEFAULT '[]',
    random_generator_code TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    FOREIGN KEY (chapter_id) REFERENCES chapters(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS coding_submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    problem_id TEXT NOT NULL,
    submitted_code TEXT NOT NULL,
    local_passed INTEGER NOT NULL,
    ast_passed INTEGER NOT NULL,
    visible_summary_json TEXT DEFAULT '{}',
    hidden_summary_json TEXT DEFAULT '{}',
    random_summary_json TEXT DEFAULT '{}',
    ai_status TEXT DEFAULT 'unconfigured',
    ai_approved INTEGER,
    ai_feedback_json TEXT DEFAULT '{}',
    final_verdict TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (problem_id) REFERENCES coding_problems(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS mock_exams (
    id TEXT PRIMARY KEY,
    deck_id TEXT,
    config_json TEXT NOT NULL,
    score_pct REAL NOT NULL,
    details_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rpg_profile (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    hero_name TEXT NOT NULL DEFAULT 'Apprentice',
    hero_class TEXT NOT NULL DEFAULT '',
    level INTEGER NOT NULL DEFAULT 1,
    xp INTEGER NOT NULL DEFAULT 0,
    hp INTEGER NOT NULL DEFAULT 100,
    max_hp INTEGER NOT NULL DEFAULT 100,
    gold INTEGER NOT NULL DEFAULT 50,
    streak INTEGER NOT NULL DEFAULT 0,
    best_streak INTEGER NOT NULL DEFAULT 0,
    equipped_weapon TEXT NOT NULL DEFAULT 'wpn_wooden_wand',
    equipped_armor TEXT NOT NULL DEFAULT 'arm_linen_cloak',
    equipped_pet TEXT NOT NULL DEFAULT '',
    active_title TEXT NOT NULL DEFAULT 'Novice Coder',
    inventory_json TEXT NOT NULL DEFAULT '{"potion_hp": 2, "hint_scroll": 2}',
    owned_items_json TEXT NOT NULL DEFAULT '["wpn_wooden_wand", "arm_linen_cloak"]',
    unlocked_titles_json TEXT NOT NULL DEFAULT '["Novice Coder"]',
    unlocked_badges_json TEXT NOT NULL DEFAULT '[]',
    opened_chests_json TEXT NOT NULL DEFAULT '[]',
    defeated_bosses_json TEXT NOT NULL DEFAULT '[]',
    bestiary_json TEXT NOT NULL DEFAULT '{}',
    stats_json TEXT NOT NULL DEFAULT '{}',
    audio_sfx INTEGER NOT NULL DEFAULT 1,
    audio_bgm INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chapters_deck ON chapters(deck_id, order_index);
CREATE INDEX IF NOT EXISTS idx_mcqs_chapter ON mcqs(chapter_id);
CREATE INDEX IF NOT EXISTS idx_mcqs_gotcha ON mcqs(is_gotcha, gotcha_tag);
CREATE INDEX IF NOT EXISTS idx_mcq_attempts_mcq ON mcq_attempts(mcq_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_coding_chapter ON coding_problems(chapter_id);
CREATE INDEX IF NOT EXISTS idx_coding_sub_prob ON coding_submissions(problem_id, id DESC);
"""


def _loads(raw: str | None, fallback: Any) -> Any:
    if not raw:
        return fallback
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return fallback


# Chapters retired from the UEH seed deck. Existing local databases are pruned
# on startup so the study bank stays in sync with backend/data/ueh_seed.json.
SEED_DECK_ID = "deck_ueh_cs_python"
RETIRED_SEED_CHAPTER_IDS = ("ch09", "ch10")


def prune_retired_seed_chapters(conn: sqlite3.Connection) -> int:
    """Delete retired seed chapters and their quizzes/exercises from existing databases.

    Foreign-key cascades remove the chapter's MCQs, coding problems, attempts,
    and submissions. Custom decks and all other chapters are untouched.
    """
    placeholders = ",".join("?" * len(RETIRED_SEED_CHAPTER_IDS))
    cur = conn.execute(
        f"DELETE FROM chapters WHERE deck_id = ? AND id IN ({placeholders})",
        (SEED_DECK_ID, *RETIRED_SEED_CHAPTER_IDS),
    )
    deleted = cur.rowcount
    # Keep the deck summary in sync with the trimmed 8-chapter seed.
    conn.execute(
        "UPDATE decks SET description = REPLACE(description, 'Complete 10-chapter', 'Complete 8-chapter') "
        "WHERE id = ? AND description LIKE '%Complete 10-chapter%'",
        (SEED_DECK_ID,),
    )
    return deleted


def init_db(force_seed: bool = False) -> None:
    """Create schema, load ueh_seed.json on first startup, and prune retired chapters."""
    with get_conn() as conn:
        conn.executescript(SCHEMA_SQL)
        count = conn.execute("SELECT COUNT(*) FROM decks").fetchone()[0]
        if count == 0 or force_seed:
            seed_from_file(conn)
        prune_retired_seed_chapters(conn)


def seed_from_file(conn: sqlite3.Connection) -> None:
    if not SEED_PATH.exists():
        return
    seed = json.loads(SEED_PATH.read_text(encoding="utf-8"))
    now = utc_now_iso()

    for deck in seed.get("decks", []):
        conn.execute(
            """INSERT OR IGNORE INTO decks (id, title, description, source_pdf, is_seed, created_at)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (
                deck["id"],
                deck["title"],
                deck.get("description", ""),
                deck.get("source_pdf", ""),
                1 if deck.get("is_seed", True) else 0,
                deck.get("created_at") or now,
            ),
        )

    for ch in seed.get("chapters", []):
        conn.execute(
            """INSERT OR IGNORE INTO chapters
               (id, deck_id, order_index, title, subtitle_vi, page_range, summary_md, gotchas_md)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                ch["id"],
                ch["deck_id"],
                ch.get("order_index", 0),
                ch["title"],
                ch.get("subtitle_vi", ""),
                ch.get("page_range", ""),
                ch.get("summary_md", ""),
                ch.get("gotchas_md", ""),
            ),
        )

    for m in seed.get("mcqs", []):
        conn.execute(
            """INSERT OR IGNORE INTO mcqs
               (id, chapter_id, question_type, is_gotcha, gotcha_tag, difficulty, source,
                prompt, code_snippet, options_json, correct_index, explanation, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                m["id"],
                m["chapter_id"],
                m.get("question_type", "conceptual"),
                1 if m.get("is_gotcha") else 0,
                m.get("gotcha_tag", ""),
                m.get("difficulty", "medium"),
                m.get("source", "pdf_original"),
                m["prompt"],
                m.get("code_snippet", ""),
                json.dumps(m["options"], ensure_ascii=False),
                int(m["correct_index"]),
                m.get("explanation", ""),
                m.get("created_at") or now,
            ),
        )

    for p in seed.get("coding_problems", []):
        conn.execute(
            """INSERT OR IGNORE INTO coding_problems
               (id, chapter_id, title, difficulty, source, runner_type, entry_point,
                description_md, starter_code, reference_solution, hints_json,
                constraints_json, visible_tests_json, hidden_tests_json,
                random_generator_code, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                p["id"],
                p["chapter_id"],
                p["title"],
                p.get("difficulty", "medium"),
                p.get("source", "pdf_original"),
                p.get("runner_type", "function"),
                p.get("entry_point", ""),
                p["description_md"],
                p.get("starter_code", ""),
                p.get("reference_solution", ""),
                json.dumps(p.get("hints", []), ensure_ascii=False),
                json.dumps(p.get("constraints", {}), ensure_ascii=False),
                json.dumps(p.get("visible_tests", []), ensure_ascii=False),
                json.dumps(p.get("hidden_tests", []), ensure_ascii=False),
                p.get("random_generator_code", ""),
                p.get("created_at") or now,
            ),
        )


def serialize_mcq(row: sqlite3.Row, include_answer: bool = True, latest_attempt: sqlite3.Row | None = None) -> dict[str, Any]:
    item: dict[str, Any] = {
        "id": row["id"],
        "chapter_id": row["chapter_id"],
        "question_type": row["question_type"],
        "is_gotcha": bool(row["is_gotcha"]),
        "gotcha_tag": row["gotcha_tag"] or "",
        "difficulty": row["difficulty"],
        "source": row["source"],
        "prompt": row["prompt"],
        "code_snippet": row["code_snippet"] or "",
        "options": _loads(row["options_json"], []),
        "created_at": row["created_at"],
    }
    if include_answer:
        item["correct_index"] = row["correct_index"]
        item["explanation"] = row["explanation"] or ""
    if "chapter_title" in row.keys():
        item["chapter_title"] = row["chapter_title"]
    if "deck_id" in row.keys():
        item["deck_id"] = row["deck_id"]
    if latest_attempt is not None:
        item["last_attempt"] = {
            "selected_index": latest_attempt["selected_index"],
            "is_correct": bool(latest_attempt["is_correct"]),
            "mode": latest_attempt["mode"],
            "created_at": latest_attempt["created_at"],
        }
    else:
        item["last_attempt"] = None
    return item


def serialize_coding_summary(row: sqlite3.Row, latest_sub: sqlite3.Row | None = None) -> dict[str, Any]:
    item: dict[str, Any] = {
        "id": row["id"],
        "chapter_id": row["chapter_id"],
        "title": row["title"],
        "difficulty": row["difficulty"],
        "source": row["source"],
        "runner_type": row["runner_type"],
        "entry_point": row["entry_point"] or "",
        "created_at": row["created_at"],
    }
    if "chapter_title" in row.keys():
        item["chapter_title"] = row["chapter_title"]
    if "deck_id" in row.keys():
        item["deck_id"] = row["deck_id"]
    if latest_sub is not None:
        item["latest_verdict"] = latest_sub["final_verdict"]
        item["latest_local_passed"] = bool(latest_sub["local_passed"])
        item["latest_ai_status"] = latest_sub["ai_status"]
        item["latest_submitted_at"] = latest_sub["created_at"]
    else:
        item["latest_verdict"] = None
        item["latest_local_passed"] = None
        item["latest_ai_status"] = None
        item["latest_submitted_at"] = None
    return item


def serialize_coding_full(row: sqlite3.Row, include_hidden: bool = False) -> dict[str, Any]:
    item = serialize_coding_summary(row)
    item.update(
        {
            "description_md": row["description_md"],
            "starter_code": row["starter_code"] or "",
            "hints": _loads(row["hints_json"], []),
            "constraints": _loads(row["constraints_json"], {}),
            "visible_tests": _loads(row["visible_tests_json"], []),
            "hidden_test_count": len(_loads(row["hidden_tests_json"], [])),
            "has_random_tests": bool((row["random_generator_code"] or "").strip()),
            "reference_solution": row["reference_solution"] or "",
        }
    )
    if include_hidden:
        item["hidden_tests"] = _loads(row["hidden_tests_json"], [])
        item["random_generator_code"] = row["random_generator_code"] or ""
    return item


def serialize_submission(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "problem_id": row["problem_id"],
        "submitted_code": row["submitted_code"],
        "local_passed": bool(row["local_passed"]),
        "ast_passed": bool(row["ast_passed"]),
        "visible_summary": _loads(row["visible_summary_json"], {}),
        "hidden_summary": _loads(row["hidden_summary_json"], {}),
        "random_summary": _loads(row["random_summary_json"], {}),
        "ai_status": row["ai_status"],
        "ai_approved": None if row["ai_approved"] is None else bool(row["ai_approved"]),
        "ai_feedback": _loads(row["ai_feedback_json"], {}),
        "final_verdict": row["final_verdict"],
        "created_at": row["created_at"],
    }


def _latest_mcq_attempts(conn: sqlite3.Connection) -> dict[str, sqlite3.Row]:
    rows = conn.execute(
        """SELECT a.* FROM mcq_attempts a
           INNER JOIN (SELECT mcq_id, MAX(id) AS max_id FROM mcq_attempts GROUP BY mcq_id) b
           ON a.id = b.max_id"""
    ).fetchall()
    return {r["mcq_id"]: r for r in rows}


def _latest_coding_submissions(conn: sqlite3.Connection) -> dict[str, sqlite3.Row]:
    rows = conn.execute(
        """SELECT s.* FROM coding_submissions s
           INNER JOIN (SELECT problem_id, MAX(id) AS max_id FROM coding_submissions GROUP BY problem_id) b
           ON s.id = b.max_id"""
    ).fetchall()
    return {r["problem_id"]: r for r in rows}


def list_decks() -> list[dict[str, Any]]:
    with get_conn() as conn:
        decks = conn.execute("SELECT * FROM decks ORDER BY is_seed DESC, created_at ASC").fetchall()
        latest_mcq = _latest_mcq_attempts(conn)
        latest_code = _latest_coding_submissions(conn)
        result = []
        for d in decks:
            chapters = conn.execute("SELECT id FROM chapters WHERE deck_id = ?", (d["id"],)).fetchall()
            ch_ids = [c["id"] for c in chapters]
            mcq_rows = conn.execute(
                f"SELECT id, is_gotcha FROM mcqs WHERE chapter_id IN ({','.join('?'*len(ch_ids))})",
                ch_ids,
            ).fetchall() if ch_ids else []
            code_rows = conn.execute(
                f"SELECT id FROM coding_problems WHERE chapter_id IN ({','.join('?'*len(ch_ids))})",
                ch_ids,
            ).fetchall() if ch_ids else []

            mcq_correct = sum(1 for m in mcq_rows if m["id"] in latest_mcq and latest_mcq[m["id"]]["is_correct"])
            mcq_attempted = sum(1 for m in mcq_rows if m["id"] in latest_mcq)
            gotcha_total = sum(1 for m in mcq_rows if m["is_gotcha"])
            code_true = sum(1 for p in code_rows if p["id"] in latest_code and latest_code[p["id"]]["final_verdict"] == "true")
            mistakes = sum(1 for m in mcq_rows if m["id"] in latest_mcq and not latest_mcq[m["id"]]["is_correct"])
            mistakes += sum(1 for p in code_rows if p["id"] in latest_code and latest_code[p["id"]]["final_verdict"] != "true")

            result.append(
                {
                    "id": d["id"],
                    "title": d["title"],
                    "description": d["description"],
                    "source_pdf": d["source_pdf"],
                    "is_seed": bool(d["is_seed"]),
                    "created_at": d["created_at"],
                    "chapter_count": len(ch_ids),
                    "mcq_total": len(mcq_rows),
                    "mcq_attempted": mcq_attempted,
                    "mcq_correct": mcq_correct,
                    "gotcha_total": gotcha_total,
                    "coding_total": len(code_rows),
                    "coding_passed": code_true,
                    "mistake_count": mistakes,
                }
            )
        return result


def list_chapters(deck_id: str) -> list[dict[str, Any]]:
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM chapters WHERE deck_id = ? ORDER BY order_index ASC, id ASC",
            (deck_id,),
        ).fetchall()
        latest_mcq = _latest_mcq_attempts(conn)
        latest_code = _latest_coding_submissions(conn)
        result = []
        for ch in rows:
            mcqs = conn.execute("SELECT id, is_gotcha FROM mcqs WHERE chapter_id = ?", (ch["id"],)).fetchall()
            codes = conn.execute("SELECT id FROM coding_problems WHERE chapter_id = ?", (ch["id"],)).fetchall()
            mcq_correct = sum(1 for m in mcqs if m["id"] in latest_mcq and latest_mcq[m["id"]]["is_correct"])
            mcq_attempted = sum(1 for m in mcqs if m["id"] in latest_mcq)
            code_true = sum(1 for p in codes if p["id"] in latest_code and latest_code[p["id"]]["final_verdict"] == "true")
            code_pending = sum(1 for p in codes if p["id"] in latest_code and latest_code[p["id"]]["final_verdict"] == "pending_ai")
            mistakes = sum(1 for m in mcqs if m["id"] in latest_mcq and not latest_mcq[m["id"]]["is_correct"])
            mistakes += sum(1 for p in codes if p["id"] in latest_code and latest_code[p["id"]]["final_verdict"] != "true")
            total_items = len(mcqs) + len(codes)
            mastered = mcq_correct + code_true
            result.append(
                {
                    "id": ch["id"],
                    "deck_id": ch["deck_id"],
                    "order_index": ch["order_index"],
                    "title": ch["title"],
                    "subtitle_vi": ch["subtitle_vi"],
                    "page_range": ch["page_range"],
                    "summary_md": ch["summary_md"],
                    "gotchas_md": ch["gotchas_md"],
                    "mcq_total": len(mcqs),
                    "mcq_attempted": mcq_attempted,
                    "mcq_correct": mcq_correct,
                    "gotcha_total": sum(1 for m in mcqs if m["is_gotcha"]),
                    "coding_total": len(codes),
                    "coding_passed": code_true,
                    "coding_pending": code_pending,
                    "mistake_count": mistakes,
                    "mastery_pct": round((mastered / total_items) * 100, 1) if total_items else 0.0,
                }
            )
        return result


def get_chapter_detail(chapter_id: str) -> dict[str, Any] | None:
    with get_conn() as conn:
        ch = conn.execute("SELECT * FROM chapters WHERE id = ?", (chapter_id,)).fetchone()
        if not ch:
            return None
        latest_mcq = _latest_mcq_attempts(conn)
        latest_code = _latest_coding_submissions(conn)
        mcq_rows = conn.execute(
            """SELECT m.*, c.title AS chapter_title, c.deck_id AS deck_id
               FROM mcqs m JOIN chapters c ON c.id = m.chapter_id
               WHERE m.chapter_id = ? ORDER BY m.source DESC, m.created_at ASC, m.id ASC""",
            (chapter_id,),
        ).fetchall()
        code_rows = conn.execute(
            """SELECT p.*, c.title AS chapter_title, c.deck_id AS deck_id
               FROM coding_problems p JOIN chapters c ON c.id = p.chapter_id
               WHERE p.chapter_id = ? ORDER BY p.source DESC, p.created_at ASC, p.id ASC""",
            (chapter_id,),
        ).fetchall()
        mcqs = [serialize_mcq(r, True, latest_mcq.get(r["id"])) for r in mcq_rows]
        codes = [serialize_coding_summary(r, latest_code.get(r["id"])) for r in code_rows]
        mcq_correct = sum(1 for m in mcqs if m["last_attempt"] and m["last_attempt"]["is_correct"])
        code_passed = sum(1 for p in codes if p["latest_verdict"] == "true")
        total = len(mcqs) + len(codes)
        return {
            "id": ch["id"],
            "deck_id": ch["deck_id"],
            "order_index": ch["order_index"],
            "title": ch["title"],
            "subtitle_vi": ch["subtitle_vi"],
            "page_range": ch["page_range"],
            "summary_md": ch["summary_md"],
            "gotchas_md": ch["gotchas_md"],
            "mcqs": mcqs,
            "coding_problems": codes,
            "stats": {
                "mcq_total": len(mcqs),
                "mcq_correct": mcq_correct,
                "coding_total": len(codes),
                "coding_passed": code_passed,
                "mastery_pct": round(((mcq_correct + code_passed) / total) * 100, 1) if total else 0.0,
            },
        }


def query_mcqs(
    deck_id: str | None = None,
    chapter_id: str | None = None,
    question_type: str | None = None,
    is_gotcha: bool | None = None,
    gotcha_tag: str | None = None,
    source: str | None = None,
    difficulty: str | None = None,
) -> dict[str, Any]:
    with get_conn() as conn:
        clauses = []
        params: list[Any] = []
        if deck_id:
            clauses.append("c.deck_id = ?")
            params.append(deck_id)
        if chapter_id:
            clauses.append("m.chapter_id = ?")
            params.append(chapter_id)
        if question_type:
            clauses.append("m.question_type = ?")
            params.append(question_type)
        if is_gotcha is not None:
            clauses.append("m.is_gotcha = ?")
            params.append(1 if is_gotcha else 0)
        if gotcha_tag:
            clauses.append("m.gotcha_tag = ?")
            params.append(gotcha_tag)
        if source:
            clauses.append("m.source = ?")
            params.append(source)
        if difficulty:
            clauses.append("m.difficulty = ?")
            params.append(difficulty)

        where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        rows = conn.execute(
            f"""SELECT m.*, c.title AS chapter_title, c.deck_id AS deck_id
                FROM mcqs m JOIN chapters c ON c.id = m.chapter_id
                {where}
                ORDER BY c.order_index ASC, m.id ASC""",
            params,
        ).fetchall()
        latest = _latest_mcq_attempts(conn)
        tag_rows = conn.execute(
            "SELECT DISTINCT gotcha_tag FROM mcqs WHERE is_gotcha = 1 AND gotcha_tag != '' ORDER BY gotcha_tag ASC"
        ).fetchall()
        return {
            "items": [serialize_mcq(r, True, latest.get(r["id"])) for r in rows],
            "gotcha_tags": [r["gotcha_tag"] for r in tag_rows],
        }


def record_mcq_attempt(mcq_id: str, selected_index: int, mode: str = "practice") -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM mcqs WHERE id = ?", (mcq_id,)).fetchone()
        if not row:
            return None
        is_correct = 1 if int(selected_index) == int(row["correct_index"]) else 0
        now = utc_now_iso()
        conn.execute(
            """INSERT INTO mcq_attempts (mcq_id, selected_index, is_correct, mode, created_at)
               VALUES (?, ?, ?, ?, ?)""",
            (mcq_id, int(selected_index), is_correct, mode, now),
        )
        return {
            "mcq_id": mcq_id,
            "selected_index": int(selected_index),
            "correct_index": int(row["correct_index"]),
            "is_correct": bool(is_correct),
            "explanation": row["explanation"] or "",
            "created_at": now,
        }


def query_coding_problems(
    deck_id: str | None = None,
    chapter_id: str | None = None,
    runner_type: str | None = None,
    source: str | None = None,
) -> list[dict[str, Any]]:
    with get_conn() as conn:
        clauses = []
        params: list[Any] = []
        if deck_id:
            clauses.append("c.deck_id = ?")
            params.append(deck_id)
        if chapter_id:
            clauses.append("p.chapter_id = ?")
            params.append(chapter_id)
        if runner_type:
            clauses.append("p.runner_type = ?")
            params.append(runner_type)
        if source:
            clauses.append("p.source = ?")
            params.append(source)
        where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        rows = conn.execute(
            f"""SELECT p.*, c.title AS chapter_title, c.deck_id AS deck_id
                FROM coding_problems p JOIN chapters c ON c.id = p.chapter_id
                {where}
                ORDER BY c.order_index ASC, p.id ASC""",
            params,
        ).fetchall()
        latest = _latest_coding_submissions(conn)
        return [serialize_coding_summary(r, latest.get(r["id"])) for r in rows]


def get_coding_problem(problem_id: str, include_hidden: bool = False) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute(
            """SELECT p.*, c.title AS chapter_title, c.deck_id AS deck_id
               FROM coding_problems p JOIN chapters c ON c.id = p.chapter_id
               WHERE p.id = ?""",
            (problem_id,),
        ).fetchone()
        if not row:
            return None
        data = serialize_coding_full(row, include_hidden=include_hidden)
        latest = conn.execute(
            "SELECT * FROM coding_submissions WHERE problem_id = ? ORDER BY id DESC LIMIT 1",
            (problem_id,),
        ).fetchone()
        data["latest_submission"] = serialize_submission(latest) if latest else None
        return data


def record_coding_submission(
    problem_id: str,
    submitted_code: str,
    local_passed: bool,
    ast_passed: bool,
    visible_summary: dict[str, Any],
    hidden_summary: dict[str, Any],
    random_summary: dict[str, Any],
    ai_status: str,
    ai_approved: bool | None,
    ai_feedback: dict[str, Any],
    final_verdict: str,
) -> dict[str, Any]:
    now = utc_now_iso()
    with get_conn() as conn:
        cur = conn.execute(
            """INSERT INTO coding_submissions
               (problem_id, submitted_code, local_passed, ast_passed,
                visible_summary_json, hidden_summary_json, random_summary_json,
                ai_status, ai_approved, ai_feedback_json, final_verdict, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                problem_id,
                submitted_code,
                1 if local_passed else 0,
                1 if ast_passed else 0,
                json.dumps(visible_summary, ensure_ascii=False),
                json.dumps(hidden_summary, ensure_ascii=False),
                json.dumps(random_summary, ensure_ascii=False),
                ai_status,
                None if ai_approved is None else (1 if ai_approved else 0),
                json.dumps(ai_feedback, ensure_ascii=False),
                final_verdict,
                now,
            ),
        )
        row = conn.execute("SELECT * FROM coding_submissions WHERE id = ?", (cur.lastrowid,)).fetchone()
        return serialize_submission(row)


def list_coding_submissions(problem_id: str, limit: int = 20) -> list[dict[str, Any]]:
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM coding_submissions WHERE problem_id = ? ORDER BY id DESC LIMIT ?",
            (problem_id, limit),
        ).fetchall()
        return [serialize_submission(r) for r in rows]


def get_mistakes(deck_id: str | None = None) -> dict[str, Any]:
    with get_conn() as conn:
        latest_mcq = _latest_mcq_attempts(conn)
        latest_code = _latest_coding_submissions(conn)
        mcq_params: list[Any] = []
        mcq_where = " WHERE c.deck_id = ?" if deck_id else ""
        if deck_id:
            mcq_params.append(deck_id)
        mcq_rows = conn.execute(
            f"""SELECT m.*, c.title AS chapter_title, c.deck_id AS deck_id
                FROM mcqs m JOIN chapters c ON c.id = m.chapter_id{mcq_where}""",
            mcq_params,
        ).fetchall()
        code_rows = conn.execute(
            f"""SELECT p.*, c.title AS chapter_title, c.deck_id AS deck_id
                FROM coding_problems p JOIN chapters c ON c.id = p.chapter_id{mcq_where}""",
            mcq_params,
        ).fetchall()

        missed_mcqs = [
            serialize_mcq(r, True, latest_mcq[r["id"]])
            for r in mcq_rows
            if r["id"] in latest_mcq and not latest_mcq[r["id"]]["is_correct"]
        ]
        missed_coding = [
            serialize_coding_summary(r, latest_code[r["id"]])
            for r in code_rows
            if r["id"] in latest_code and latest_code[r["id"]]["final_verdict"] != "true"
        ]
        return {"mcqs": missed_mcqs, "coding_problems": missed_coding}


def clear_progress() -> dict[str, int]:
    """Erase all saved learning progress while keeping decks and questions intact.

    Removes every MCQ attempt, coding submission, and mock exam record. Decks,
    chapters, MCQs (including AI-generated ones), coding problems, and settings
    are left untouched.
    """
    with get_conn() as conn:
        mcq_attempts = conn.execute("DELETE FROM mcq_attempts").rowcount
        coding_submissions = conn.execute("DELETE FROM coding_submissions").rowcount
        mock_exams = conn.execute("DELETE FROM mock_exams").rowcount
        has_sequence = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'"
        ).fetchone()
        if has_sequence:
            conn.execute(
                "DELETE FROM sqlite_sequence WHERE name IN ('mcq_attempts', 'coding_submissions')"
            )
    return {
        "mcq_attempts": mcq_attempts,
        "coding_submissions": coding_submissions,
        "mock_exams": mock_exams,
    }


def save_mock_exam(deck_id: str | None, config: dict[str, Any], score_pct: float, details: list[dict[str, Any]]) -> dict[str, Any]:
    exam_id = f"exam_{uuid.uuid4().hex[:10]}"
    now = utc_now_iso()
    with get_conn() as conn:
        conn.execute(
            """INSERT INTO mock_exams (id, deck_id, config_json, score_pct, details_json, created_at)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (
                exam_id,
                deck_id or "",
                json.dumps(config, ensure_ascii=False),
                round(float(score_pct), 1),
                json.dumps(details, ensure_ascii=False),
                now,
            ),
        )
    return {
        "id": exam_id,
        "deck_id": deck_id or "",
        "config": config,
        "score_pct": round(float(score_pct), 1),
        "details": details,
        "created_at": now,
    }


def list_mock_exams(limit: int = 20) -> list[dict[str, Any]]:
    with get_conn() as conn:
        rows = conn.execute("SELECT * FROM mock_exams ORDER BY created_at DESC LIMIT ?", (limit,)).fetchall()
        return [
            {
                "id": r["id"],
                "deck_id": r["deck_id"],
                "config": _loads(r["config_json"], {}),
                "score_pct": r["score_pct"],
                "details": _loads(r["details_json"], []),
                "created_at": r["created_at"],
            }
            for r in rows
        ]


def insert_mcqs(chapter_id: str, items: list[dict[str, Any]], source: str = "ai_generated") -> list[dict[str, Any]]:
    now = utc_now_iso()
    saved = []
    with get_conn() as conn:
        ch = conn.execute("SELECT id, title, deck_id FROM chapters WHERE id = ?", (chapter_id,)).fetchone()
        if not ch:
            raise ValueError(f"Chapter '{chapter_id}' not found")
        for m in items:
            mcq_id = m.get("id") or f"mcq_ai_{uuid.uuid4().hex[:10]}"
            options = m.get("options", [])
            if len(options) != 4:
                continue
            correct_idx = int(m.get("correct_index", 0))
            if not (0 <= correct_idx <= 3):
                correct_idx = 0
            q_type = m.get("question_type", "conceptual")
            if q_type not in ("conceptual", "output_tracing", "bug_spotting", "edge_case_trap"):
                q_type = "conceptual"
            conn.execute(
                """INSERT OR IGNORE INTO mcqs
                   (id, chapter_id, question_type, is_gotcha, gotcha_tag, difficulty, source,
                    prompt, code_snippet, options_json, correct_index, explanation, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    mcq_id,
                    chapter_id,
                    q_type,
                    1 if m.get("is_gotcha") or q_type == "edge_case_trap" else 0,
                    str(m.get("gotcha_tag", "")),
                    str(m.get("difficulty", "medium")),
                    source,
                    str(m["prompt"]),
                    str(m.get("code_snippet", "")),
                    json.dumps(options, ensure_ascii=False),
                    correct_idx,
                    str(m.get("explanation", "")),
                    now,
                ),
            )
            row = conn.execute(
                """SELECT m.*, c.title AS chapter_title, c.deck_id AS deck_id
                   FROM mcqs m JOIN chapters c ON c.id = m.chapter_id WHERE m.id = ?""",
                (mcq_id,),
            ).fetchone()
            if row:
                saved.append(serialize_mcq(row, True, None))
    return saved


def insert_coding_problems(chapter_id: str, items: list[dict[str, Any]], source: str = "ai_generated") -> list[dict[str, Any]]:
    now = utc_now_iso()
    saved = []
    with get_conn() as conn:
        ch = conn.execute("SELECT id FROM chapters WHERE id = ?", (chapter_id,)).fetchone()
        if not ch:
            raise ValueError(f"Chapter '{chapter_id}' not found")
        for p in items:
            prob_id = p.get("id") or f"code_ai_{uuid.uuid4().hex[:10]}"
            rtype = p.get("runner_type", "function")
            if rtype not in ("function", "stdin_stdout", "numpy_function", "file_csv"):
                rtype = "function"
            conn.execute(
                """INSERT OR IGNORE INTO coding_problems
                   (id, chapter_id, title, difficulty, source, runner_type, entry_point,
                    description_md, starter_code, reference_solution, hints_json,
                    constraints_json, visible_tests_json, hidden_tests_json,
                    random_generator_code, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    prob_id,
                    chapter_id,
                    str(p["title"]),
                    str(p.get("difficulty", "medium")),
                    source,
                    rtype,
                    str(p.get("entry_point", "")),
                    str(p["description_md"]),
                    str(p.get("starter_code", "")),
                    str(p.get("reference_solution", "")),
                    json.dumps(p.get("hints", []), ensure_ascii=False),
                    json.dumps(p.get("constraints", {}), ensure_ascii=False),
                    json.dumps(p.get("visible_tests", []), ensure_ascii=False),
                    json.dumps(p.get("hidden_tests", []), ensure_ascii=False),
                    str(p.get("random_generator_code", "")),
                    now,
                ),
            )
            row = conn.execute(
                """SELECT p.*, c.title AS chapter_title, c.deck_id AS deck_id
                   FROM coding_problems p JOIN chapters c ON c.id = p.chapter_id WHERE p.id = ?""",
                (prob_id,),
            ).fetchone()
            if row:
                saved.append(serialize_coding_summary(row, None))
    return saved


def create_custom_deck(
    title: str,
    description: str,
    source_pdf: str,
    chapters_data: list[dict[str, Any]],
) -> dict[str, Any]:
    deck_id = f"deck_{uuid.uuid4().hex[:10]}"
    now = utc_now_iso()
    created_chapters = []
    with get_conn() as conn:
        conn.execute(
            """INSERT INTO decks (id, title, description, source_pdf, is_seed, created_at)
               VALUES (?, ?, ?, ?, 0, ?)""",
            (deck_id, title, description, source_pdf, now),
        )
        for idx, ch in enumerate(chapters_data, start=1):
            ch_id = f"ch_{uuid.uuid4().hex[:10]}"
            conn.execute(
                """INSERT INTO chapters
                   (id, deck_id, order_index, title, subtitle_vi, page_range, summary_md, gotchas_md)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    ch_id,
                    deck_id,
                    idx,
                    ch.get("title", f"Chapter {idx}"),
                    ch.get("subtitle_vi", ""),
                    ch.get("page_range", ""),
                    ch.get("summary_md", ""),
                    ch.get("gotchas_md", ""),
                ),
            )
            created_chapters.append({"id": ch_id, "title": ch.get("title", f"Chapter {idx}"), "raw": ch})
    return {"id": deck_id, "title": title, "chapters": created_chapters}


def delete_deck(deck_id: str) -> bool:
    with get_conn() as conn:
        row = conn.execute("SELECT is_seed FROM decks WHERE id = ?", (deck_id,)).fetchone()
        if not row or row["is_seed"]:
            return False
        conn.execute("DELETE FROM decks WHERE id = ?", (deck_id,))
        return True


def delete_mcq(mcq_id: str) -> bool:
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM mcqs WHERE id = ?", (mcq_id,))
        return cur.rowcount > 0


def delete_coding_problem(problem_id: str) -> bool:
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM coding_problems WHERE id = ?", (problem_id,))
        return cur.rowcount > 0


def export_backup() -> dict[str, Any]:
    with get_conn() as conn:
        custom_decks = [dict(r) for r in conn.execute("SELECT * FROM decks WHERE is_seed = 0").fetchall()]
        custom_deck_ids = {d["id"] for d in custom_decks}
        custom_chapters = [
            dict(r) for r in conn.execute("SELECT * FROM chapters").fetchall() if r["deck_id"] in custom_deck_ids
        ]
        custom_mcqs = [
            dict(r) for r in conn.execute("SELECT * FROM mcqs WHERE source != 'pdf_original'").fetchall()
        ]
        # Include any pdf_original MCQs belonging to custom imported decks
        custom_ch_ids = {c["id"] for c in custom_chapters}
        if custom_ch_ids:
            placeholders = ",".join("?" * len(custom_ch_ids))
            extra_mcqs = [
                dict(r)
                for r in conn.execute(
                    f"SELECT * FROM mcqs WHERE source = 'pdf_original' AND chapter_id IN ({placeholders})",
                    list(custom_ch_ids),
                ).fetchall()
            ]
            existing_ids = {m["id"] for m in custom_mcqs}
            custom_mcqs.extend([m for m in extra_mcqs if m["id"] not in existing_ids])

        custom_coding = [
            dict(r) for r in conn.execute("SELECT * FROM coding_problems WHERE source != 'pdf_original'").fetchall()
        ]
        if custom_ch_ids:
            placeholders = ",".join("?" * len(custom_ch_ids))
            extra_code = [
                dict(r)
                for r in conn.execute(
                    f"SELECT * FROM coding_problems WHERE source = 'pdf_original' AND chapter_id IN ({placeholders})",
                    list(custom_ch_ids),
                ).fetchall()
            ]
            existing_p = {p["id"] for p in custom_coding}
            custom_coding.extend([p for p in extra_code if p["id"] not in existing_p])

        mcq_attempts = [dict(r) for r in conn.execute("SELECT * FROM mcq_attempts ORDER BY id ASC").fetchall()]
        coding_submissions = [
            dict(r) for r in conn.execute("SELECT * FROM coding_submissions ORDER BY id ASC").fetchall()
        ]
        mock_exams = [dict(r) for r in conn.execute("SELECT * FROM mock_exams ORDER BY created_at ASC").fetchall()]
        rpg_row = conn.execute("SELECT * FROM rpg_profile WHERE id = 1").fetchone()
        rpg_profile = dict(rpg_row) if rpg_row else None

    return {
        "schema_version": 1,
        "exported_at": utc_now_iso(),
        "decks": custom_decks,
        "chapters": custom_chapters,
        "mcqs": custom_mcqs,
        "coding_problems": custom_coding,
        "mcq_attempts": mcq_attempts,
        "coding_submissions": coding_submissions,
        "mock_exams": mock_exams,
        "rpg_profile": rpg_profile,
    }


def import_backup(payload: dict[str, Any]) -> dict[str, int]:
    counts = {
        "decks": 0,
        "chapters": 0,
        "mcqs": 0,
        "coding_problems": 0,
        "mcq_attempts": 0,
        "coding_submissions": 0,
        "mock_exams": 0,
    }
    with get_conn() as conn:
        for d in payload.get("decks", []):
            cur = conn.execute(
                """INSERT OR IGNORE INTO decks (id, title, description, source_pdf, is_seed, created_at)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (d["id"], d["title"], d.get("description", ""), d.get("source_pdf", ""), int(d.get("is_seed", 0)), d.get("created_at", utc_now_iso())),
            )
            counts["decks"] += cur.rowcount

        for ch in payload.get("chapters", []):
            cur = conn.execute(
                """INSERT OR IGNORE INTO chapters
                   (id, deck_id, order_index, title, subtitle_vi, page_range, summary_md, gotchas_md)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (ch["id"], ch["deck_id"], ch.get("order_index", 0), ch["title"], ch.get("subtitle_vi", ""), ch.get("page_range", ""), ch.get("summary_md", ""), ch.get("gotchas_md", "")),
            )
            counts["chapters"] += cur.rowcount

        for m in payload.get("mcqs", []):
            cur = conn.execute(
                """INSERT OR IGNORE INTO mcqs
                   (id, chapter_id, question_type, is_gotcha, gotcha_tag, difficulty, source,
                    prompt, code_snippet, options_json, correct_index, explanation, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (m["id"], m["chapter_id"], m.get("question_type", "conceptual"), int(m.get("is_gotcha", 0)), m.get("gotcha_tag", ""), m.get("difficulty", "medium"), m.get("source", "ai_generated"), m["prompt"], m.get("code_snippet", ""), m["options_json"] if isinstance(m.get("options_json"), str) else json.dumps(m.get("options", []), ensure_ascii=False), int(m["correct_index"]), m.get("explanation", ""), m.get("created_at", utc_now_iso())),
            )
            counts["mcqs"] += cur.rowcount

        for p in payload.get("coding_problems", []):
            cur = conn.execute(
                """INSERT OR IGNORE INTO coding_problems
                   (id, chapter_id, title, difficulty, source, runner_type, entry_point,
                    description_md, starter_code, reference_solution, hints_json,
                    constraints_json, visible_tests_json, hidden_tests_json,
                    random_generator_code, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    p["id"], p["chapter_id"], p["title"], p.get("difficulty", "medium"),
                    p.get("source", "ai_generated"), p.get("runner_type", "function"),
                    p.get("entry_point", ""), p["description_md"], p.get("starter_code", ""),
                    p.get("reference_solution", ""),
                    p["hints_json"] if isinstance(p.get("hints_json"), str) else json.dumps(p.get("hints", []), ensure_ascii=False),
                    p["constraints_json"] if isinstance(p.get("constraints_json"), str) else json.dumps(p.get("constraints", {}), ensure_ascii=False),
                    p["visible_tests_json"] if isinstance(p.get("visible_tests_json"), str) else json.dumps(p.get("visible_tests", []), ensure_ascii=False),
                    p["hidden_tests_json"] if isinstance(p.get("hidden_tests_json"), str) else json.dumps(p.get("hidden_tests", []), ensure_ascii=False),
                    p.get("random_generator_code", ""), p.get("created_at", utc_now_iso()),
                ),
            )
            counts["coding_problems"] += cur.rowcount

        existing_attempts = {
            (r["mcq_id"], r["selected_index"], r["created_at"])
            for r in conn.execute("SELECT mcq_id, selected_index, created_at FROM mcq_attempts").fetchall()
        }
        for a in payload.get("mcq_attempts", []):
            key = (a["mcq_id"], int(a["selected_index"]), a["created_at"])
            if key in existing_attempts:
                continue
            exists = conn.execute("SELECT 1 FROM mcqs WHERE id = ?", (a["mcq_id"],)).fetchone()
            if not exists:
                continue
            conn.execute(
                "INSERT INTO mcq_attempts (mcq_id, selected_index, is_correct, mode, created_at) VALUES (?, ?, ?, ?, ?)",
                (a["mcq_id"], int(a["selected_index"]), int(a["is_correct"]), a.get("mode", "practice"), a["created_at"]),
            )
            existing_attempts.add(key)
            counts["mcq_attempts"] += 1

        existing_subs = {
            (r["problem_id"], r["created_at"], r["submitted_code"])
            for r in conn.execute("SELECT problem_id, created_at, submitted_code FROM coding_submissions").fetchall()
        }
        for s in payload.get("coding_submissions", []):
            key = (s["problem_id"], s["created_at"], s["submitted_code"])
            if key in existing_subs:
                continue
            exists = conn.execute("SELECT 1 FROM coding_problems WHERE id = ?", (s["problem_id"],)).fetchone()
            if not exists:
                continue
            conn.execute(
                """INSERT INTO coding_submissions
                   (problem_id, submitted_code, local_passed, ast_passed,
                    visible_summary_json, hidden_summary_json, random_summary_json,
                    ai_status, ai_approved, ai_feedback_json, final_verdict, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    s["problem_id"], s["submitted_code"], int(s["local_passed"]), int(s["ast_passed"]),
                    s.get("visible_summary_json", "{}"), s.get("hidden_summary_json", "{}"),
                    s.get("random_summary_json", "{}"), s.get("ai_status", "unconfigured"),
                    s.get("ai_approved"), s.get("ai_feedback_json", "{}"),
                    s["final_verdict"], s["created_at"],
                ),
            )
            existing_subs.add(key)
            counts["coding_submissions"] += 1

        for e in payload.get("mock_exams", []):
            cur = conn.execute(
                """INSERT OR IGNORE INTO mock_exams (id, deck_id, config_json, score_pct, details_json, created_at)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (e["id"], e.get("deck_id", ""), e["config_json"], float(e["score_pct"]), e["details_json"], e["created_at"]),
            )
            counts["mock_exams"] += cur.rowcount

        rpg = payload.get("rpg_profile")
        if isinstance(rpg, dict):
            def _j(val: Any, fallback: Any) -> str:
                return val if isinstance(val, str) else json.dumps(fallback if val is None else val, ensure_ascii=False)

            conn.execute(
                """INSERT OR REPLACE INTO rpg_profile (
                       id, hero_name, hero_class, level, xp, hp, max_hp, gold, streak, best_streak,
                       equipped_weapon, equipped_armor, equipped_pet, active_title,
                       inventory_json, owned_items_json, unlocked_titles_json, unlocked_badges_json,
                       opened_chests_json, defeated_bosses_json, bestiary_json, stats_json,
                       audio_sfx, audio_bgm, updated_at
                   ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    str(rpg.get("hero_name") or "Apprentice"),
                    str(rpg.get("hero_class") or ""),
                    int(rpg.get("level") or 1),
                    int(rpg.get("xp") or 0),
                    int(rpg.get("hp") or 100),
                    int(rpg.get("max_hp") or 100),
                    int(rpg.get("gold") or 50),
                    int(rpg.get("streak") or 0),
                    int(rpg.get("best_streak") or 0),
                    str(rpg.get("equipped_weapon") or "wpn_wooden_wand"),
                    str(rpg.get("equipped_armor") or "arm_linen_cloak"),
                    str(rpg.get("equipped_pet") or ""),
                    str(rpg.get("active_title") or "Novice Coder"),
                    _j(rpg.get("inventory_json"), {"potion_hp": 2, "hint_scroll": 2}),
                    _j(rpg.get("owned_items_json"), ["wpn_wooden_wand", "arm_linen_cloak"]),
                    _j(rpg.get("unlocked_titles_json"), ["Novice Coder"]),
                    _j(rpg.get("unlocked_badges_json"), []),
                    _j(rpg.get("opened_chests_json"), []),
                    _j(rpg.get("defeated_bosses_json"), []),
                    _j(rpg.get("bestiary_json"), {}),
                    _j(rpg.get("stats_json"), {}),
                    1 if rpg.get("audio_sfx", 1) else 0,
                    1 if rpg.get("audio_bgm", 0) else 0,
                    str(rpg.get("updated_at") or utc_now_iso()),
                ),
            )

    return counts
