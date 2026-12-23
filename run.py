"""Desktop launcher for PyRevise Studio (PyWebView native window + PyInstaller --exec-worker)."""

from __future__ import annotations

import argparse
import runpy
import socket
import sys
import threading
import time
import webbrowser


def _run_exec_worker() -> None:
    """Execute an isolated test-runner harness script inside the frozen executable."""
    if len(sys.argv) < 4:
        sys.stderr.write("Usage: --exec-worker <harness_script> <job_json>\n")
        sys.exit(2)
    harness_script = sys.argv[2]
    job_json = sys.argv[3]
    # Re-shape argv so the harness script sees sys.argv[1] == job_json
    sys.argv = [harness_script, job_json]
    runpy.run_path(harness_script, run_name="__main__")


def _find_free_port(preferred: int = 0) -> int:
    if preferred > 0:
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                s.bind(("127.0.0.1", preferred))
                return preferred
        except OSError:
            pass
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _wait_for_server(url: str, timeout: float = 15.0) -> bool:
    import urllib.request

    deadline = time.time() + timeout
    health_url = f"{url}/api/health"
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(health_url, timeout=1.5) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            time.sleep(0.15)
    return False


class _DesktopBridge:
    """Small JS API bridge exposing native desktop window controls."""

    def __init__(self) -> None:
        self._window = None
        self._fullscreen = False

    def toggle_fullscreen(self) -> dict[str, object]:
        """Toggle the PyWebView window's native fullscreen state."""
        window = self._window
        if window is None:
            return {"ok": False, "fullscreen": False}
        try:
            window.toggle_fullscreen()
            self._fullscreen = not self._fullscreen
            return {"ok": True, "fullscreen": self._fullscreen}
        except Exception as exc:  # pragma: no cover - platform fallback path
            return {"ok": False, "fullscreen": self._fullscreen, "error": str(exc)}


def main() -> None:
    if len(sys.argv) >= 2 and sys.argv[1] == "--exec-worker":
        _run_exec_worker()
        return

    parser = argparse.ArgumentParser(description="Launch PyRevise Studio desktop app.")
    parser.add_argument("--web", action="store_true", help="Serve over HTTP without opening a PyWebView window.")
    parser.add_argument("--port", type=int, default=0, help="Preferred localhost port.")
    parser.add_argument("--no-browser", action="store_true", help="Do not auto-open browser in fallback/web mode.")
    args = parser.parse_args()

    import uvicorn
    from backend.app import app

    port = _find_free_port(args.port)
    url = f"http://127.0.0.1:{port}"

    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
    server = uvicorn.Server(config)

    server_thread = threading.Thread(target=server.run, daemon=True)
    server_thread.start()

    if not _wait_for_server(url, timeout=20.0):
        sys.stderr.write(f"ERROR: Backend server failed to start at {url}\n")
        sys.exit(1)

    if args.web:
        print(f"PyRevise Studio running at {url}", flush=True)
        if not args.no_browser:
            webbrowser.open(url)
        try:
            while server_thread.is_alive():
                time.sleep(0.5)
        except KeyboardInterrupt:
            server.should_exit = True
        return

    try:
        import webview

        bridge = _DesktopBridge()
        window = webview.create_window(
            "PyRevise Studio",
            url=url,
            width=1380,
            height=880,
            min_size=(1024, 680),
            text_select=True,
            js_api=bridge,
        )
        bridge._window = window
        webview.start()
        server.should_exit = True
    except Exception as exc:
        print(f"PyWebView unavailable ({exc}). Opening in default browser at {url}", flush=True)
        if not args.no_browser:
            webbrowser.open(url)
        try:
            while server_thread.is_alive():
                time.sleep(0.5)
        except KeyboardInterrupt:
            server.should_exit = True


if __name__ == "__main__":
    main()
