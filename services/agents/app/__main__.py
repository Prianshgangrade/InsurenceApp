"""`python -m app` - run the service natively on localhost (port from PORT, default 8009)."""

import sys

import uvicorn
from pydantic import ValidationError

from app.config import Settings


def main() -> None:
    try:
        settings = Settings()
    except ValidationError as exc:  # field names and rules only: inputs are never printed
        for err in exc.errors():
            print(f"configuration error: {'.'.join(str(p) for p in err['loc'])}: {err['msg']}", file=sys.stderr)
        sys.exit(1)
    # access_log off: the service's own request log (middleware) logs the path only, never a query string.
    uvicorn.run(
        "app.main:create_app",
        factory=True,
        host="127.0.0.1",
        port=settings.port,
        log_level=settings.log_level.lower(),
        access_log=False,
    )


if __name__ == "__main__":
    main()
