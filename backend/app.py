"""FastAPI application exposing PyRevise Studio REST API and static offline frontend."""

from __future__ import annotations

import json
import random
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import ai_service, database as db, opencode_client, pdf_importer, rpg
from .config import FRONTEND_DIR, get_public_settings, load_config, save_config
from .test_runner import run_full_evaluation, run_sample_tests


@asynccontextmanager
async def lifespan(app: FastAPI):
    db.init_db()
    yield


app = FastAPI(title="PyRevise Studio API", version="1.0.0", lifespan=lifespan)


# --- Request models ---
class McqAnswerReq(BaseModel):
    selected_index: int = Field(..., ge=0, le=3)
    mode: str = "practice"


class CodeRunReq(BaseModel):
    code: str
    custom_input: str | None = None


class CodeSubmitReq(BaseModel):
    code: str


class MockExamStartReq(BaseModel):
    deck_id: str | None = None
    chapter_ids: list[str] = Field(default_factory=list)
    count: int = Field(default=10, ge=1, le=60)
    include_gotchas: bool = True
    gotchas_only: bool = False
    timed_minutes: int = Field(default=0, ge=0, le=180)


class MockExamAnswer(BaseModel):
    mcq_id: str
    selected_index: int = Field(..., ge=-1, le=3)


class MockExamFinishReq(BaseModel):
    deck_id: str | None = None
    config: dict[str, Any] = Field(default_factory=dict)
    answers: list[MockExamAnswer]


class AiGenerateReq(BaseModel):
    chapter_id: str
    question_kind: str = Field(..., pattern="^(mcq|coding)$")
    count: int = Field(default=3, ge=1, le=8)
    difficulty: str = Field(default="medium", pattern="^(easy|medium|hard)$")
    focus_gotchas: bool = True
    language: str | None = None


class SettingsUpdateReq(BaseModel):
    opencode_api_key: str | None = None
    clear_api_key: bool = False
    default_model: str | None = None
    analysis_model: str | None = None
    generation_model: str | None = None
    custom_model_id: str | None = None
    ai_language: str | None = None
    theme: str | None = None
    python_executable: str | None = None


class TestConnectionReq(BaseModel):
    api_key: str | None = None
    model_id: str | None = None


class RpgHeroReq(BaseModel):
    hero_name: str = Field(default="Apprentice", max_length=32)
    hero_class: str = Field(..., pattern="^(mage|knight|ranger)$")


class RpgAudioReq(BaseModel):
    audio_sfx: bool | None = None
    audio_bgm: bool | None = None


class RpgResetReq(BaseModel):
    keep_class: bool = False


class RpgMcqEventReq(BaseModel):
    mcq_id: str
    is_correct: bool
    is_gotcha: bool = False
    difficulty: str = "medium"
    mode: str = "practice"
    monster_id: str = "mon_slime"
    defeated_monster: bool = True


class RpgCodingEventReq(BaseModel):
    problem_id: str
    chapter_id: str = ""
    local_passed: bool = False
    final_verdict: str = "false"
    ai_status: str = "unconfigured"
    boss_id: str = "boss_serpent"
    in_boss_battle: bool = False


class RpgExamEventReq(BaseModel):
    score_pct: float = 0.0
    correct_count: int = 0
    total: int = 0


class RpgChestReq(BaseModel):
    chest_id: str
    chapter_id: str = ""


class RpgItemReq(BaseModel):
    item_id: str


class RpgTitleReq(BaseModel):
    title: str


# --- Health ---
@app.get("/api/health")
def health():
    return {"ok": True, "service": "pyrevise-studio"}


# --- Decks & Chapters ---
@app.get("/api/decks")
def get_decks():
    return {"decks": db.list_decks()}


@app.get("/api/decks/{deck_id}/chapters")
def get_deck_chapters(deck_id: str):
    chapters = db.list_chapters(deck_id)
    return {"deck_id": deck_id, "chapters": chapters}


@app.delete("/api/decks/{deck_id}")
def delete_deck(deck_id: str):
    ok = db.delete_deck(deck_id)
    if not ok:
        raise HTTPException(status_code=400, detail="Deck not found or cannot delete built-in seed deck.")
    return {"ok": True, "deleted": deck_id}


@app.get("/api/chapters/{chapter_id}")
def get_chapter(chapter_id: str):
    detail = db.get_chapter_detail(chapter_id)
    if not detail:
        raise HTTPException(status_code=404, detail="Chapter not found")
    return detail


# --- MCQs ---
@app.get("/api/mcqs")
def list_mcqs(
    deck_id: str | None = Query(None),
    chapter_id: str | None = Query(None),
    question_type: str | None = Query(None),
    is_gotcha: bool | None = Query(None),
    gotcha_tag: str | None = Query(None),
    source: str | None = Query(None),
    difficulty: str | None = Query(None),
):
    return db.query_mcqs(
        deck_id=deck_id,
        chapter_id=chapter_id,
        question_type=question_type,
        is_gotcha=is_gotcha,
        gotcha_tag=gotcha_tag,
        source=source,
        difficulty=difficulty,
    )


@app.post("/api/mcqs/{mcq_id}/answer")
def answer_mcq(mcq_id: str, req: McqAnswerReq):
    res = db.record_mcq_attempt(mcq_id, req.selected_index, mode=req.mode)
    if not res:
        raise HTTPException(status_code=404, detail="MCQ not found")
    return res


@app.delete("/api/mcqs/{mcq_id}")
def delete_mcq(mcq_id: str):
    if not db.delete_mcq(mcq_id):
        raise HTTPException(status_code=404, detail="MCQ not found")
    return {"ok": True, "deleted": mcq_id}


# --- Coding Lab ---
@app.get("/api/coding")
def list_coding(
    deck_id: str | None = Query(None),
    chapter_id: str | None = Query(None),
    runner_type: str | None = Query(None),
    source: str | None = Query(None),
):
    return {"items": db.query_coding_problems(deck_id, chapter_id, runner_type, source)}


@app.get("/api/coding/{problem_id}")
def get_coding(problem_id: str):
    prob = db.get_coding_problem(problem_id, include_hidden=False)
    if not prob:
        raise HTTPException(status_code=404, detail="Coding problem not found")
    return prob


@app.post("/api/coding/{problem_id}/run")
def run_coding(problem_id: str, req: CodeRunReq):
    prob = db.get_coding_problem(problem_id, include_hidden=False)
    if not prob:
        raise HTTPException(status_code=404, detail="Coding problem not found")
    return run_sample_tests(prob, req.code, custom_input=req.custom_input)


@app.post("/api/coding/{problem_id}/submit")
def submit_coding(problem_id: str, req: CodeSubmitReq):
    prob = db.get_coding_problem(problem_id, include_hidden=True)
    if not prob:
        raise HTTPException(status_code=404, detail="Coding problem not found")

    eval_res = run_full_evaluation(prob, req.code, random_count=6)
    ai_res = ai_service.analyze_coding_submission(prob, req.code, eval_res)

    submission = db.record_coding_submission(
        problem_id=problem_id,
        submitted_code=req.code,
        local_passed=eval_res["local_passed"],
        ast_passed=eval_res["ast_passed"],
        visible_summary=eval_res["visible"],
        hidden_summary=eval_res["hidden"],
        random_summary=eval_res["random"],
        ai_status=ai_res["ai_status"],
        ai_approved=ai_res["ai_approved"],
        ai_feedback=ai_res["ai_feedback"],
        final_verdict=ai_res["final_verdict"],
    )
    return {
        "submission": submission,
        "ast": eval_res["ast"],
        "visible": eval_res["visible"],
        "hidden": eval_res["hidden"],
        "random": eval_res["random"],
        "local_passed": eval_res["local_passed"],
        "ast_passed": eval_res["ast_passed"],
        "ai_status": ai_res["ai_status"],
        "ai_approved": ai_res["ai_approved"],
        "ai_feedback": ai_res["ai_feedback"],
        "final_verdict": ai_res["final_verdict"],
    }


@app.get("/api/coding/{problem_id}/submissions")
def get_coding_submissions(problem_id: str):
    return {"submissions": db.list_coding_submissions(problem_id)}


@app.delete("/api/coding/{problem_id}")
def delete_coding(problem_id: str):
    if not db.delete_coding_problem(problem_id):
        raise HTTPException(status_code=404, detail="Coding problem not found")
    return {"ok": True, "deleted": problem_id}


# --- Mistake Review ---
@app.get("/api/mistakes")
def get_mistakes(deck_id: str | None = Query(None)):
    return db.get_mistakes(deck_id=deck_id)


# --- Learning Progress ---
@app.delete("/api/progress")
def clear_progress():
    """Clear all recorded learning progress without deleting decks or questions."""
    cleared = db.clear_progress()
    return {"ok": True, "cleared": cleared, "total_cleared": sum(cleared.values())}


# --- Mock Exam ---
@app.post("/api/mock-exam/start")
def start_mock_exam(req: MockExamStartReq):
    pool = db.query_mcqs(deck_id=req.deck_id)["items"]
    if req.chapter_ids:
        allowed = set(req.chapter_ids)
        pool = [m for m in pool if m["chapter_id"] in allowed]
    if req.gotchas_only:
        pool = [m for m in pool if m["is_gotcha"]]
    elif not req.include_gotchas:
        pool = [m for m in pool if not m["is_gotcha"]]

    if not pool:
        raise HTTPException(status_code=400, detail="No questions match the selected exam filters.")

    rng = random.Random()
    rng.shuffle(pool)
    selected = pool[: req.count]
    # Strip answers during active exam
    questions = [
        {
            "id": m["id"],
            "chapter_id": m["chapter_id"],
            "chapter_title": m.get("chapter_title", ""),
            "question_type": m["question_type"],
            "is_gotcha": m["is_gotcha"],
            "gotcha_tag": m["gotcha_tag"],
            "difficulty": m["difficulty"],
            "source": m["source"],
            "prompt": m["prompt"],
            "code_snippet": m["code_snippet"],
            "options": m["options"],
        }
        for m in selected
    ]
    return {
        "questions": questions,
        "count": len(questions),
        "timed_minutes": req.timed_minutes,
    }


@app.post("/api/mock-exam/finish")
def finish_mock_exam(req: MockExamFinishReq):
    details = []
    correct_count = 0
    for ans in req.answers:
        with db.get_conn() as conn:
            meta_row = conn.execute(
                "SELECT prompt, options_json, correct_index, explanation FROM mcqs WHERE id = ?",
                (ans.mcq_id,),
            ).fetchone()
        if not meta_row:
            continue
        options = json.loads(meta_row["options_json"]) if meta_row["options_json"] else []
        if ans.selected_index >= 0:
            res = db.record_mcq_attempt(ans.mcq_id, ans.selected_index, mode="mock_exam")
            if not res:
                continue
            is_ok = res["is_correct"]
            if is_ok:
                correct_count += 1
            details.append(
                {
                    "mcq_id": ans.mcq_id,
                    "prompt": meta_row["prompt"] or "",
                    "options": options,
                    "selected_index": ans.selected_index,
                    "correct_index": res["correct_index"],
                    "is_correct": is_ok,
                    "explanation": res["explanation"],
                }
            )
        else:
            details.append(
                {
                    "mcq_id": ans.mcq_id,
                    "prompt": meta_row["prompt"] or "",
                    "options": options,
                    "selected_index": -1,
                    "correct_index": int(meta_row["correct_index"]),
                    "is_correct": False,
                    "explanation": meta_row["explanation"] or "",
                }
            )
    total = len(details)
    score_pct = (correct_count / total * 100.0) if total else 0.0
    record = db.save_mock_exam(req.deck_id, req.config, score_pct, details)
    record["correct_count"] = correct_count
    record["total"] = total
    return record


@app.get("/api/mock-exam/history")
def get_mock_exam_history():
    return {"exams": db.list_mock_exams()}


# --- AI Question Generator ---
@app.post("/api/ai/generate")
def ai_generate(req: AiGenerateReq):
    cfg = load_config()
    if not (cfg.get("opencode_api_key") or "").strip():
        raise HTTPException(status_code=400, detail="Please add your OpenCode Go API key in Settings first.")
    chapter = db.get_chapter_detail(req.chapter_id)
    if not chapter:
        raise HTTPException(status_code=404, detail="Chapter not found")

    try:
        if req.question_kind == "mcq":
            items = ai_service.generate_mcqs(
                chapter,
                count=req.count,
                difficulty=req.difficulty,
                focus_gotchas=req.focus_gotchas,
                language=req.language,
            )
            saved = db.insert_mcqs(req.chapter_id, items, source="ai_generated")
            return {"kind": "mcq", "created_count": len(saved), "items": saved}

        created = []
        warnings = []
        n_code = min(req.count, 3)
        for idx in range(n_code):
            try:
                prob = ai_service.generate_coding_problem(
                    chapter,
                    difficulty=req.difficulty,
                    focus_gotchas=req.focus_gotchas,
                    language=req.language,
                )
                saved = db.insert_coding_problems(req.chapter_id, [prob], source="ai_generated")
                created.extend(saved)
            except Exception as exc:
                warnings.append(f"Problem {idx + 1}: {exc}")
        if not created:
            raise HTTPException(status_code=502, detail="; ".join(warnings) or "Could not generate valid coding problem.")
        return {"kind": "coding", "created_count": len(created), "items": created, "warnings": warnings}
    except HTTPException:
        raise
    except opencode_client.OpenCodeError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


# --- PDF Analyzer & Importer ---
@app.post("/api/pdf/analyze")
async def pdf_analyze(file: UploadFile = File(...)):
    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Please upload a valid .pdf file.")
    data = await file.read()
    if len(data) > 40 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="PDF exceeds 40 MB limit.")
    try:
        return pdf_importer.analyze_pdf(data, filename=file.filename)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Failed to read PDF: {exc}") from exc


@app.post("/api/pdf/import")
async def pdf_import(
    title: str = Form(...),
    reviewed_text: str = Form(...),
    source_pdf: str = Form("uploaded.pdf"),
    use_vision: bool = Form(False),
    flagged_pages_json: str = Form("[]"),
    num_mcqs_per_ch: int = Form(4),
    num_coding_per_ch: int = Form(1),
    language: str = Form(""),
    file: UploadFile | None = File(None),
):
    cfg = load_config()
    if not (cfg.get("opencode_api_key") or "").strip():
        raise HTTPException(status_code=400, detail="Please add your OpenCode Go API key in Settings before importing a PDF deck.")
    pdf_bytes = await file.read() if file is not None else None
    try:
        flagged = json.loads(flagged_pages_json) if flagged_pages_json else []
    except json.JSONDecodeError:
        flagged = []
    try:
        result = pdf_importer.import_pdf_to_deck(
            title=title,
            reviewed_text=reviewed_text,
            source_pdf=source_pdf,
            pdf_bytes=pdf_bytes,
            flagged_page_numbers=[int(x) for x in flagged if str(x).isdigit()],
            use_vision=use_vision,
            num_mcqs_per_ch=max(1, min(num_mcqs_per_ch, 10)),
            num_coding_per_ch=max(0, min(num_coding_per_ch, 2)),
            language=language or None,
        )
        return result
    except opencode_client.OpenCodeError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


# --- Settings & OpenCode Go ---
@app.get("/api/settings")
def get_settings():
    return get_public_settings()


@app.put("/api/settings")
def update_settings(req: SettingsUpdateReq):
    updates: dict[str, Any] = {}
    if req.clear_api_key:
        updates["opencode_api_key"] = ""
    elif req.opencode_api_key is not None and req.opencode_api_key.strip():
        updates["opencode_api_key"] = req.opencode_api_key.strip()
    for field in ("default_model", "analysis_model", "generation_model", "custom_model_id", "ai_language", "theme", "python_executable"):
        val = getattr(req, field)
        if val is not None:
            updates[field] = val
    save_config(updates)
    return get_public_settings()


@app.get("/api/opencode/models")
def get_opencode_models(refresh: bool = Query(False)):
    try:
        return opencode_client.fetch_models(force_refresh=refresh)
    except opencode_client.OpenCodeError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.get("/api/opencode/usage")
def get_opencode_usage():
    return opencode_client.fetch_usage()


@app.post("/api/opencode/test-connection")
def post_test_connection(req: TestConnectionReq):
    return opencode_client.test_connection(
        api_key=req.api_key.strip() if req.api_key and req.api_key.strip() else None,
        model_id=req.model_id.strip() if req.model_id and req.model_id.strip() else None,
    )


# --- JSON Backup ---
@app.get("/api/backup/export")
def backup_export():
    payload = db.export_backup()
    return JSONResponse(
        content=payload,
        headers={"Content-Disposition": 'attachment; filename="pyrevise-backup.json"'},
    )


@app.post("/api/backup/import")
async def backup_import(file: UploadFile = File(...)):
    raw = await file.read()
    try:
        payload = json.loads(raw.decode("utf-8"))
        if not isinstance(payload, dict):
            raise ValueError("Backup JSON must be an object.")
        counts = db.import_backup(payload)
        return {"ok": True, "imported": counts}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid backup file: {exc}") from exc


# --- Pixel RPG Gamification ---
@app.get("/api/rpg/state")
def get_rpg_state():
    return rpg.get_rpg_state()


@app.post("/api/rpg/hero")
def post_rpg_hero(req: RpgHeroReq):
    try:
        return rpg.create_hero(req.hero_name, req.hero_class)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.put("/api/rpg/audio")
def put_rpg_audio(req: RpgAudioReq):
    return rpg.set_audio_prefs(audio_sfx=req.audio_sfx, audio_bgm=req.audio_bgm)


@app.post("/api/rpg/reset")
def post_rpg_reset(req: RpgResetReq):
    return rpg.reset_rpg_profile(keep_class=req.keep_class)


@app.post("/api/rpg/event/mcq")
def post_rpg_mcq_event(req: RpgMcqEventReq):
    return rpg.handle_mcq_event(
        mcq_id=req.mcq_id,
        is_correct=req.is_correct,
        is_gotcha=req.is_gotcha,
        difficulty=req.difficulty,
        mode=req.mode,
        monster_id=req.monster_id,
        defeated_monster=req.defeated_monster,
    )


@app.post("/api/rpg/event/coding")
def post_rpg_coding_event(req: RpgCodingEventReq):
    return rpg.handle_coding_event(
        problem_id=req.problem_id,
        chapter_id=req.chapter_id,
        local_passed=req.local_passed,
        final_verdict=req.final_verdict,
        ai_status=req.ai_status,
        boss_id=req.boss_id,
        in_boss_battle=req.in_boss_battle,
    )


@app.post("/api/rpg/event/exam")
def post_rpg_exam_event(req: RpgExamEventReq):
    return rpg.handle_exam_event(
        score_pct=req.score_pct,
        correct_count=req.correct_count,
        total=req.total,
    )


@app.post("/api/rpg/chest")
def post_rpg_chest(req: RpgChestReq):
    try:
        return rpg.claim_chest(req.chest_id, req.chapter_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/rpg/shop/buy")
def post_rpg_buy(req: RpgItemReq):
    try:
        return rpg.buy_item(req.item_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/rpg/equip")
def post_rpg_equip(req: RpgItemReq):
    try:
        return rpg.equip_item(req.item_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/rpg/title")
def post_rpg_title(req: RpgTitleReq):
    try:
        return rpg.set_title(req.title)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/rpg/item/use")
def post_rpg_use_item(req: RpgItemReq):
    try:
        return rpg.use_item(req.item_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


# --- Static Frontend ---
if FRONTEND_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR)), name="static")


@app.get("/")
def serve_index():
    index_path = FRONTEND_DIR / "index.html"
    if not index_path.exists():
        return JSONResponse({"ok": True, "message": "Frontend not built yet."})
    return FileResponse(str(index_path))
