from functools import lru_cache
from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

REPO_ROOT = Path(__file__).resolve().parents[3]


class Settings(BaseSettings):
    """Worker configuration. Deliberately has no Supabase service-role key (plan §4)."""

    model_config = SettingsConfigDict(env_file=REPO_ROOT / ".env", extra="ignore")

    worker_database_url: str
    node_internal_url: str = "http://localhost:4000"
    ai_service_auth_token: str = Field(min_length=16)
    enabled_providers: str = "stub"
    stub_emit_sample: bool = False  # dev only: make the stub return one sample exam record
    max_ai_pages: int = 10  # hard cap on pages sent to a model per source
    # "always": image + text for every page (default: 100% on the golden set and cheapest, see CLAUDE.md);
    # "auto": text-only for pages that have a text layer.
    pdf_vision: str = "always"
    ocr_enabled: bool = True  # local OCR for image pages: grounding, evidence checks, date backfill
    cloudflare_account_id: str = ""
    cloudflare_api_token: str = ""
    cloudflare_vision_model: str = "@cf/meta/llama-3.2-11b-vision-instruct"
    cloudflare_text_model: str = "@cf/meta/llama-3.3-70b-instruct-fp8-fast"  # text-only pages + repair retries (the 8B hallucinated)
    cloudflare_daily_neuron_budget: int = 8000  # free tier is 10,000/day shared; leave headroom
    default_timezone: str = "Asia/Kolkata"
    date_order: str = "DMY"
    max_file_size_mb: int = 20
    max_attempts: int = 3
    visibility_seconds: int = 300
    poll_seconds: float = 2.0

    @property
    def providers(self) -> list[str]:
        return [p.strip() for p in self.enabled_providers.split(",") if p.strip()]


@lru_cache
def get_settings() -> Settings:
    return Settings()  # type: ignore[call-arg]
