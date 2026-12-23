# PyRevise Studio

A portable **Windows 10/11 desktop GUI** for revising Computer Science and Python lessons — pre-loaded with 8 chapters from the 157-page **UEH University (TS. Đặng Trí Dũng)** course deck (79 MCQs with 41 Python Edge-Case Gotchas, and 25 runnable coding exercises including NumPy and stdin/stdout).

## Quick Start on Windows 10/11

1. Make sure **Python 3.10+** is installed (check **"Add Python to PATH"** during setup).
2. Double-click **`start.bat`**.
   - On the first launch it creates `.venv`, installs dependencies from `requirements.txt`, and opens the native desktop window (`PyWebView` / Edge WebView2).
   - If WebView2 is unavailable, it automatically falls back to your default browser.
3. Optional standalone `.exe`: Run **`build_exe.bat`** after running `start.bat` once. It packages `dist\PyReviseStudio\PyReviseStudio.exe` using PyInstaller (`--onedir`), including an embedded `--exec-worker` mode so local Python & NumPy tests run even without system Python.

## OpenCode Go API Key Setup

All MCQs, Edge-Case Gotchas, Cheat-Sheet Notes, and local coding tests run **100% offline** out of the box.

To unlock **AI Strict Gate verification**, **on-demand question generation**, and **PDF-to-Deck importing**:
1. Open **Settings** (top bar gear icon).
2. Paste your **OpenCode Go API key** into the masked placeholder field and click **Save Settings**.
3. Click **Fetch Live Models** to load the live OpenCode Go model catalog from `https://opencode.ai/inference/go/v1/models` (or enter a custom model ID manually).
4. Optionally choose separate models for **Code Analysis** vs **Question Generation**.
5. Click **Test Connection** to verify key validity, latency, and view your live **5-hour / weekly / monthly quota meter**.
6. Switch **AI Output Language** between **English** and **Vietnamese** anytime.

Your API key is stored locally in `user_data/config.json` (or `%APPDATA%\PyReviseStudio\config.json` in frozen `.exe` builds) and is never sent back to the frontend in plaintext.

## Anti-Hardcoding Strict AI Gate

Every coding **Submit** executes 4 verification layers locally in isolated subprocesses:
1. **AST Static Check** (syntax, forbidden calls like `max()`/`sorted()` on `my_max`, required `try`/`for`/`while`, hardcoding signals)
2. **Visible Sample Tests**
3. **Hidden Edge-Case Tests** (empty, zero, negative, boundary, duplicates, floats)
4. **Freshly Randomized Tests** (generated anew on every submission and checked against a hidden reference solution)

A coding exercise is marked **True** only when **all local tests pass AND the OpenCode Go model confirms no hardcoding or constraint violations**. Without an API key, passing all local tests shows **"Tests Passed — Add OpenCode Go API key for AI verification"** (`pending_ai`).

## Keyboard Shortcuts (Coding Lab)
- `Ctrl + Enter` — Run Sample Tests
- `Ctrl + Shift + Enter` — Submit & Analyze
- `Tab` / `Shift + Tab` — Indent / Outdent (4 spaces)

## Fullscreen & Battle Dialogs
- Press `F11` or click the fullscreen button in the top bar / RPG World toolbar to toggle native fullscreen.
- Every RPG dialog has its own **Fullscreen** button. Press `Esc` once to leave dialog fullscreen and again to close it.
- Battle dialogs keep **Potion**, **Hint**, and **Next** pinned to the bottom while the question, options, and explanation scroll above them.
