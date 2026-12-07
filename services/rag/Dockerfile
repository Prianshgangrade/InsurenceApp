FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

RUN useradd --create-home --shell /bin/sh appuser

COPY pyproject.toml ./
COPY app ./app
COPY seed_docs ./seed_docs
RUN pip install --no-cache-dir -e . \
    && mkdir -p /data /data/blobs \
    && chown -R appuser:appuser /app /data

USER appuser
EXPOSE 8006
CMD ["sh", "-c", "mkdir -p /data /data/blobs && python -m app.seed && exec uvicorn app.main:create_app --factory --host 0.0.0.0 --port \"${PORT:-8006}\" --no-access-log"]
