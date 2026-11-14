import io
from pathlib import Path

from PIL import Image

from app.image.deskew import estimate_skew
from app.image.preprocess import prepare_image

GOLDEN = Path(__file__).resolve().parents[3] / "tests" / "evaluation" / "golden"


def clean():
    return Image.open(GOLDEN / "timetable_multibranch.png").convert("RGB")


def test_straight_page_is_left_alone():
    assert estimate_skew(clean()) == 0.0


def test_blank_page_is_left_alone():
    assert estimate_skew(Image.new("RGB", (800, 600), "white")) == 0.0


def test_rotated_page_skew_is_detected_and_corrected():
    for tilt in (4.0, -3.0, 6.5):
        tilted = clean().rotate(tilt, expand=True, fillcolor=(255, 255, 255), resample=Image.Resampling.BICUBIC)
        angle = estimate_skew(tilted)
        # Rotating by +tilt tilted the page; the correction is the opposite rotation, within the 0.5 degree step.
        assert abs(angle + tilt) <= 1.0, (tilt, angle)


def test_prepare_image_straightens_the_noisy_photo_fixture():
    # The "phone photo" fixture (4 degree skew + blur + noise) must come out near-level.
    out = Image.open(io.BytesIO(prepare_image((GOLDEN / "timetable_multibranch_noisy.jpg").read_bytes())))
    assert abs(estimate_skew(out)) <= 1.0


def test_prepare_image_does_not_rotate_a_straight_page():
    src = clean()
    buf = io.BytesIO()
    src.save(buf, format="PNG")
    out = Image.open(io.BytesIO(prepare_image(buf.getvalue())))
    assert out.size == src.size  # no expand => no rotation was applied
