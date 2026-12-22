# Python workers

The API runs Airweave Source classes in short-lived Python processes. The worker receives a read
request over a framed channel and streams entities or returns a failure. It asks the API runtime
to make provider requests and load credentials. The runtime enforces outbound access rules and
request budgets.

The API image includes Python 3.13, the [Airweave connector library](../../../vendor/airweave/README.md)
and its dependencies. Set `AIRWEAVE_BACKEND_DIR` and `AIRWEAVE_WORKER_PYTHON` to use a local
library path and Python environment. The backend directory must contain the `airweave` package.

From the repository root, use the following to exercise the worker request path:

```sh
pnpm exec vitest run --project unit apps/api/test/vendored-request-path.test.ts
```

The tests find `vendor/airweave/backend/.venv/bin/python` when the local Airweave environment is
ready. See the [connector test setup](../../../vendor/airweave/backend/README.md) for installation.
