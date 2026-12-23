"""Playwright visual & functional verification script for PyRevise Studio."""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
SHOT_DIR = Path("/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/32144919-062d-4c3c-a626-3a10d6316a64/scratch/ui_shots")
SHOT_DIR.mkdir(parents=True, exist_ok=True)


def wait_ready(url: str, timeout: float = 20.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{url}/api/health", timeout=1.0) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.2)
    raise RuntimeError("Server did not become ready in time")


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="pyrev_ui_") as tmp_data:
        env = os.environ.copy()
        env["PYREVISE_DATA_DIR"] = tmp_data
        port = 8765
        url = f"http://127.0.0.1:{port}"
        proc = subprocess.Popen(
            [sys.executable, "run.py", "--web", "--no-browser", "--port", str(port)],
            cwd=str(ROOT),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        console_errors: list[str] = []
        page_errors: list[str] = []
        try:
            wait_ready(url)
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                page = browser.new_page(viewport={"width": 1400, "height": 900})
                page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
                page.on("pageerror", lambda err: page_errors.append(str(err)))

                # 1. Chapters view (Dark mode)
                page.goto(url, wait_until="networkidle")
                page.wait_for_selector(".chapter-card")
                ch_count = page.locator(".chapter-card").count()
                assert ch_count == 8, f"Expected 8 chapters, got {ch_count}"
                page.screenshot(path=str(SHOT_DIR / "01_chapters_dark.png"))

                # Open Cheat-Sheet drawer dialog
                page.locator(".chapter-card").first.get_by_role("button", name="Notes & Gotchas").click()
                page.wait_for_selector("#dlg-notes[open]")
                page.screenshot(path=str(SHOT_DIR / "02_notes_drawer.png"))
                page.keyboard.press("Escape")
                page.wait_for_timeout(200)

                # Answer an MCQ in Chapter 2
                page.locator(".chapter-card").nth(1).get_by_role("button", name="Practice Chapter").click()
                page.wait_for_selector(".mcq-card")
                page.locator(".mcq-card").first.locator(".option-btn").nth(1).click()
                page.wait_for_selector(".mcq-feedback:not(.hidden)")
                page.get_by_role("button", name="← All Chapters").click()
                page.wait_for_selector(".chapter-card")

                # 2. Edge Cases & Gotchas filter view
                page.locator('.nav-item[data-view="gotchas"]').click()
                page.wait_for_selector("#gotchas-list .mcq-card")
                page.get_by_role("button", name="Slicing & Indexing").click()
                page.wait_for_timeout(250)
                assert page.locator("#gotchas-list .mcq-card").count() >= 3

                # 3. Coding Lab split-pane IDE + CodeMirror 6 + Run Sample + Submit (pending_ai)
                page.locator('.nav-item[data-view="coding"]').click()
                page.wait_for_selector(".cm-editor .cm-content")
                # Replace editor content with working ball_motion solution
                editor_content = page.locator(".cm-editor .cm-content")
                editor_content.click()
                page.keyboard.press("Control+A")
                page.keyboard.press("Backspace")
                code_lines = [
                    "def ball_motion(h0, v0, t):",
                    "    g = 9.8",
                    "    return (h0 + v0 * t - 0.5 * g * t ** 2, v0 - g * t)",
                ]
                for idx, ln in enumerate(code_lines):
                    page.keyboard.insert_text(ln)
                    if idx < len(code_lines) - 1:
                        page.keyboard.press("Enter")
                page.get_by_role("button", name="Run Sample").click()
                page.wait_for_selector(".verdict-banner.true", timeout=10000)

                page.get_by_role("button", name="Submit & Analyze").click()
                page.wait_for_selector(".verdict-banner.pending_ai", timeout=15000)
                page.wait_for_function(
                    "() => document.getElementById('verdict-banner').innerText.includes('Add OpenCode Go API key')",
                    timeout=15000,
                )
                page.evaluate("() => { const sc = document.querySelector('.cm-scroller'); if (sc) sc.scrollLeft = 0; }")
                banner_text = page.locator("#verdict-banner").inner_text()
                assert "Add OpenCode Go API key" in banner_text, f"Unexpected banner: {banner_text}"
                page.screenshot(path=str(SHOT_DIR / "03_coding_ide_dark.png"))

                # 4. Mistake Review & Mock Exam
                page.locator('.nav-item[data-view="mistakes"]').click()
                page.wait_for_selector("#mistakes-summary .stat-tile")
                page.locator('.nav-item[data-view="exam"]').click()
                page.wait_for_selector("#btn-start-exam")

                # 5. Settings modal + live OpenCode Go models + Light theme toggle
                page.get_by_role("button", name="Open Settings").click()
                page.wait_for_selector("#dlg-settings[open]")
                page.wait_for_timeout(1800)  # allow live model fetch
                model_opts = page.locator("#set-default-model option").count()
                assert model_opts >= 5, f"Expected live models in dropdown, got {model_opts}"
                assert page.locator("#set-api-key").get_attribute("type") == "password"
                page.screenshot(path=str(SHOT_DIR / "04_settings_modal.png"))
                page.keyboard.press("Escape")
                page.wait_for_timeout(200)

                # Toggle Light theme & capture Chapters + Coding Lab
                page.locator("#btn-theme-toggle").click()
                page.wait_for_timeout(250)
                assert page.evaluate("document.documentElement.dataset.theme") == "light"
                page.locator('.nav-item[data-view="chapters"]').click()
                page.wait_for_selector(".chapter-card")
                page.screenshot(path=str(SHOT_DIR / "05_chapters_light.png"))

                browser.close()

            assert not console_errors, f"Console errors found: {console_errors}"
            assert not page_errors, f"Page errors found: {page_errors}"
            print(f"UI VERIFICATION PASSED! Screenshots saved to {SHOT_DIR}")
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()


if __name__ == "__main__":
    main()
