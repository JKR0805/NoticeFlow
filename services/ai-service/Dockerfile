# NoticeFlow AI worker. Build from the repository root:  docker build -f services/ai-service/Dockerfile -t noticeflow-worker .
FROM python:3.12-slim AS base
COPY --from=ghcr.io/astral-sh/uv:0.11.28 /uv /bin/uv
# OpenCV (used by the local OCR engine) needs these two system libraries.
RUN apt-get update && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 && rm -rf /var/lib/apt/lists/*
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never PYTHONUNBUFFERED=1
# The depth matters: app/config.py looks for the repository root three levels up.
WORKDIR /app/services/ai-service
COPY services/ai-service/pyproject.toml services/ai-service/uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project

FROM base AS test
RUN uv sync --frozen --no-install-project
COPY packages /app/packages
COPY services/api/demo /app/services/api/demo
COPY tests/evaluation/golden /app/tests/evaluation/golden
COPY services/ai-service ./
CMD [".venv/bin/python", "-m", "pytest", "-q"]

FROM base
COPY services/ai-service/app app
ARG GIT_SHA=dev
ENV GIT_SHA=$GIT_SHA
RUN useradd --system --uid 10001 worker
USER worker
# The worker has no HTTP port: its heartbeat row in the database is what /ready on the API checks.
CMD [".venv/bin/python", "-m", "app.workers.consumer"]
