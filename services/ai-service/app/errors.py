class PermanentFailure(Exception):
    """Retrying cannot help (unsupported input, over the page cap, ...). The job is failed immediately."""


class ProviderError(Exception):
    """A provider call failed in a way that may succeed later (5xx, timeout, bad output). Retried with backoff."""


class ModelOutputError(ProviderError):
    """The model returned something that is not valid, schema-conforming JSON."""
