"""Short-lived worker process for vendored extractors."""

__all__ = ["PROTOCOL_VERSION"]

# Bumped when a frame's shape changes in a way an older runtime could not read. The runtime checks
# it on the `started` frame and refuses a worker it does not understand, which is what keeps a stale
# checkout from producing a read that looks empty rather than broken.
# ⚠ 2: the job frame lost its `token` field and a `token` frame pair joined the
# vocabulary. A worker still speaking 1 would authenticate nothing and report a corpus of 401s.
# ⚠⚠ 3: the `done` frame gained an `incomplete` list. A worker still speaking 2 sends
# `done` without it, and an absent list reads as *this read saw everything* — which is exactly the
# sentence that earns an `alwaysFull` read its deletion permit, so a stale checkout under a newer
# runtime would answer a read that quietly skipped a collection with *delete what it did not mention*.
# ⚠⚠⚠ 4: the job frame gained `selection`. A worker still
# speaking 3 has no such field to read and runs every job as *no pick* — the whole corpus rather
# than the person's choice, and silently.
# ⚠⚠⚠⚠ 5: the job frame gained `experimental`. A worker
# still speaking 4 runs an experimental Source without its caps (``__main__.cap_experimental``).
# 6: nonsecret generation markers and per-task refused-marker renewal attribution.
# 7: opted-in deferred file sidecars; old Runtime must never silently land metadata-only success.
PROTOCOL_VERSION = 7
