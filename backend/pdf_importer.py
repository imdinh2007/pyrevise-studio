"""PyMuPDF extraction, garbled/image page detection, vision rendering, and PDF-to-Deck importer."""

from __future__ import annotations

import base64
import json
from typing import Any

import pymupdf

from .ai_service import _lang_instruction, generate_coding_problem
from .config import get_effective_model, load_config
from .database import create_custom_deck, insert_coding_problems, insert_mcqs
from .opencode_client import chat_complete, extract_json_object, get_model_meta

# Allowed Unicode ranges: basic ASCII, Latin-1/Latin Extended (covers Vietnamese!), common punctuation/math/arrows
def _is_suspicious_char(ch: str) -> bool:
    cp = ord(ch)
    if cp in (9, 10, 13):
        return False
    if 0x20 <= cp <= 0x24F:  # ASCII + Latin-1 + Latin Extended A/B
        return False
    if 0x1EA0 <= cp <= 0x1EFF:  # Vietnamese extended diacritics
        return False
    if 0x2000 <= cp <= 0x23FF:  # General punctuation, arrows, math, symbols
        return False
    if ch in ("•", "●", "▪", "→", "≥", "≤", "≠", "×", "÷", "√", "∞", "²", "³", "₀", "₁", "₂", "₃"):
        return False
    # Greek/corrupted font remapping or private-use area
    return True


def analyze_pdf(pdf_bytes: bytes, filename: str = "uploaded.pdf") -> dict[str, Any]:
    """Extract text per page and flag image-heavy/scanned or corrupted-font pages."""
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    pages = []
    flagged_pages = []
    combined_parts = []

    try:
        for idx, page in enumerate(doc, start=1):
            text = (page.get_text("text") or "").strip()
            char_count = len(text)
            non_ws = [c for c in text if not c.isspace()]
            weird_count = sum(1 for c in non_ws if _is_suspicious_char(c))
            weird_ratio = (weird_count / len(non_ws)) if non_ws else 0.0
            images = len(page.get_images())

            reason = None
            if char_count < 40:
                reason = "sparse_or_scanned" if images > 0 else "very_short_text"
            elif weird_ratio > 0.08:
                reason = "garbled_font_encoding"

            if reason:
                flagged_pages.append({"page": idx, "reason": reason, "char_count": char_count, "weird_ratio": round(weird_ratio, 3), "images": images})

            pages.append(
                {
                    "page": idx,
                    "char_count": char_count,
                    "images": images,
                    "weird_ratio": round(weird_ratio, 3),
                    "flagged_reason": reason,
                    "preview": text[:240],
                    "text": text,
                }
            )
            combined_parts.append(f"--- PAGE {idx} ---\n{text}")
    finally:
        doc.close()

    return {
        "filename": filename,
        "page_count": len(pages),
        "flagged_count": len(flagged_pages),
        "flagged_pages": flagged_pages,
        "pages": pages,
        "extracted_text": "\n\n".join(combined_parts),
    }


def render_pages_base64(pdf_bytes: bytes, page_numbers: list[int], max_pages: int = 6) -> list[str]:
    """Render selected 1-indexed PDF pages to PNG base64 strings for vision-capable models."""
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    encoded: list[str] = []
    try:
        for pno in page_numbers[:max_pages]:
            if 1 <= pno <= len(doc):
                pix = doc[pno - 1].get_pixmap(dpi=130)
                png_bytes = pix.tobytes("png")
                encoded.append(base64.b64encode(png_bytes).decode("ascii"))
    finally:
        doc.close()
    return encoded


def import_pdf_to_deck(
    title: str,
    reviewed_text: str,
    source_pdf: str,
    pdf_bytes: bytes | None = None,
    flagged_page_numbers: list[int] | None = None,
    use_vision: bool = False,
    num_mcqs_per_ch: int = 4,
    num_coding_per_ch: int = 1,
    language: str | None = None,
) -> dict[str, Any]:
    """Convert reviewed PDF text (plus optional vision page images) into a persisted study deck."""
    cfg = load_config()
    lang = language or cfg.get("ai_language", "en")
    model_id = get_effective_model("generation", cfg)
    model_meta = get_model_meta(model_id)

    images_b64: list[str] = []
    if use_vision and pdf_bytes and flagged_page_numbers and model_meta.get("supports_vision"):
        images_b64 = render_pages_base64(pdf_bytes, flagged_page_numbers, max_pages=6)

    # Cap text to keep prompt concise & reliable across model limits
    trimmed_text = reviewed_text[:48000]

    system_prompt = (
        "You are a computer science curriculum designer converting lecture notes into a structured revision deck.\n"
        f"{_lang_instruction(lang)}\n"
        f"Segment the material into 1 to 6 cohesive chapters. For each chapter, write concise markdown study notes "
        f"(`summary_md`), edge-case warnings (`gotchas_md`), and exactly {num_mcqs_per_ch} high-quality MCQs "
        "(including edge_case_trap gotchas where relevant).\n"
        "Respond ONLY with a valid JSON object:\n"
        "{\n"
        '  "description": string,\n'
        '  "chapters": [\n'
        "    {\n"
        '      "title": string,\n'
        '      "subtitle_vi": string,\n'
        '      "page_range": string,\n'
        '      "summary_md": string,\n'
        '      "gotchas_md": string,\n'
        '      "mcqs": [\n'
        "        {\n"
        '          "question_type": "conceptual"|"output_tracing"|"bug_spotting"|"edge_case_trap",\n'
        '          "is_gotcha": boolean,\n'
        '          "gotcha_tag": string,\n'
        '          "difficulty": "easy"|"medium"|"hard",\n'
        '          "prompt": string,\n'
        '          "code_snippet": string,\n'
        '          "options": [str, str, str, str],\n'
        '          "correct_index": 0|1|2|3,\n'
        '          "explanation": string\n'
        "        }\n"
        "      ]\n"
        "    }\n"
        "  ]\n"
        "}"
    )

    user_content = f"Deck Title: {title}\n\nReviewed Lecture Text:\n{trimmed_text}"
    if images_b64:
        user_content += f"\n\n({len(images_b64)} flagged/image PDF pages attached as PNGs — incorporate their formulas and text!)"

    raw = chat_complete(
        model_id=model_id,
        system_prompt=system_prompt,
        user_content=user_content,
        images_b64=images_b64 or None,
        # Leave room for reasoning models' hidden reasoning tokens before JSON.
        max_tokens=16000,
        temperature=0.3,
        timeout=120.0,
    )
    parsed = extract_json_object(raw)
    if not isinstance(parsed, dict) or not parsed.get("chapters"):
        raise ValueError("Model returned no chapters for this PDF.")

    deck_info = create_custom_deck(
        title=title.strip() or source_pdf,
        description=str(parsed.get("description") or f"Imported from {source_pdf}"),
        source_pdf=source_pdf,
        chapters_data=parsed["chapters"],
    )

    total_mcqs = 0
    total_coding = 0
    coding_warnings: list[str] = []

    for ch_entry in deck_info["chapters"]:
        ch_id = ch_entry["id"]
        ch_raw = ch_entry["raw"]
        mcqs = ch_raw.get("mcqs") or []
        saved_mcqs = insert_mcqs(ch_id, mcqs, source="ai_generated")
        total_mcqs += len(saved_mcqs)

        for _ in range(max(0, min(num_coding_per_ch, 2))):
            try:
                prob = generate_coding_problem(
                    chapter={
                        "title": ch_entry["title"],
                        "summary_md": ch_raw.get("summary_md", ""),
                        "gotchas_md": ch_raw.get("gotchas_md", ""),
                    },
                    difficulty="medium",
                    focus_gotchas=True,
                    language=lang,
                )
                insert_coding_problems(ch_id, [prob], source="ai_generated")
                total_coding += 1
            except Exception as exc:
                coding_warnings.append(f"{ch_entry['title']}: {exc}")

    return {
        "deck_id": deck_info["id"],
        "title": deck_info["title"],
        "chapter_count": len(deck_info["chapters"]),
        "mcq_count": total_mcqs,
        "coding_count": total_coding,
        "vision_pages_used": len(images_b64),
        "warnings": coding_warnings,
    }
