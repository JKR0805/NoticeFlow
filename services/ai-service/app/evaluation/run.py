"""Evaluation harness: run the extraction path on the golden fixtures and score it (plan §17).

    uv run --directory services/ai-service python -m app.evaluation.run --pdf-vision always
    uv run --directory services/ai-service python -m app.evaluation.run --text-model @cf/meta/llama-3.3-70b-instruct-fp8-fast

Uses the real provider, so it spends Neurons: it stops when --max-neurons is exceeded. Only SYNTHETIC
fixtures belong in tests/evaluation/golden. Reports go to tests/evaluation/reports/ (git-ignored).
"""
from __future__ import annotations

import argparse
import json
import mimetypes
import sys
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from ..config import get_settings
from ..document import pages_from_file
from ..errors import PermanentFailure, ProviderError
from ..pipeline import INSTRUCTIONS
from ..postprocess import apply_date_resolution
from ..providers.base import QuotaExhausted
from ..providers.cloudflare import CloudflareProvider
from .score import Score, score_records

REPO = Path(__file__).resolve().parents[4]
GOLDEN = REPO / "tests" / "evaluation" / "golden"
REPORTS = REPO / "tests" / "evaluation" / "reports"
ANCHOR = datetime(2026, 11, 20, 18, 4, tzinfo=ZoneInfo("Asia/Kolkata"))  # fixed so runs are comparable


def load_cases(only: str | None) -> list[tuple[Path, dict]]:
    cases = []
    for exp_path in sorted(GOLDEN.glob("*.expected.json")):
        spec = json.loads(exp_path.read_text(encoding="utf-8"))
        for name in spec.get("inputs", []):
            if only and not any(o.strip() and o.strip() in name for o in only.split(",")):
                continue
            cases.append((GOLDEN / name, spec))
    return cases


def run_case(
    provider: CloudflareProvider, path: Path, spec: dict, pdf_vision: str, tz: str, order: str, ocr: bool = True
) -> tuple[Score, dict]:
    mime = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    pages = pages_from_file(path.read_bytes(), mime, None, 10, pdf_vision, ocr)
    result = provider.extract(pages, {}, INSTRUCTIONS)
    records = [apply_date_resolution(r, ANCHOR, "received_at", tz, order) for r in result.records]
    score = score_records(
        spec["records"], records, set(spec.get("forbidden_record_types", [])), set(spec.get("ignore_record_types", []))
    )
    usage = result.usage | {"dropped": [d for p in result.raw_output["pages"] for d in p.get("dropped", [])]}
    # Keep what was produced (synthetic data only) so failures can be diagnosed from the report.
    usage["produced"] = [
        {k: r.get(k) for k in ("record_type", "title", "applies_to", "raw_date_text", "start_at", "start_date", "due_at", "due_date", "is_all_day")}
        | {"warnings": [w.get("code") for w in r.get("warnings", [])]}
        for r in records
    ]
    return score, usage


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--pdf-vision", choices=["auto", "always"], default=None, help="default: PDF_VISION from settings")
    ap.add_argument("--vision-model")
    ap.add_argument("--text-model")
    ap.add_argument("--only", help="substring filter on input file names")
    ap.add_argument("--max-neurons", type=float, default=1500, help="stop after spending this many Neurons")
    ap.add_argument("--label", default="run")
    ap.add_argument("--no-ocr", action="store_true", help="disable local OCR (to measure its effect)")
    ap.add_argument("--repeat", type=int, default=1, help="run each input N times to expose non-determinism")
    args = ap.parse_args()

    st = get_settings()
    args.pdf_vision = args.pdf_vision or st.pdf_vision
    provider = CloudflareProvider(
        st.cloudflare_account_id, st.cloudflare_api_token,
        model=args.vision_model or st.cloudflare_vision_model,
        text_model=args.text_model or st.cloudflare_text_model,
        default_timezone=st.default_timezone,
    )
    print(f"vision={provider.model}  text={provider.text_model}  pdf_vision={args.pdf_vision}  budget={args.max_neurons:.0f} neurons")

    rows: list[dict[str, Any]] = []
    spent, stopped = 0.0, False
    for path, spec in load_cases(args.only):
        for rep in range(1, args.repeat + 1):
            if spent >= args.max_neurons:
                if not stopped:
                    print(f"STOP: spent {spent:.0f} neurons (limit {args.max_neurons:.0f}); skipping the rest")
                stopped = True
                break
            tag = f"{path.name}" + (f" #{rep}" if args.repeat > 1 else "")
            try:
                score, usage = run_case(provider, path, spec, args.pdf_vision, st.default_timezone, st.date_order, not args.no_ocr)
            except (PermanentFailure, ProviderError, QuotaExhausted) as err:
                print(f"{tag:44s} ERROR {type(err).__name__}: {err}")
                rows.append({"input": path.name, "rep": rep, "error": f"{type(err).__name__}: {err}"})
                continue
            spent += usage["neurons"]
            warn = f" warn={score.warnings_ok}/{score.warnings_expected}" if score.warnings_expected else ""
            print(
                f"{tag:44s} exp={score.expected} got={score.got} match={score.matched} "
                f"recall={score.recall:.2f} prec={score.precision:.2f} date={score.date_accuracy:.2f} branch={score.branch_accuracy:.2f}"
                f"{warn} forbidden={score.forbidden} dropped={len(usage['dropped'])} neurons={usage['neurons']:.0f} {usage['latency_ms'] / 1000:.0f}s"
            )
            for p in score.problems[:6]:
                print(f"    - {p}")
            rows.append({"input": path.name, "rep": rep,
                         "score": score.__dict__ | {"recall": score.recall, "precision": score.precision}, "usage": usage})

    REPORTS.mkdir(parents=True, exist_ok=True)
    out = REPORTS / f"{args.label}.json"
    out.write_text(json.dumps({"vision": provider.model, "text": provider.text_model, "pdf_vision": args.pdf_vision,
                               "neurons": spent, "rows": rows}, indent=2, default=str), encoding="utf-8")
    scored = [r for r in rows if "score" in r]
    errors = [r for r in rows if "error" in r]
    if scored:
        n = len(scored)
        print(f"\nMEAN recall={sum(r['score']['recall'] for r in scored) / n:.2f} "
              f"precision={sum(r['score']['precision'] for r in scored) / n:.2f} "
              f"forbidden={sum(r['score']['forbidden'] for r in scored)} errors={len(errors)} neurons={spent:.0f}  -> {out.relative_to(REPO)}")
        if args.repeat > 1:  # consistency: an input is only reliable if EVERY repetition is perfect
            print("\nPER INPUT (min recall / min precision over repetitions):")
            for name in sorted({r["input"] for r in rows}):
                rs = [r for r in scored if r["input"] == name]
                errs = sum(1 for r in errors if r["input"] == name)
                if rs:
                    print(f"  {name:40s} runs={len(rs)} errors={errs} min_recall={min(r['score']['recall'] for r in rs):.2f} "
                          f"min_precision={min(r['score']['precision'] for r in rs):.2f}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
