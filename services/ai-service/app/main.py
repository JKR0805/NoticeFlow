"""FastAPI surface: health only for now. Not exposed publicly; the browser never calls this."""
from fastapi import FastAPI

app = FastAPI(title="NoticeFlow AI service", docs_url=None, redoc_url=None)


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}
