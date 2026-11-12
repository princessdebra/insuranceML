"""
Loads the real FastAPI app inside a test, against a throwaway database.

The local dev venv doesn't have the heavy runtime deps (openai, ultralytics, faster_whisper,
fitz, pybullet) -- they exist on the server. Those are stubbed here ONLY when truly missing,
so the same tests also run unchanged where the real packages are installed.
"""
import importlib
import importlib.util
import os
import sys
from types import ModuleType
from unittest.mock import MagicMock

_HEAVY = ["openai", "ultralytics", "faster_whisper", "fitz", "pybullet"]

_APP_MODULES = [
    "main", "routes", "service", "database", "agents", "ai_rol", "business_rules", "email_service",
    "reconstruction_routes", "repair_shop_hub", "repair_shop_seed", "reserving_routes", "reserving_db",
    "http_hardening", "upload_security", "terrain_service", "devserver_watchdog", "registry_adapter",
    "ollama_client", "xeai_gateway_client", "document_ocr", "damage_detector", "part_identifier",
    "parts_segmenter", "vehicle_detector", "pipeline_bridge", "physics_engine",
]


def _stub_missing():
    for name in _HEAVY:
        if name in sys.modules:
            continue
        if importlib.util.find_spec(name) is None:
            m = MagicMock(name=name)
            m.__spec__ = importlib.util.spec_from_loader(name, loader=None)
            m.__path__ = []
            sys.modules[name] = m


def load_app(tmp_path, monkeypatch, **env):
    """Fresh import of `main` with cwd = tmp_path (so claims_database.db is a throwaway file)."""
    _stub_missing()
    monkeypatch.chdir(tmp_path)
    base = {
        "ALLOWED_HOSTS": "testserver,motorinsurance.xeai.uk,localhost",
        "RATE_LIMIT_ENABLED": "false",
        "XEAI_GATEWAY_API_KEY": "test-not-real",
    }
    base.update({k: str(v) for k, v in env.items()})
    for k, v in base.items():
        monkeypatch.setenv(k, v)
    for k in ("CORS_ALLOW_ORIGINS", "ENABLE_API_DOCS"):
        if k not in base:
            monkeypatch.delenv(k, raising=False)
    for m in _APP_MODULES:
        sys.modules.pop(m, None)
    return importlib.import_module("main")
