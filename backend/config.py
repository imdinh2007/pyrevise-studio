"""Configuration, path resolution, and local settings storage for PyRevise Studio."""

from __future__ import annotations

import json
import os
import sys
import uuid
from pathlib import Path
from typing import Any

if getattr(sys, "frozen", False):
    BUNDLE_DIR = Path(getattr(sys, "_MEIPASS", Path(sys.executable).resolve().parent))
else:
    BUNDLE_DIR = Path(__file__).resolve().parent.parent


def get_data_dir() -> Path:
    """Resolve the writable directory for SQLite DB, config.json, and caches."""
    env_dir = os.environ.get("PYREVISE_DATA_DIR", "").strip()
    if env_dir:
        path = Path(env_dir).expanduser().resolve()
    elif getattr(sys, "frozen", False) and os.name == "nt":
        appdata = os.environ.get("APPDATA") or str(Path.home())
        path = Path(appdata) / "PyReviseStudio"
    else:
        path = BUNDLE_DIR / "user_data"
    path.mkdir(parents=True, exist_ok=True)
    return path


DATA_DIR = get_data_dir()
DB_PATH = DATA_DIR / "pyrevise.db"
CONFIG_PATH = DATA_DIR / "config.json"
MODELS_CACHE_PATH = DATA_DIR / "models_cache.json"
SEED_PATH = BUNDLE_DIR / "backend" / "data" / "ueh_seed.json"
FRONTEND_DIR = BUNDLE_DIR / "frontend"

DEFAULT_MODEL = "deepseek-v4.1-flash"

DEFAULT_CONFIG: dict[str, Any] = {
    "opencode_api_key": "",
    "session_id": "",
    "default_model": DEFAULT_MODEL,
    "analysis_model": "",
    "generation_model": "",
    "custom_model_id": "",
    "ai_language": "en",
    "theme": "rpg",
    "rpg_default_applied": False,
    "python_executable": "",
}


def mask_api_key(key: str) -> str:
    """Return a masked preview of an API key without exposing secrets."""
    key = (key or "").strip()
    if not key:
        return ""
    if len(key) <= 8:
        return "*" * len(key)
    prefix = key[:6] if key.startswith("oc_") else key[:3]
    return f"{prefix}...{key[-4:]}"


def _atomic_write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix(path.suffix + ".tmp")
    tmp_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    tmp_path.replace(path)


def load_config() -> dict[str, Any]:
    """Load config.json, creating defaults (and a stable session UUID) if needed."""
    data_dir = get_data_dir()
    cfg_path = data_dir / "config.json"
    cfg = dict(DEFAULT_CONFIG)
    dirty = False

    if cfg_path.exists():
        try:
            loaded = json.loads(cfg_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                for key in DEFAULT_CONFIG:
                    if key in loaded and loaded[key] is not None:
                        cfg[key] = loaded[key]
        except (OSError, json.JSONDecodeError):
            dirty = True
    else:
        dirty = True

    if not cfg.get("session_id"):
        cfg["session_id"] = str(uuid.uuid4())
        dirty = True

    if cfg.get("ai_language") not in ("en", "vi"):
        cfg["ai_language"] = "en"
        dirty = True

    if cfg.get("theme") not in ("rpg", "dark", "light"):
        cfg["theme"] = "rpg"
        dirty = True

    if not cfg.get("rpg_default_applied"):
        cfg["theme"] = "rpg"
        cfg["rpg_default_applied"] = True
        dirty = True

    if dirty:
        _atomic_write_json(cfg_path, cfg)

    return cfg


def save_config(updates: dict[str, Any]) -> dict[str, Any]:
    """Apply validated updates to config.json and return the updated config."""
    data_dir = get_data_dir()
    cfg_path = data_dir / "config.json"
    cfg = load_config()

    allowed = {
        "opencode_api_key",
        "default_model",
        "analysis_model",
        "generation_model",
        "custom_model_id",
        "ai_language",
        "theme",
        "python_executable",
    }
    for key, value in updates.items():
        if key not in allowed:
            continue
        if key == "ai_language":
            cfg[key] = "vi" if value == "vi" else "en"
        elif key == "theme":
            cfg[key] = value if value in ("rpg", "dark", "light") else "rpg"
            cfg["rpg_default_applied"] = True
        elif value is None:
            continue
        else:
            cfg[key] = str(value).strip()

    if not cfg.get("default_model") and not cfg.get("custom_model_id"):
        cfg["default_model"] = DEFAULT_MODEL

    _atomic_write_json(cfg_path, cfg)
    return cfg


def get_public_settings() -> dict[str, Any]:
    """Return settings safe for sending to the frontend (API key masked)."""
    cfg = load_config()
    key = cfg.get("opencode_api_key", "")
    return {
        "has_api_key": bool(key),
        "api_key_masked": mask_api_key(key),
        "session_id": cfg["session_id"],
        "default_model": cfg["default_model"],
        "analysis_model": cfg["analysis_model"],
        "generation_model": cfg["generation_model"],
        "custom_model_id": cfg["custom_model_id"],
        "ai_language": cfg["ai_language"],
        "theme": cfg["theme"],
        "python_executable": cfg["python_executable"],
        "effective_analysis_model": get_effective_model("analysis", cfg),
        "effective_generation_model": get_effective_model("generation", cfg),
    }


def get_effective_model(purpose: str = "default", cfg: dict[str, Any] | None = None) -> str:
    """Resolve the active model ID for 'analysis', 'generation', or 'default'."""
    cfg = cfg or load_config()
    if purpose == "analysis" and cfg.get("analysis_model"):
        return str(cfg["analysis_model"]).strip()
    if purpose == "generation" and cfg.get("generation_model"):
        return str(cfg["generation_model"]).strip()
    if cfg.get("custom_model_id"):
        return str(cfg["custom_model_id"]).strip()
    return str(cfg.get("default_model") or DEFAULT_MODEL).strip()


def load_models_cache() -> dict[str, Any] | None:
    """Load cached OpenCode Go model catalog if present."""
    cache_path = get_data_dir() / "models_cache.json"
    if not cache_path.exists():
        return None
    try:
        data = json.loads(cache_path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("models"), list):
            return data
    except (OSError, json.JSONDecodeError):
        return None
    return None


def save_models_cache(models: list[dict[str, Any]], fetched_at: str) -> None:
    """Persist fetched OpenCode Go model catalog locally."""
    cache_path = get_data_dir() / "models_cache.json"
    _atomic_write_json(cache_path, {"fetched_at": fetched_at, "models": models})


def get_db_path() -> Path:
    """Return the active SQLite DB path (dynamic for PYREVISE_DATA_DIR)."""
    return get_data_dir() / "pyrevise.db"
