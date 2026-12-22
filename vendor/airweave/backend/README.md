# Airweave connector library

This package contains Airweave Source classes, entity schemas and supporting code for running
connectors in a Python worker. A caller supplies credentials, an HTTP client and an optional cursor.
The worker loads connectors directly from `airweave.platform.sources`.

The included connector library uses Python 3.13. Its core dependencies are `httpx`, `tenacity`,
`pydantic` and `pydantic-settings`. Some Source classes rely on optional provider-specific
dependencies. Moat8 Data Vault exposes the Sources configured by its server.

## Run the connector smoke tests

From this directory:

```sh
uv venv --python 3.13 .venv
uv pip install --python .venv/bin/python httpx tenacity pydantic pydantic-settings pytest pytest-asyncio pytest-cov
FIRST_SUPERUSER=x FIRST_SUPERUSER_PASSWORD=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx \
ENCRYPTION_KEY=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx \
STATE_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx \
POSTGRES_HOST=unreachable.invalid POSTGRES_USER=x \
POSTGRES_PASSWORD=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx \
SVIX_JWT_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx \
  .venv/bin/python -m pytest --no-cov \
    tests/unit/platform/sources/test_import_has_no_heavy_deps.py \
    tests/unit/platform/sources/test_vendored_extractor_smoke.py
```

The settings above are test placeholders. The smoke tests use local fixtures and an injected HTTP
client.
