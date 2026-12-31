"""Build the public demo's notices: sample files plus the records the app shows for them.

    uv run --directory services/ai-service python ../api/demo/make_seed.py

The demo never calls an AI provider. ANSWERS below plays the model's part (written by hand for synthetic documents);
everything after the model is the real worker code: text layer or OCR, schema validation, grounding of each quote
against the page, and date resolution with its warnings. `tests/test_demo_seed.py` fails if seed.json is out of date.
"""
from __future__ import annotations

import json
import mimetypes
import shutil
import sys
from datetime import datetime
from pathlib import Path
from typing import Any

import httpx

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
GOLDEN = REPO / "tests" / "evaluation" / "golden"
SAMPLES = HERE / "samples"
SEED = HERE / "seed.json"
# Stands for the attachment id, which only exists once a visitor's workspace is created.
ATTACHMENT = "00000000-0000-4000-8000-000000000000"
TZ = "Asia/Kolkata"


def exam(title: str, branch: str, when: str, row: int, quote: str) -> dict[str, Any]:
    return {
        "record_type": "exam", "title": title, "subject_or_course": title, "applies_to": {"branch": branch, "semester": 5}, "raw_date_text": when,
        "evidence": [{"field_name": "title", "table_row": row, "quoted_text": quote}, {"field_name": "start_at", "table_row": row, "quoted_text": when}],
    }


def merged(title: str, branch: str, date: str, time: str, row: int) -> dict[str, Any]:
    """A row whose date sits in a cell merged over two rows, so date and time are quoted separately."""
    r = exam(title, branch, f"{date} {time}", row, title)
    r["evidence"] = [r["evidence"][0], *({"field_name": "start_at", "table_row": row, "quoted_text": q} for q in (date, time))]
    return r


def record(kind: str, title: str, when: str, quotes: dict[str, str], **fields: Any) -> dict[str, Any]:
    return {"record_type": kind, "title": title, "raw_date_text": when, "evidence": [{"field_name": k, "quoted_text": v} for k, v in quotes.items()], **fields}


MORNING, AFTERNOON = "9:30 AM - 12:30 PM", "2:00 PM - 5:00 PM"
CSE = {"branch": "CSE", "semester": 5}

# key -> (sample file, name shown in the app, received at, one answer per page)
ANSWERS: dict[str, tuple[str, str, str, list[list[dict[str, Any]]]]] = {
    "timetable": ("timetable_multibranch_text.pdf", "End semester timetable.pdf", "2026-11-16T09:10:00+05:30", [[
        exam("Database Management Systems", "CSE", f"12/12/2026 {MORNING}", 1, "Database Management Systems"),
        exam("Operating Systems", "CSE", f"14/12/2026 {MORNING}", 2, "Operating Systems"),
        exam("Digital Electronics", "ECE", f"14/12/2026 {AFTERNOON}", 3, "Digital Electronics"),
        exam("Computer Networks", "CSE", f"16/12/2026 {MORNING}", 4, "Computer Networks"),
    ]]),
    "assignment_image": ("assignment_notice.png", "Assignment 2 notice.png", "2026-11-17T16:40:00+05:30", [[
        record("assignment", "Assignment 2: Subnetting and routing protocols", "20/12/2026 by 11:59 PM",
               {"title": "Assignment 2: Subnetting and routing protocols", "due_at": "Submit on or before 20/12/2026 by 11:59 PM"},
               subject_or_course="Computer Networks", applies_to=CSE,
               instructions=["Submit through the college portal as a single PDF.", "Late submissions will not be accepted."]),
    ]]),
    "internship": ("internship_poster.png", "Summer internship poster.png", "2026-11-18T11:05:00+05:30", [[
        record("deadline", "Apply: Acme Robotics Summer Internship 2027", "10 January 2027",
               {"title": "Acme Robotics - Summer Internship 2027", "due_date": "Apply by 10 January 2027"},
               organizer="Acme Robotics", eligibility="B.Tech 3rd year students (CSE / ECE)",
               description="8 weeks. Stipend: Rs. 20,000 per month."),
    ]]),
    "ambiguous": ("assignment_ambiguous_date.pdf", "OS assignment 3.pdf", "2026-11-18T18:20:00+05:30", [[
        record("assignment", "Assignment 3: Operating Systems", "04/05/2027 by 5:00 PM",
               {"title": "ASSIGNMENT 3 - Operating Systems", "due_at": "Last date of submission: 04/05/2027 by 5:00 PM"},
               subject_or_course="Operating Systems", applies_to=CSE, instructions=["Submit through the college portal."]),
    ]]),
    "course": ("course_exam_email.pdf", "Certification exam email.pdf", "2026-11-19T08:15:00+05:30", [[
        record("exam", "Machine Learning Foundations certification exam", f"24 January 2027, {AFTERNOON}",
               {"title": "The certification exam for Machine Learning Foundations", "start_at": f"24 January 2027, {AFTERNOON}"},
               subject_or_course="Machine Learning Foundations"),
        record("deadline", "Register for the Machine Learning Foundations exam", "15 December 2026",
               {"due_date": "Registration closes on 15 December 2026"}, description="Exam fee: Rs. 1000."),
    ]]),
    "viva": ("viva_relative_date.png", "Lab viva notice.png", "2026-11-20T09:00:00+05:30", [[
        record("exam", "Computer Networks lab viva", "tomorrow at 10:00 AM",
               {"title": "Viva voce examination for the Computer Networks lab", "start_at": "will be held tomorrow at 10:00 AM"},
               subject_or_course="Computer Networks", location="Room 204", instructions=["Bring your lab record."]),
    ]]),
    "failed": ("timetable_merged_cells.png", "Photo of the revised timetable.png", "2026-11-20T10:30:00+05:30", [[
        merged("Database Management Systems", "CSE", "12/12/2026", MORNING, 1),
        merged("Signals and Systems", "ECE", "12/12/2026", AFTERNOON, 2),
        merged("Operating Systems", "CSE", "15/12/2026", MORNING, 3),
        merged("Analog Circuits", "ECE", "15/12/2026", AFTERNOON, 4),
    ]]),
    # Not in the inbox at the start: visitors can send these through the queue themselves.
    "multipage": ("timetable_multipage.pdf", "Two-page timetable.pdf", "2026-11-20T12:00:00+05:30", [
        [exam("Database Management Systems", "CSE", f"12/12/2026 {MORNING}", 1, "Database Management Systems"),
         exam("Signals and Systems", "ECE", f"12/12/2026 {AFTERNOON}", 2, "Signals and Systems"),
         exam("Operating Systems", "CSE", f"14/12/2026 {MORNING}", 3, "Operating Systems")],
        [exam("Analog Circuits", "ECE", f"14/12/2026 {AFTERNOON}", 1, "Analog Circuits"),
         exam("Computer Networks", "CSE", f"16/12/2026 {MORNING}", 2, "Computer Networks"),
         exam("Digital Signal Processing", "ECE", f"16/12/2026 {AFTERNOON}", 3, "Digital Signal Processing")],
    ]),
    "canteen": ("irrelevant_canteen.png", "Canteen menu.png", "2026-11-20T12:05:00+05:30", [[]]),
}


def write_samples() -> None:
    import pymupdf

    SAMPLES.mkdir(exist_ok=True)
    for name, *_ in ANSWERS.values():
        if (GOLDEN / name).exists():
            shutil.copyfile(GOLDEN / name, SAMPLES / name)
    # The assignment is wanted as a picture: draw page 1 of the golden PDF (the one with a prompt injection in it).
    with pymupdf.open(GOLDEN / "assignment_injection.pdf") as doc:
        doc[0].get_pixmap(dpi=130, clip=pymupdf.Rect(20, 40, 575, 275)).save(SAMPLES / "assignment_notice.png")


def read_notice(name: str, received_at: str, answers: list[list[dict[str, Any]]]) -> list[dict[str, Any]]:
    """The worker's own path for one file, with `answers` in place of the model's replies."""
    from app.document import pages_from_file
    from app.postprocess import apply_date_resolution
    from app.providers.cloudflare import CloudflareProvider
    from app.schemas_generated.extraction_result import NoticeRecordDraft

    replies = iter(answers)

    def reply(_: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"success": True, "result": {"response": json.dumps({"records": next(replies)})}})

    provider = CloudflareProvider("demo", "demo", client=httpx.Client(transport=httpx.MockTransport(reply)))
    mime = mimetypes.guess_type(name)[0] or "application/octet-stream"
    pages = pages_from_file((SAMPLES / name).read_bytes(), mime, ATTACHMENT, 10, "always", True)
    found = provider.extract(pages, {}, "").records
    wanted = sum(map(len, answers))
    if len(found) != wanted:
        raise SystemExit(f"{name}: grounding kept {len(found)} of {wanted} records; fix the answer so it matches the document")
    out = [apply_date_resolution(r, datetime.fromisoformat(received_at), "received_at", TZ, "DMY") for r in found]
    return [NoticeRecordDraft.model_validate(r).model_dump(mode="json", exclude_none=True) for r in out]


def build() -> str:
    seed = {
        key: {"file": name, "title": title, "mime": mimetypes.guess_type(name)[0], "received_at": received, "pages": len(answers),
              "records": read_notice(name, received, answers)}
        for key, (name, title, received, answers) in ANSWERS.items()
    }
    return json.dumps(seed, indent=1, ensure_ascii=False) + "\n"


if __name__ == "__main__":
    sys.path.insert(0, str(REPO / "services" / "ai-service"))
    write_samples()
    SEED.write_text(build(), encoding="utf-8", newline="\n")
    print(f"wrote {SEED.relative_to(REPO)} and {len(ANSWERS)} samples")
