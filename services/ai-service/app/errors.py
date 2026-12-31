"""Exceptions with a `code` have messages written by us: safe to store and show. Everything else is described by
`describe()` in general terms, because third-party messages can quote the document or a signed URL."""
import httpx


class PermanentFailure(Exception):
    """Retrying cannot help (unsupported input, over the page cap, ...). The job is failed immediately."""

    code = "unreadable"


class ProviderError(Exception):
    """A provider call failed in a way that may succeed later (5xx, timeout, bad output). Retried with backoff."""

    code = "provider_error"


class ModelOutputError(ProviderError):
    """The model returned something that is not valid, schema-conforming JSON."""

    code = "model_output"


def describe(err: Exception) -> tuple[str, str]:
    """(stable code, one-line message) for the job row and the logs."""
    code = getattr(err, "code", None)
    if isinstance(err, (PermanentFailure, ProviderError)) and isinstance(code, str):
        return code, " ".join(str(err).split())[:500]
    if isinstance(err, httpx.HTTPError):
        return "file_unavailable", "The stored file could not be fetched."
    if type(err).__name__ == "IntegrityError" and not hasattr(err, "sqlstate"):
        return "file_corrupt", "The stored file did not match its checksum."
    return "internal_error", f"Unexpected error in the worker ({type(err).__name__})."
