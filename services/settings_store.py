import json
import os
from threading import Lock

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
SETTINGS_FILE = os.path.join(BASE_DIR, "settings.json")

_lock = Lock()
_cache = None


def _default_settings() -> dict:
    env_val = os.getenv("TELEGRAM_ENABLED", "false").strip().lower() == "true"
    return {
        "telegram_enabled": env_val,
    }


def _load_settings_unlocked() -> dict:
    global _cache
    defaults = _default_settings()
    if os.path.exists(SETTINGS_FILE):
        try:
            with open(SETTINGS_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                merged = {**defaults, **data}
                merged["telegram_enabled"] = bool(merged.get("telegram_enabled", False))
                _cache = merged
                return dict(_cache)
        except Exception:
            pass
    _cache = defaults
    return dict(_cache)


def get_settings() -> dict:
    with _lock:
        if _cache is None:
            return _load_settings_unlocked()
        return dict(_cache)


def update_settings(updates: dict) -> dict:
    global _cache
    with _lock:
        current = _load_settings_unlocked() if _cache is None else dict(_cache)
        if "telegram_enabled" in updates:
            current["telegram_enabled"] = bool(updates["telegram_enabled"])
        _cache = current
        try:
            with open(SETTINGS_FILE, "w", encoding="utf-8") as f:
                json.dump(current, f, indent=2)
        except Exception as e:
            print(f"[Settings Warning] Could not persist settings.json: {e}")
        return dict(_cache)


def is_telegram_enabled() -> bool:
    return bool(get_settings().get("telegram_enabled", False))
