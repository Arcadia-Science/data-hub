# A pretend lab PC: the watcher from this checkout, and the program that drives it.
# `test-watchers up` builds this from the repository root.
FROM ghcr.io/astral-sh/uv:0.8.12 AS uv

FROM python:3.12-slim

RUN useradd --create-home lab

ENV UV_LINK_MODE=copy
ENV UV_PROJECT_ENVIRONMENT=/opt/venv
ENV PATH=/opt/venv/bin:$PATH
WORKDIR /repo

COPY pyproject.toml uv.lock ./
COPY lambda/pyproject.toml lambda/
COPY watcher/pyproject.toml watcher/README.md watcher/LICENSE watcher/
COPY packages/shared/pyproject.toml packages/shared/LICENSE packages/shared/
COPY packages/test-watchers/pyproject.toml packages/test-watchers/LICENSE packages/test-watchers/
# The packages of others first, so that a change to our code doesn't install them again.
RUN --mount=from=uv,source=/uv,target=/bin/uv --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --package data-hub-test-watchers --no-install-workspace

COPY watcher/src watcher/src
COPY packages/shared/src packages/shared/src
COPY packages/test-watchers/src packages/test-watchers/src
COPY packages/test-watchers/power-on.sh /usr/local/bin/power-on
RUN --mount=from=uv,source=/uv,target=/bin/uv --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --package data-hub-test-watchers --no-editable

USER lab
WORKDIR /home/lab
CMD ["sh", "/usr/local/bin/power-on"]
