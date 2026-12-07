"""`python -m app` - run the service natively on localhost (port from PORT, default 8006)."""

import uvicorn

from app.config import Settings


def main() -> None:
    settings = Settings()
    uvicorn.run(
        "app.main:create_app",
        factory=True,
        host="127.0.0.1",
        port=settings.port,
        log_level=settings.log_level.lower(),
        access_log=False,  # the app logs one line per request (path only): upload URLs carry ?filename=
    )


if __name__ == "__main__":
    main()
