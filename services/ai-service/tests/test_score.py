from app.evaluation.score import local_date, score_records

EXPECTED = [
    {"title": "Database Management Systems", "applies_to": {"branch": "CSE"}, "start_date_expected": "2026-12-12"},
    {"title": "Digital Electronics", "applies_to": {"branch": "ECE"}, "start_date_expected": "2026-12-14"},
]


def got(title, branch, start_at, rtype="exam"):
    return {"record_type": rtype, "title": title, "applies_to": {"branch": branch}, "start_at": start_at, "timezone": "Asia/Kolkata"}


GOOD = [got("Database Management Systems", "CSE", "2026-12-12T09:30:00+05:30"),
        got("Digital Electronics", "ECE", "2026-12-14T14:00:00+05:30")]


def test_perfect_score():
    s = score_records(EXPECTED, GOOD)
    assert (s.matched, s.date_ok, s.branch_ok, s.extra) == (2, 2, 2, 0)
    assert s.recall == s.precision == s.date_accuracy == s.branch_accuracy == 1.0 and not s.problems


def test_missing_record_lowers_recall():
    s = score_records(EXPECTED, GOOD[:1])
    assert s.recall == 0.5 and s.precision == 1.0 and "missing: Digital Electronics" in s.problems[0]


def test_extra_hallucinated_record_lowers_precision():
    s = score_records(EXPECTED, GOOD + [got("Data Structures", "CSE", "2026-12-18T09:30:00+05:30")])
    assert s.recall == 1.0 and s.precision == 2 / 3 and s.extra == 1


def test_wrong_date_and_wrong_branch_are_reported_separately_from_misses():
    bad = [got("Database Management Systems", "ECE", "2026-12-13T09:30:00+05:30"), GOOD[1]]
    s = score_records(EXPECTED, bad)
    assert s.matched == 2 and s.date_ok == 1 and s.branch_ok == 1
    assert any("wrong date" in p for p in s.problems) and any("wrong branch" in p for p in s.problems)


def test_local_date_uses_the_records_timezone_not_utc():
    # 00:30 IST on the 12th is 19:00 UTC on the 11th: the student's date is the 12th.
    assert local_date({"start_at": "2026-12-11T19:00:00+00:00", "timezone": "Asia/Kolkata"}) == "2026-12-12"
    assert local_date({"due_date": "2026-12-20"}) == "2026-12-20"
    assert local_date({"due_at": "2026-12-20T23:59:00+05:30", "timezone": "Asia/Kolkata"}) == "2026-12-20"
    assert local_date({"title": "x"}) is None


def test_forbidden_types_are_counted():
    s = score_records([], [got("Final exam", None, None, rtype="exam")], {"exam"})
    assert s.forbidden == 1 and s.precision == 0.0


def test_record_type_list_constrains_matching():
    exp = [{"title": "Machine Learning", "record_type": ["exam", "course"], "start_date_expected": "2027-01-24"},
           {"title": "Machine Learning", "record_type": ["deadline"], "due_date_expected": "2026-12-15"}]
    ok = [got("Machine Learning Foundations - exam", None, "2027-01-24T14:00:00+05:30", "exam"),
          {"record_type": "deadline", "title": "Machine Learning registration", "due_date": "2026-12-15", "timezone": "Asia/Kolkata"}]
    s = score_records(exp, ok)
    assert (s.matched, s.date_ok, s.extra) == (2, 2, 0)
    # the same two records in the other order must still pair up by type, not by position
    assert score_records(exp, ok[::-1]).date_ok == 2
    # a deadline-typed record cannot satisfy the exam expectation
    only_deadline = [ok[1]]
    assert score_records(exp, only_deadline).matched == 1


def test_expected_warnings_are_checked():
    exp = [{"title": "Viva", "start_date_expected": "2026-11-21", "warning_codes": ["relative_date_anchor"]}]
    with_w = [{**got("Viva voce", None, "2026-11-21T10:00:00+05:30"), "warnings": [{"code": "relative_date_anchor"}]}]
    assert score_records(exp, with_w).warnings_ok == 1
    s = score_records(exp, [got("Viva voce", None, "2026-11-21T10:00:00+05:30")])
    assert s.warnings_expected == 1 and s.warnings_ok == 0 and any("missing warning" in p for p in s.problems)


def test_ignored_types_are_not_penalised_but_forbidden_ones_are():
    junk = [{"record_type": "announcement", "title": "Happy Diwali"}]
    s = score_records([], junk, forbidden_types={"exam"}, ignore_types={"announcement"})
    assert s.precision == 1.0 and s.forbidden == 0
    s = score_records([], junk + [got("Fake exam", None, None)], forbidden_types={"exam"}, ignore_types={"announcement"})
    assert s.precision == 0.0 and s.forbidden == 1


def test_empty_expected_and_empty_got_is_perfect():
    s = score_records([], [])
    assert s.recall == 1.0 and s.precision == 1.0
