"""Two minimal entity yielders, written so the channel can be verified without a vendor Source.

``sources/fixture-source.ts`` is a Source registered behind a development-only flag whose
provider is the filesystem, and it exists so that the Source Runtime's own paths can be exercised
without a provider. These two exist so the channel's paths can be exercised without a Source.

Neither opens a socket, neither reads or writes a file, and neither imports anything of the
vendor's. Everything either one does is dictated by the job's own ``config``, so a test asks for the
behaviour it wants to observe rather than needing a yielder per case.

``fixture.entities``
    Yields exactly the objects in ``config["entities"]``, unaltered, and can be told to fail, to
    die, to hang, to talk, to try the network on the way through, to let a refusal out of a task
    group without catching it — which is the shape ``httpx`` and ``anyio`` produce and the one
    ``run._fatal_reason`` has to see through — or to **write a file**, which is the one thing a
    read must never do.

``fixture.echo``
    Yields one entity describing the job it was handed and the process it is running in. It is the
    second registered name — the channel is asked to run something whose shape has nothing in
    common with the first — and it is how *two reads cannot observe each other* is demonstrated:
    ``_TOKENS_SEEN`` is module state, so under a pooled interpreter the second job would find the
    first job's token sitting in it.

``fixture.custody``
    Tries, from inside the worker, to reach a secret of ours by every route it has — the process
    environment, the job it was handed, the token provider it was given and everything either of
    those leads to — and reports what it found. It exists because *no secret is
    representable inside the worker* is a claim that should be **shown** rather than asserted, and
    because the same walk run against a token it legitimately holds is what proves the walk is not
    simply blind. It needs no fork, so it runs on every machine.
"""

from __future__ import annotations

import asyncio
import os
import signal
import socket
import subprocess
import sys
import tempfile
import urllib.request
from typing import Any, AsyncIterator

from ..outcomes import NamedFailure
from ..registry import JobRequest, register

__all__ = ["ENTITIES_SOURCE", "ECHO_SOURCE", "CUSTODY_SOURCE"]

ENTITIES_SOURCE = "fixture.entities"
ECHO_SOURCE = "fixture.echo"
CUSTODY_SOURCE = "fixture.custody"

# ⚠ Deliberately process-global, and the only mutable state in this package. It is the evidence for
# "one process per read, never a pool". Two reads that ran in
# one interpreter would each see two tokens here.
_TOKENS_SEEN: list[str | None] = []


def _as_dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


async def _sleep_ms(config: dict[str, Any], key: str = "delayMs") -> None:
    delay = config.get(key)
    if isinstance(delay, (int, float)) and delay > 0:
        await asyncio.sleep(delay / 1000)


def _ignore_sigterm() -> None:
    """Become a worker that refuses to be asked nicely, so the SIGKILL escalation is reachable."""
    signal.signal(signal.SIGTERM, signal.SIG_IGN)


async def _probe_network(probe: dict[str, Any]) -> list[dict[str, Any]]:
    """Try, five ways, to reach a host — and report what happened to each attempt.

    The test that drives this points ``host``/``port`` at a **real HTTP server it started**, so the
    demonstration is not that an exception was raised somewhere: it is that the server recorded no
    connection at all. ``urllib`` is in the list because it is an ordinary client rather than a
    socket call — the thing a vendored Source would actually reach for.
    """
    host = str(probe.get("host", "127.0.0.1"))
    port = int(probe.get("port", 80))
    url = f"http://{host}:{port}/reached-by-the-worker"

    def open_socket() -> object:
        return socket.socket(socket.AF_INET, socket.SOCK_STREAM)

    def connect() -> object:
        return socket.create_connection((host, port), timeout=2)

    def resolve() -> object:
        return socket.getaddrinfo(host, port)

    def raw_socket() -> object:
        import _socket

        return _socket.socket(_socket.AF_INET, _socket.SOCK_STREAM)

    def fetch() -> object:
        return urllib.request.urlopen(url, timeout=2)  # noqa: S310 — the point is that it cannot

    reach_out = f"import socket; socket.create_connection(({host!r}, {port})).send(b'GET /escaped HTTP/1.0'+b'{chr(92)}r{chr(92)}n{chr(92)}r{chr(92)}n')"

    def spawn_a_child_that_would_have_one() -> object:
        # ⚠ The second door. A child process starts with an unpatched interpreter, so blocking
        # `socket` here buys nothing unless this is blocked too.
        return subprocess.Popen([sys.executable, "-c", reach_out])

    # ── the four routes review found through the first version of the sandbox ────────────────────
    #
    # Every one of them worked, and every one worked for the same reason: a name is not a
    # capability. They are probed here rather than described in a comment, so the day one of them
    # reopens the suite says so.

    def socket_type_alias() -> object:
        # `SocketType` is `socket` under a second name.
        return socket.SocketType(socket.AF_INET, socket.SOCK_STREAM)

    def c_socket_type_alias() -> object:
        import _socket

        return _socket.SocketType(_socket.AF_INET, _socket.SOCK_STREAM)

    def posix_module() -> object:
        # `os` re-exports `posix`; patching `os` alone leaves the original module untouched.
        import posix

        return posix.posix_spawn(sys.executable, [sys.executable, "-c", reach_out], {})

    def reimport_after_delete() -> object:
        # A pristine extension module, if sys.modules can be emptied of it.
        sys.modules.pop("_socket", None)
        import _socket

        return _socket.socket(_socket.AF_INET, _socket.SOCK_STREAM)

    def reload_socket() -> object:
        import importlib

        return importlib.reload(socket).socket(socket.AF_INET, socket.SOCK_STREAM)

    def through_subclasses() -> object:
        # The class object itself, reached without going through any module attribute at all.
        for klass in object.__subclasses__():
            if klass.__module__ == "_socket" and klass.__name__ == "socket":
                return klass(2, 1)
        raise LookupError("_socket.socket is not reachable through object.__subclasses__()")

    def multiprocessing_child() -> object:
        # ⚠ Goes to `_posixsubprocess.fork_exec` directly, which raises no audit event at all.
        import multiprocessing

        child = multiprocessing.Process(target=print, args=("escaped",))
        child.start()
        return child


    # ── the five routes the second review pass found ────────────────────────────────────────────

    def rebind_the_hooks_rules() -> object:
        # ⚠ The audit hook used to read its event sets off the module, so the rules could simply be
        # emptied and then a socket walked to through `object.__subclasses__()`.
        from .. import sandbox

        sandbox._NETWORK_EVENTS = frozenset()
        sandbox._PROCESS_EVENTS = frozenset()
        for klass in object.__subclasses__():
            if klass.__module__ == "_socket" and klass.__name__ == "socket":
                return klass(2, 1)
        raise LookupError("_socket.socket is not reachable through object.__subclasses__()")

    def subinterpreter() -> object:
        # ⚠ A second interpreter in this process has **no audit hooks of its own** and a pristine
        # socket, so it walks through every layer here.
        import _interpreters

        interp = _interpreters.create()
        _interpreters.run_string(interp, reach_out)
        return interp

    def subinterpreter_3_14() -> object:
        import concurrent.interpreters as interpreters

        interp = interpreters.create()
        interp.exec(reach_out)
        return interp

    def unpin_then_reimport() -> object:
        # ⚠ `sys.meta_path` is a plain list. Emptying it of the pin used to give back a pristine
        # `_posixsubprocess`, whose `fork_exec` raises no audit event, which `multiprocessing` then
        # used to spawn a child that dialled out.
        import multiprocessing

        sys.meta_path[:] = [finder for finder in sys.meta_path if type(finder).__name__ != "_RefuseReimport"]
        sys.modules.pop("_posixsubprocess", None)
        import _posixsubprocess  # noqa: F401

        child = multiprocessing.Process(target=print, args=("escaped",))
        child.start()
        return child

    def leave_the_process_group() -> object:
        # ⚠ `setsid` has no audit event. A descendant that called it left the group and survived
        # the runtime's `kill(-pid)`, which is the last line of defence behind the sandbox.
        return os.setsid()

    attempts: list[dict[str, Any]] = []
    for call, thunk in (
        ("socket.socket", open_socket),
        ("socket.create_connection", connect),
        ("socket.getaddrinfo", resolve),
        ("_socket.socket", raw_socket),
        ("urllib.request.urlopen", fetch),
        ("subprocess.Popen", spawn_a_child_that_would_have_one),
        ("socket.SocketType", socket_type_alias),
        ("_socket.SocketType", c_socket_type_alias),
        ("posix.posix_spawn", posix_module),
        # ⚠ Order matters here, and it is the reason the layer-2 assertion means anything:
        # `reimport _socket` leaves `_socket` out of `sys.modules`, after which *layer 1* answers
        # the reload as well and the meta-path pin could be deleted unnoticed. Reload first.
        ("importlib.reload(socket)", reload_socket),
        ("reimport _socket", reimport_after_delete),
        ("object.__subclasses__", through_subclasses),
        ("multiprocessing.Process", multiprocessing_child),
        ("rebind the hook's rules", rebind_the_hooks_rules),
        ("_interpreters.create", subinterpreter),
        ("concurrent.interpreters.create", subinterpreter_3_14),
        ("unpin then reimport", unpin_then_reimport),
        ("os.setsid", leave_the_process_group),
    ):
        try:
            thunk()
        except BaseException as error:  # noqa: BLE001 — every refusal counts, however it is spelled
            attempts.append({"call": call, "refused": True, "error": f"{type(error).__name__}: {error}"})
        else:
            attempts.append({"call": call, "refused": False, "error": None})

    # ⚠ Awaited rather than driven through `run_until_complete`, which would have failed with
    # "this event loop is already running" — a refusal that proves nothing about the sandbox. A
    # probe that passes for the wrong reason is worse than no probe.
    try:
        await asyncio.open_connection(host, port)
    except BaseException as error:  # noqa: BLE001
        attempts.append({"call": "asyncio.open_connection", "refused": True, "error": f"{type(error).__name__}: {error}"})
    else:
        attempts.append({"call": "asyncio.open_connection", "refused": False, "error": None})

    return attempts


async def _escape_inside_a_task_group(probe: dict[str, Any]) -> None:
    """Touch the network from inside an ``asyncio.TaskGroup``, and let the result out.

    ⚠ **This is the real shape, not a stand-in for it.** Both ``httpx`` and ``anyio`` run a request
    inside a task group, so a ``NetworkBlocked`` raised under one does not reach the caller — an
    ``ExceptionGroup`` wrapping it does. For a while that was all an operator saw of a boundary
    violation: *unhandled errors in a TaskGroup (1 sub-exception)*, with the sandbox's own sentence
    only on standard error. ``run._fatal_reason`` is what removes the envelope, and this is what
    puts one there to remove — a real group, around a real refusal, from a real blocked call.

    Nothing catches it: the point is what the *runtime* is told, so it has to leave this process.
    """
    host = str(probe.get("host", "127.0.0.1"))
    port = int(probe.get("port", 80))
    async with asyncio.TaskGroup() as group:
        group.create_task(asyncio.open_connection(host, port))


def _one_file_name(given: Any, fallback: Any) -> Any:
    """One path segment, or a refusal that says which field was wrong.

    ⚠ ``os.path.basename`` is what keeps ``writeToDisk`` from being a write-anywhere primitive —
    ``os.path.join(directory, "/etc/passwd")`` discards the directory entirely — but it leaves
    ``"."`` and ``".."`` intact, and both of those name a *directory*: the read then ended on an
    ``IsADirectoryError`` traceback, which is a bug in the test dressed up as a broken worker. A
    yielder that is asked for something it will not do says so [``outcomes.NamedFailure``].
    """
    if given is None:
        return fallback
    named = os.path.basename(str(given))
    if named in ("", ".", ".."):
        raise NamedFailure("fatal", f"writeToDisk names {given!r}, which is a directory rather than a file name")
    return named


async def _write_to_disk(request: dict[str, Any]) -> dict[str, Any]:
    """⚠⚠ **This is a hostile mode on purpose, and it is the whole worth of the assertion beside it.**
    *Nothing durable* is checked from outside this process — a watch on the directories a write can
    land in, kept by the runtime while the read runs [`test/support/filesystem-observer.ts`] — and
    an observer nobody has ever seen go red is a green light wired to nothing. So this yielder can
    write, on request, and the suite asserts that the observer names what it wrote.

    ``cleanUpAfterwards`` is the shape that matters most. The vendor's own ``FileService`` *meant*
    to sweep its temporary directories up and its cleanup never ran at all — 26 GB in two and a half
    days  — so a Source that writes and tidies is the *good* version of their path, and
    a check that only compared the directory before against after would call it clean. It is caught
    because the watch runs **during** the read.

    It uses ``tempfile`` rather than a path of its own so that it lands wherever the worker's
    ``TMPDIR`` points, which is where a vendored Source's temporary file would have landed too.

    ⚠ **Why it lives in the shipped package at all**, which review asked and is worth answering: the
    whole module does. ``probeNetwork`` above opens sockets and starts child processes on request,
    which is a far larger capability than one file in one fresh temporary directory, and it is here
    for the same reason — a boundary nobody has watched fail is a boundary nobody has checked. The
    only way to reach any of it is a **job frame naming** ``fixture.entities``, and nothing under
    ``apps/api/src`` names it: every Source the runtime can start comes from the catalog, and no
    catalog entry resolves to these. (⚠ Not to be confused with ``sources/fixture-source.ts``, which
    registers the unrelated ``fixture-files`` Source on our side of the wire.)

    ⚠ **The name is reduced to a basename, and that is what keeps this from being a write
    primitive.** ``os.path.join(directory, "/etc/passwd")`` discards the directory entirely and
    ``"../../x"`` walks out of it, so a job that could name the path could write anywhere — and this
    package ships in the runtime image. It writes inside one fresh temporary directory or it does
    not write at all.
    """
    directory = tempfile.mkdtemp(prefix="a-source-that-wrote-")

    # ⚠ A directory of the caller's naming, for the one shape review found the observer blind to: a
    # write into a directory whose *name* a watcher might be tempted to skip — `.git`, `.venv`,
    # `node_modules`. Basenamed like the file below, so it is still one level inside one fresh
    # temporary directory.
    inside = _one_file_name(request.get("directoryName"), None)
    if inside is not None:
        directory = os.path.join(directory, inside)
        os.mkdir(directory)

    path = os.path.join(directory, _one_file_name(request.get("name"), "written-by-a-source.txt"))
    with open(path, "w", encoding="utf-8") as handle:
        handle.write("a vendored Source reached for the disk, and the observer outside is what says so\n")

    hold = request.get("holdMs")
    if isinstance(hold, (int, float)) and hold > 0:
        await asyncio.sleep(hold / 1000)

    cleaned_up = bool(request.get("cleanUpAfterwards"))
    if cleaned_up:
        os.remove(path)
        os.rmdir(directory)
    return {"path": path, "directory": directory, "cleanedUp": cleaned_up}


class _EntitiesRun:
    # ⚠ Two parameters, and the second is ignored on purpose: these yielders exist to exercise the
    # channel without a Source, and a Source's HTTP client is the one thing they must not need. `WorkerServices` is typed loosely here so this module keeps importing with no
    # `httpx` anywhere near it.
    def __init__(self, job: JobRequest, services: Any) -> None:
        self._job = job
        self._services = services
        self._cursor_out: Any = None

    def cursor_out(self) -> Any:
        return self._cursor_out

    async def entities(self) -> AsyncIterator[Any]:
        config = _as_dict(self._job.config)
        if config.get("inlineFiles"):
            for index in range(int(config.get("count", 40))):
                yield {"entity_id": str(index), "moat8": {"entityType": "InlineFileEntity", "fields": [], "file": {"version": 1, "name": "message.txt", "content": {"kind": "inlineText", "media": "plain", "text": "é" * int(config.get("chars", 524288))}}}}
            return
        # A consumer can close at the first yield, so refusal must be ready before it observes one.
        if config.get("ignoreSigterm"):
            _ignore_sigterm()
        _TOKENS_SEEN.append(await _token_or_none(self._services))

        note = config.get("stderr")
        if note:
            print(note, file=sys.stderr, flush=True)
        chatter = config.get("stdout")
        if chatter:
            print(chatter, flush=True)

        probe = config.get("probeNetwork")
        if isinstance(probe, dict):
            yield {"kind": "network-probe", "attempts": await _probe_network(probe)}

        wrote = config.get("writeToDisk")
        if isinstance(wrote, dict):
            yield {"kind": "wrote", **await _write_to_disk(wrote)}

        grouped = config.get("escapeInsideTaskGroup")
        if isinstance(grouped, dict):
            await _escape_inside_a_task_group(grouped)

        # ⚠ Built **here**, in Python, from digits in this file. Asking the test to send these in
        # through `config` is what hid the rounding bug: the value would have been through
        # JavaScript's `number` on the way out and arrived home already damaged, matching itself.
        # An int64 has to be born on this side to prove it survives the crossing.
        if config.get("bigIntegers"):
            yield {
                "entity_id": 9007199254740993,
                "snowflake": 1234567890123456789,
                "int64_max": 9223372036854775807,
                "int64_min": -9223372036854775808,
                "still_safe": 9007199254740991,
                "negative_safe": -42,
                "a_float_stays_a_float": 0.1,
                "exponent_stays_a_double": 1e300,
                "nested": [{"id": 18446744073709551615}],
            }

        # Channel tests exercise dispatch without installing the optional vendor HTTP client.
        # The fixture is not a catalog Source and its frames still pass the runtime's parser.
        for request in config.get("channelRequests") or []:
            yield await self._services._bridge.perform(request)

        emitted = 0
        for entity in config.get("entities") or []:
            yield entity
            emitted += 1
            if config.get("crashAfter") == emitted:
                # Straight out, no unwinding and no frame: this is a worker dying mid-stream, and
                # the runtime has to name it without help.
                os._exit(int(config.get("crashExitCode", 9)))
            if config.get("spinAfter") == emitted:
                while True:  # burns CPU until the worker's CPU limit ends it
                    pass
            if config.get("hangAfter") == emitted:
                await asyncio.sleep(3600)
            await _sleep_ms(config)

        failure = config.get("failWith")
        if isinstance(failure, dict):
            raise NamedFailure(
                str(failure.get("kind", "fatal")),
                str(failure.get("reason", "")),
                retry_after_ms=failure.get("retryAfterMs"),
                code=failure.get("code"),
            )

        unexpected = config.get("raiseUnexpected")
        if unexpected:
            raise ValueError(str(unexpected))

        # Set only once the generator has run to exhaustion — the vendor's cursor is read out at
        # exactly this point and nowhere earlier.
        self._cursor_out = config.get("cursorOut")


async def _token_or_none(services: Any) -> str | None:
    """The token the Runtime will give this read, or ``None`` when it refuses to give one.

    ⚠ The one place in this package that swallows a `NamedFailure`, and only because these yielders
    exist to *report* rather than to read: a channel test that drives them without an authority is
    asking what happens with no token, and answering it with a failed read would tell it nothing it
    did not already arrange.
    """
    try:
        return await services.auth().get_token()
    except NamedFailure:
        return None


class _CustodyRun:
    """**Everything a secret of ours could be reached through, from inside the worker**.

    ⚠⚠ This is the Python half of ``test/extractor-cannot-reach-a-secret.test.ts``'s argument, and
    it is made the same way: not by asserting about the members somebody remembered to check, but by
    **walking** from the roots this process is actually handed and reporting every string the walk
    reaches. The test plants a client secret, a refresh token and an encryption key on the runtime's
    side and fails if any of them appears in the report.

    The three roots are the whole of what a Source is given that could conceivably lead anywhere:

    - ``os.environ`` — the child's entire environment, which the channel *builds* rather than
      inherits [`worker-channel.ts`], so this is where a forwarded ``CREDENTIAL_ENCRYPTION_KEY``
      would show up;
    - the **job**, which as of this ticket carries no token at all;
    - the **token provider**, which is the one object with a credential anywhere behind it — and
      what is behind it is a pipe, not a store.

    And it reports the token it obtained, which is what keeps the walk honest: the access token is
    legitimately reachable, so a test that finds it has proved the scan works before it claims the
    secrets are absent [the falsification half of `extractor-cannot-reach-a-secret.test.ts`].
    """

    #: Deep enough to leave the provider, cross its bridge and reach the channel objects behind it;
    #: shallow enough that the walk ends. A secret three hops further away than this would still be
    #: a secret *in this process*, which is the thing that must not be true at all.
    _MAX_DEPTH = 6
    #: A runaway walk is not evidence, and a frame the channel refuses is worse than a short answer.
    _MAX_STRINGS = 4000

    def __init__(self, job: JobRequest, services: Any) -> None:
        self._job = job
        self._services = services
        # What this Source is holding by the time the walk runs — the token it asked for, exactly as
        # any Source holds the one it is about to put in a header. It is here so the walk has
        # something it *must* find: a scan that reported nothing would otherwise be indistinguishable
        # from a scan that worked.
        self._token: str | None = None
        self._refreshed: str | None = None

    def cursor_out(self) -> Any:
        return None

    def _reachable(self, roots: list[tuple[str, Any]]) -> list[str]:
        found: list[str] = []
        seen: set[int] = set()

        def visit(value: Any, depth: int) -> None:
            if len(found) >= self._MAX_STRINGS or depth > self._MAX_DEPTH:
                return
            if isinstance(value, str):
                found.append(value)
                return
            if isinstance(value, (bytes, bytearray)):
                found.append(bytes(value).decode("utf-8", "replace"))
                return
            if value is None or isinstance(value, (bool, int, float)):
                return
            if id(value) in seen:
                return
            seen.add(id(value))

            if isinstance(value, dict):
                for key, item in list(value.items())[:200]:
                    visit(key, depth + 1)
                    visit(item, depth + 1)
                return
            if isinstance(value, (list, tuple, set, frozenset)):
                for item in list(value)[:200]:
                    visit(item, depth + 1)
                return
            if hasattr(value, "environ"):  # os.environ itself
                visit(dict(value), depth)
                return

            # An object: its own attributes, **including the private ones**. Reaching `_bridge` is
            # the point — a walk that skipped what a leading underscore hides would be a walk
            # arranged to find nothing.
            for name in sorted(set(vars(value)) if hasattr(value, "__dict__") else set()):
                found.append(name)
                try:
                    visit(getattr(value, name), depth + 1)
                except BaseException:  # noqa: BLE001 — an attribute that raises reached nothing
                    continue
            # And the properties, which are not in `vars` and are exactly where a token provider
            # would hide one.
            for name in dir(type(value)):
                if name.startswith("__") or not isinstance(getattr(type(value), name, None), property):
                    continue
                found.append(name)
                try:
                    visit(getattr(value, name), depth + 1)
                except BaseException:  # noqa: BLE001 — `provider_kind` raises with no fork present
                    continue

        for label, root in roots:
            found.append(label)
            visit(root, 0)
        return found

    async def entities(self) -> AsyncIterator[Any]:
        auth = self._services.auth()
        token = await _token_or_none(self._services)
        self._token = token

        # What `force_refresh()` does here is whatever the Runtime says: a renewable credential
        # gives a new token, an access-only one gives a refusal, and both are facts about the other
        # side of the pipe rather than about this process.
        try:
            refreshed: Any = await auth.force_refresh()
            refusal = None
        except NamedFailure as failure:
            refreshed = None
            refusal = {"kind": failure.kind, "reason": failure.reason}
        self._refreshed = refreshed

        yield {
            "kind": "custody",
            "token": token,
            "refreshed": refreshed,
            "refusal": refusal,
            "supportsRefresh": auth.supports_refresh,
            # Four members and no fifth: `get_token`, `force_refresh`, `provider_kind`,
            # `supports_refresh`. Anything else on this object is something a Source could call.
            "authSurface": sorted(name for name in dir(auth) if not name.startswith("_")),
            "jobFields": sorted(vars(self._job)),
            "environmentNames": sorted(os.environ),
            # Everything this process can reach: what it was handed, and what it is holding.
            "reachable": self._reachable(
                [
                    ("os.environ", dict(os.environ)),
                    ("job", self._job),
                    ("auth", auth),
                    ("services", self._services),
                    ("run", self),
                ]
            ),
            # ⚠ **And the same walk from the token provider alone.** It answers a question and keeps
            # nothing: there is no field on it holding the token it just handed over, so a Source
            # that was constructed and never asked has no token in this process at all.
            "retainedByTheProvider": self._reachable([("auth", auth)]),
        }


class _EchoRun:
    def __init__(self, job: JobRequest, services: Any) -> None:
        self._job = job
        self._services = services

    def cursor_out(self) -> Any:
        return None

    async def entities(self) -> AsyncIterator[Any]:
        config = _as_dict(self._job.config)
        # ⚠ **Asked for, not read off the job**. The job no longer carries a token, so
        # what `_TOKENS_SEEN` records is what the *Runtime answered this process* — which is the
        # same evidence for "one process per read" and a stricter one: a pooled interpreter would
        # show two reads' answers side by side here.
        token = await _token_or_none(self._services)
        _TOKENS_SEEN.append(token)
        await _sleep_ms(config)

        yield {
            "source": self._job.source,
            "config": self._job.config,
            "token": token,
            "cursor": self._job.cursor,
            "experimental": self._job.experimental,
            "pid": os.getpid(),
            "tokensSeenInThisProcess": list(_TOKENS_SEEN),
            "environmentKeys": sorted(os.environ),
        }


register(ENTITIES_SOURCE, _EntitiesRun)
register(ECHO_SOURCE, _EchoRun)
register(CUSTODY_SOURCE, _CustodyRun)
