"""The public demo shows seed.json as real extraction output, so it must stay what the current code produces."""
import importlib.util
import json
from pathlib import Path

DEMO = Path(__file__).resolve().parents[2] / "api" / "demo"


def _maker():
    spec = importlib.util.spec_from_file_location("make_seed", DEMO / "make_seed.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_seed_matches_the_current_pipeline():
    assert json.loads(_maker().build()) == json.loads((DEMO / "seed.json").read_text(encoding="utf-8")), (
        "seed.json is out of date: run  uv run --directory services/ai-service python ../api/demo/make_seed.py"
    )


def test_seed_shows_what_the_demo_promises():
    seed = json.loads((DEMO / "seed.json").read_text(encoding="utf-8"))
    codes = {w["code"] for n in seed.values() for r in n["records"] for w in r["warnings"]}
    assert {"ambiguous_day_month", "relative_date_anchor"} <= codes
    assert "cancelled" not in json.dumps(seed["assignment_image"])  # the injected line had no effect
    for notice in seed.values():
        assert (DEMO / "samples" / notice["file"]).is_file()
        for r in notice["records"]:
            assert any(e.get("quoted_text") for e in r["evidence"]), r["title"]
