"""Cloudflare Workers AI vision adapter (plan §11).

Uses ONLY the Workers AI REST endpoint: no AI Gateway (its logging/caching would undermine the
zero-retention posture) and no stateful features. The token is sent only to api.cloudflare.com and
is never logged.
"""
from __future__ import annotations

import base64
import json
import time
from typing import Any

import httpx

from ..errors import ModelOutputError, ProviderError
from ..extraction.backfill import add_date_evidence, backfill_dates, verify_evidence
from ..extraction.ground import ground_records
from ..extraction.parse import parse_model_output, validate_records
from ..extraction.prompt import build_prompt, build_repair_prompt
from .base import PageInput, ProviderResult, QuotaExhausted, seconds_to_utc_midnight

API_BASE = "https://api.cloudflare.com/client/v4"
QUOTA_ERROR_CODE = 4006  # "you have used up your daily free allocation of ... neurons"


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
        max_tokens: int = 2048,
        text_model: str = "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    ):
        if not account_id or not api_token:
            raise ValueError("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required")
        self.model = model  # vision model (recorded as the run's model)
        self.text_model = text_model  # used for pages with a text layer and for repair retries
        self.daily_neuron_budget = daily_neuron_budget
        self._account_id = account_id
        self._token = api_token
        self._tz = default_timezone
        self._max_tokens = max_tokens
        self._http = client or httpx.Client(timeout=httpx.Timeout(120.0, connect=10.0))

    # ------------------------------------------------------------------ HTTP

    def _run(self, prompt: str, image_bytes: bytes | None) -> tuple[str, dict[str, Any]]:
        """Pages with an image go to the vision model; text-only requests go to the text model.
        (A vision model given no image degenerated and hallucinated extra pages in live testing.)"""
        body: dict[str, Any] = {"prompt": prompt, "max_tokens": self._max_tokens, "temperature": 0}
        if image_bytes is not None:
            body["image"] = base64.b64encode(image_bytes).decode("ascii")
        model = self.model if image_bytes is not None else self.text_model
        url = f"{API_BASE}/accounts/{self._account_id}/ai/run/{model}"
        try:
            resp = self._http.post(url, headers={"Authorization": f"Bearer {self._token}"}, json=body)
        except httpx.HTTPError as err:
            raise ProviderError(f"Cloudflare request failed: {type(err).__name__}") from None  # no URL/headers in the message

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
        result = payload.get("result") or {}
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
        return text, result.get("usage") or {}

    # ------------------------------------------------------------- extraction

    def extract(self, pages: list[PageInput], schema: dict[str, Any], instructions: str) -> ProviderResult:
        records: list[dict[str, Any]] = []
        usage = {"requests": 0, "neurons": 0.0, "prompt_tokens": 0, "completion_tokens": 0, "pages": 0, "repairs": 0, "latency_ms": 0}
        raw_outputs: list[dict[str, Any]] = []

        for page in pages:
            if page.image_png is None and not (page.native_text or page.ocr_text):
                continue  # nothing to send
            started = time.monotonic()
            prompt = build_prompt(page.page_number, page.native_text, page.ocr_text)
            text, u = self._run(prompt, page.image_png)
            self._add_usage(usage, u)
            try:
                page_records = validate_records(parse_model_output(text), page.page_number, self._tz, page.attachment_id)
            except ModelOutputError as err:
                # One repair attempt (text only, to save quota), then give up and let the job retry.
                usage["repairs"] += 1
                text, u = self._run(build_repair_prompt(text, str(err)), None)
                self._add_usage(usage, u)
                page_records = validate_records(parse_model_output(text), page.page_number, self._tz, page.attachment_id)
            # Check the output against the page's own text: native layer (strict) or local OCR (lenient).
            page_text = page.native_text or page.ocr_text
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
