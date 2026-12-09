FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

RUN useradd --create-home --shell /bin/sh appuser

COPY pyproject.toml ./
COPY app ./app
RUN pip install --no-cache-dir -e . \
    && mkdir -p /data/outbox \
    && chown -R appuser:appuser /app /data

USER appuser
EXPOSE 8009
CMD ["sh", "-c", "mkdir -p /data/outbox && exec uvicorn app.main:create_app --factory --host 0.0.0.0 --port \"${PORT:-8009}\" --no-access-log"]