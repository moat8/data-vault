"""The Sources this worker can run. Importing this module is what registers them.

Two families, and the difference between them is the whole shape of this effort:

 They register always.
- ``vendored`` — the forked Airweave Source classes. They register **only** when
  ``MOAT8_AIRWEAVE_BACKEND`` names a checkout of the fork. Importing the module with the variable unset is a no-op, which is
  what keeps a worker with no fork starting cleanly and answering *the worker has no Source named
  'linear'* instead of an import traceback.

Nothing in the channel, the registry or this file changes shape when a Source is added to either.
"""

from __future__ import annotations

# Imported for the registration side effect and for nothing else — there is no public surface here.
from . import fixture  # noqa: F401
from . import vendored  # noqa: F401

__all__: list[str] = []
