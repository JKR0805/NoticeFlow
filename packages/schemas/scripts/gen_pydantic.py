"""Generate Pydantic v2 models from the canonical JSON Schemas.

Run via `pnpm gen` (uses services/ai-service's venv). extraction-result references
notice-record.schema.json; datamodel-code-generator cannot resolve cross-file refs into a single
file, so that schema is bundled (record schema inlined under $defs) into a temp file first.
"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

here = Path(__file__).resolve().parent
schemas = here.parent
out = (schemas.parent.parent / "services" / "ai-service" / "app" / "schemas_generated").resolve()
out.mkdir(parents=True, exist_ok=True)


def bundled_extraction_result() -> dict:
    result = json.loads((schemas / "extraction-result.schema.json").read_text(encoding="utf-8"))
    record = json.loads((schemas / "notice-record.schema.json").read_text(encoding="utf-8"))
    for key in ("$schema", "$id"):
        record.pop(key, None)
    result["$defs"] = {"NoticeRecordDraft": record}
    result["properties"]["records"]["items"] = {"$ref": "#/$defs/NoticeRecordDraft"}
    return result


def generate(input_path: Path, target: Path) -> None:
    subprocess.run(
        [
            sys.executable, "-m", "datamodel_code_generator",
            "--input", str(input_path),
            "--input-file-type", "jsonschema",
            "--output", str(target),
            "--output-model-type", "pydantic_v2.BaseModel",
            "--use-annotated",
            "--disable-timestamp",
            "--target-python-version", "3.12",
        ],
        check=True,
    )
    print(f"generated {target.name}")


for name in ["job", "notice-record"]:
    generate(schemas / f"{name}.schema.json", out / f"{name.replace('-', '_')}.py")

with tempfile.TemporaryDirectory() as tmp:
    bundle = Path(tmp) / "extraction-result.bundled.schema.json"
    bundle.write_text(json.dumps(bundled_extraction_result()), encoding="utf-8")
    generate(bundle, out / "extraction_result.py")

(out / "__init__.py").touch()
