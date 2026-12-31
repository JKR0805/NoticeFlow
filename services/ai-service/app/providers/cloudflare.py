"""Cloudflare Workers AI vision adapter (plan §11).

Uses ONLY the Workers AI REST endpoint: no AI Gateway (its logging/caching would undermine the
zero-retention posture) and no stateful features. The token is sent only to api.cloudflare.com and
is never logged.
"""
from __future__ import annotations

import base64
import json
import logging
import time
from typing import Any

import httpx

from ..errors import ModelOutputError, PermanentFailure, ProviderError
from ..extraction.backfill import add_date_evidence, backfill_dates, verify_evidence
from ..extraction.ground import ground_records
from ..extraction.parse import parse_model_output, validate_records
from ..extraction.prompt import build_prompt, build_repair_prompt
from ..logs import stage
from ..shutdown import ShutdownRequested
from .base import PageInput, ProviderResult, QuotaExhausted, seconds_to_utc_midnight

log = logging.getLogger("noticeflow.pipeline")
API_BASE = "https://api.cloudflare.com/client/v4"
QUOTA_ERROR_CODE = 4006  # "you have used up your daily free allocation of ... neurons"

INCOMPLETE = (
    "The AI model returned only part of this notice, so nothing was saved. Try a clearer or closer photo, "
    "or upload the PDF."
)
UNREADABLE = "The AI model's answer for this notice could not be read, so nothing was saved. Try again or upload the PDF."


def looks_elided(text: str) -> bool:
    """The model skipped rows ("...", "etc.", "this is just an example") instead of listing them all."""
    import re

    t = text.lower()
    if "just an example" in t or "for example purposes" in t:
        return True
    # a bare ellipsis where a JSON item should be: `},\n ...\n ]` or `[ ... ]`
    return re.search(r"[\[,{]\s*(\.\.\.|\u2026)\s*[\]},\n]", text) is not None


# shortcut: a timed-out call returns no usage, but Cloudflare usually finishes (and bills) it anyway. Count a flat
# estimate so the daily budget guard sees it; replace with the real figure if Cloudflare ever reports it on timeout.
TIMEOUT_NEURONS = 300


def new_usage() -> dict[str, Any]:
    return {"requests": 0, "neurons": 0.0, "prompt_tokens": 0, "completion_tokens": 0, "pages": 0, "repairs": 0, "latency_ms": 0}


class CloudflareProvider:
    name = "cloudflare"

    def __init__(
        self,
        account_id: str,
        api_token: str,
        model: str = "@cf/meta/llama-3.2-11b-vision-instruct",
        default_timezone: str = "Asia/Kolkata",
        daily_neuron_budget: int = 8000,
        client: httpx.Client | None = None,
        max_tokens: int = 12000,
        text_model: str = "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        text_max_tokens: int = 8000,
        speech_model: str = "@cf/openai/whisper-large-v3-turbo",
    ):
        if not account_id or not api_token:
            raise ValueError("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required")
        self.model = model  # vision model (recorded as the run's model)
        self.text_model = text_model  # used for pages with a text layer and for repair retries
        self.speech_model = speech_model  # voice notes
        self.daily_neuron_budget = daily_neuron_budget
        self._account_id = account_id
        self._token = api_token
        self._tz = default_timezone
        self._max_tokens = max_tokens  # a dense timetable needs ~7000 output tokens; 2048 cut it off
        self._text_max_tokens = text_max_tokens  # the 70B text model has a smaller context window
        # A dense page on the 24B vision model takes ~160 s (it timed out at 120 s in live use). Keep this under the
        # queue visibility timeout (config.visibility_seconds) or a slow job would be handed to a second worker.
        self._http = client or httpx.Client(timeout=httpx.Timeout(280.0, connect=10.0))
        self.usage = new_usage()  # what the current job has spent so far, INCLUDING calls that failed

    def begin_job(self) -> None:
        self.usage = new_usage()

    # ------------------------------------------------------------------ HTTP

    def _post(self, model: str, body: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
        """One Workers AI call. Returns (result, usage); quota and API errors become exceptions with no URL or token in them."""
        url = f"{API_BASE}/accounts/{self._account_id}/ai/run/{model}"
        try:
            resp = self._http.post(url, headers={"Authorization": f"Bearer {self._token}"}, json=body)
        except httpx.HTTPError as err:
            if isinstance(err, httpx.TimeoutException):
                self.usage["requests"] += 1
                self.usage["neurons"] += TIMEOUT_NEURONS
            raise ProviderError(f"Cloudflare request failed: {type(err).__name__}") from None  # no URL/headers in the message
        except ShutdownRequested:
            self.usage["requests"] += 1  # interrupted by a deploy: Cloudflare most likely still finishes and bills it
            self.usage["neurons"] += TIMEOUT_NEURONS
            raise

        if resp.status_code == 429:
            raise QuotaExhausted(_retry_after(resp))
        try:
            payload = resp.json()
        except ValueError:
            raise ProviderError(f"Cloudflare returned non-JSON (HTTP {resp.status_code})") from None
        errors = payload.get("errors") or []
        if any(e.get("code") == QUOTA_ERROR_CODE for e in errors):
            raise QuotaExhausted(seconds_to_utc_midnight())
        if resp.status_code >= 400 or not payload.get("success"):
            msgs = "; ".join(str(e.get("message", ""))[:200] for e in errors) or f"HTTP {resp.status_code}"
            raise ProviderError(f"Cloudflare error: {msgs}")
        return payload.get("result") or {}, payload.get("usage") or {}

    def _body(self, prompt: str, image_bytes: bytes | None) -> dict[str, Any]:
        if image_bytes is None:
            return {"prompt": prompt, "max_tokens": self._text_max_tokens, "temperature": 0}
        b64 = base64.b64encode(image_bytes).decode("ascii")
        if "llama-3.2" in self.model:  # the older Workers AI vision schema: prompt + raw image
            return {"prompt": prompt, "image": b64, "max_tokens": self._max_tokens, "temperature": 0}
        mime = "image/png" if image_bytes[:4] == b"\x89PNG" else "image/jpeg"
        content = [{"type": "text", "text": prompt}, {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}}]
        return {"messages": [{"role": "user", "content": content}], "max_tokens": self._max_tokens, "temperature": 0}

    def _run(self, prompt: str, image_bytes: bytes | None) -> str:
        """Pages with an image go to the vision model; text-only requests go to the text model.
        (A vision model given no image degenerated and hallucinated extra pages in live testing.)
        The call's cost is added to self.usage BEFORE any check below can reject the answer."""
        body = self._body(prompt, image_bytes)
        result, _ = self._post(self.model if image_bytes is not None else self.text_model, body)
        usage = result.get("usage") or {}
        self._add_usage(self.usage, usage)
        text = result.get("response")
        if isinstance(text, (dict, list)):
            text = json.dumps(text)  # some models return already-parsed JSON instead of a string
        if not isinstance(text, str):
            # OpenAI-compatible shape used by some newer models: choices[0].message.content
            try:
                text = result["choices"][0]["message"]["content"]
            except (KeyError, IndexError, TypeError):
                text = None
        if not isinstance(text, str):
            raise ModelOutputError(f"Cloudflare result has no text response (keys: {sorted(result)[:6]})")
        # Output cut off at the token limit: the record list is incomplete, and a partial timetable must never look complete.
        if int(usage.get("completion_tokens") or 0) >= body["max_tokens"]:
            raise PermanentFailure(INCOMPLETE)
        return text

    # ----------------------------------------------------------- transcription

    def transcribe(self, audio: bytes) -> tuple[str, dict[str, Any]]:
        """Speech to text for a voice note. shortcut: Cloudflare does not report Neurons for Whisper here, so the
        daily budget guard undercounts voice use; add an estimate per audio minute if voice volume grows."""
        result, usage = self._post(self.speech_model, {"audio": base64.b64encode(audio).decode("ascii")})
        self._add_usage(self.usage, usage or result.get("usage") or {})
        text = result.get("text")
        if not isinstance(text, str):
            raise ModelOutputError("Cloudflare transcription returned no text")
        return text.strip(), usage

    # ------------------------------------------------------------- extraction

    def extract(self, pages: list[PageInput], schema: dict[str, Any], instructions: str) -> ProviderResult:
        records: list[dict[str, Any]] = []
        usage = self.usage  # shared with begin_job(): the pipeline resets it per job and reads it after a failure too
        raw_outputs: list[dict[str, Any]] = []

        for page in pages:
            if page.image_png is None and not (page.native_text or page.ocr_text):
                continue  # nothing to send
            started = time.monotonic()
            prompt = build_prompt(page.page_number, page.native_text, page.ocr_text, page.note)
            with stage(log, "vision" if page.image_png is not None else "text_model", page=page.page_number):
                text = self._run(prompt, page.image_png)
            if looks_elided(text):
                raise PermanentFailure(INCOMPLETE)
            try:
                page_records = validate_records(parse_model_output(text), page.page_number, self._tz, page.attachment_id)
            except ModelOutputError as err:
                # One repair attempt (text only, to save quota). The repair cannot see the page, so it may only
                # reformat: if it comes back empty, the page was NOT read, which must not be reported as "nothing found".
                usage["repairs"] += 1
                first = text
                text = self._run(build_repair_prompt(text, str(err)), None)
                try:
                    page_records = validate_records(parse_model_output(text), page.page_number, self._tz, page.attachment_id)
                except ModelOutputError:
                    raise PermanentFailure(UNREADABLE) from None
                if not page_records and '"title"' in first:
                    raise PermanentFailure(UNREADABLE) from None
            # Check the output against the page's own text: native layer (strict) or local OCR (lenient).
            page_text = page.native_text or page.ocr_text
            if page_text and page.note:
                page_text = f"{page_text}\n{page.note}"  # a date given only in the note is real sender text, so it can ground
            page_records, dropped = ground_records(page_records, page_text, strict=bool(page.native_text))
            page_records, bad_evidence = verify_evidence(page_records, page_text)
            page_records, backfilled = backfill_dates(page_records, page_text, page.page_number, page.attachment_id)
            page_records, _ = add_date_evidence(page_records, page_text, page.page_number, page.attachment_id)
            usage["dropped_ungrounded"] = usage.get("dropped_ungrounded", 0) + len(dropped)
            usage["evidence_removed"] = usage.get("evidence_removed", 0) + bad_evidence
            usage["dates_backfilled"] = usage.get("dates_backfilled", 0) + backfilled
            usage["pages"] += 1
            usage["latency_ms"] += int((time.monotonic() - started) * 1000)
            records.extend(page_records)
            # Kept in extraction_runs for evaluation/debugging (never logged).
            raw_outputs.append({
                "page": page.page_number, "records": len(page_records), "dropped": dropped[:50], "model_text": text[:8000],
                "model": self.model if page.image_png is not None else self.text_model,
            })

        return ProviderResult(records=records, usage=usage, raw_output={"pages": raw_outputs})

    @staticmethod
    def _add_usage(total: dict[str, Any], u: dict[str, Any]) -> None:
        total["requests"] += 1
        total["neurons"] += float(u.get("neurons") or 0)
        total["prompt_tokens"] += int(u.get("prompt_tokens") or 0)
        total["completion_tokens"] += int(u.get("completion_tokens") or 0)


def _retry_after(resp: httpx.Response) -> int:
    try:
        return max(30, int(resp.headers.get("retry-after", "")))
    except ValueError:
        return 900
