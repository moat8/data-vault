"""The worker has no way to reach the network, and this is where that stops being a promise.

**The boundary sits below the HTTP client**: a vendored Source's client is a shim,
every request travels back across the channel, and the Source Runtime performs it. That is what
keeps the request budget, the post-DNS and post-redirect address validation and the streaming
limits in the only position in the call stack where they can work. All of it is bypassable by one
``socket.socket`` call from inside the worker, so the call is removed rather than discouraged.

## ⚠ Rebinding module attributes is not enough, and the first version of this file believed it was

Review of the first version reached a real HTTP server from inside a real worker with ordinary
Python and no ``ctypes``, four ways, every one of them because *a name is not a capability*:

- ``_socket.SocketType`` is ``_socket.socket`` under a second name, and blanking one name leaves
  the other bound to the same class.
- ``import posix`` gets the module ``os`` re-exports, so ``posix.posix_spawn`` is
  ``os.posix_spawn`` with the patch bypassed.
- ``del sys.modules["_socket"]; import _socket`` hands back a pristine extension module.
- ``object.__subclasses__()`` walks to the class object itself, which never had a patch on it.

That is the general lesson and it generalises past these four: enumerating names is a game the
attacker moves last in. So the primary defence is no longer a name.

## Three layers, and the first one is the one that holds

1. **An audit hook** (``sys.addaudithook``) — the real lock. CPython raises ``socket.__new__`` from
   inside the C constructor, ``os.posix_spawn`` from inside ``posix_spawn``, ``subprocess.Popen``
   from ``Popen.__init__``, and so on. It fires whatever name the caller reached the code through,
   survives ``del sys.modules`` and ``importlib.reload``, catches a class found through
   ``object.__subclasses__()``, and **cannot be removed once installed** — there is no
   ``removeaudithook``. All four escapes above close here, at the only place they are all the same
   event.

   ⚠ It must be installed **after** the asyncio event loop exists. The loop's self-pipe is a
   ``socket.socketpair()``, and a hook that refuses ``socket.__new__`` refuses that too. Sockets
   already constructed keep working — the hook fires on construction, not on use — which is exactly
   why the ordering in ``__main__`` is load-bearing.

2. **Pinned modules** — a ``sys.meta_path`` finder that refuses to import or reload ``socket``,
   ``_socket``, ``os``, ``posix``, ``subprocess`` and ``_posixsubprocess``. It only ever runs when
   one of them is *not* already in ``sys.modules``, so normal operation never reaches it, and a
   ``del`` followed by an ``import`` fails instead of handing back a fresh module. This is what
   keeps layer 3 from being undone.

3. **Blanked attributes** — the original layer, kept because it fails at the call site with a
   sentence about *why*, and because it covers the one hole an audit hook does not:
   ``_posixsubprocess.fork_exec`` raises **no audit event at all**, and ``multiprocessing`` calls it
   directly. Measured, not assumed: under an audit hook alone, ``multiprocessing.Process().start()``
   spawns a real child.

**Process creation is not a separate concern.** A child process starts with its own unpatched
interpreter, or is ``curl``; taking sockets from this one buys nothing without it. And because a
child could still be forked by something none of the three layers sees, the runtime kills the whole
**process group** rather than one pid — the third place this same property is enforced.

## ⚠ What this is not: a sandbox

In-language interception raises the floor; it does not seal the process. ``ctypes`` can call
``socket(2)`` directly, and nothing reachable from Python stops it short of taking ``ctypes`` away —
which is not taken here, because a library the fork legitimately depends on may load a shared object
and the failure would arrive as an unreadable import error rather than as a boundary violation.
**The hard form of this guarantee is not Python's**: a seccomp profile, a network namespace with no
interface, or ``sandbox-exec`` — enforced by the kernel, where a monkeypatch cannot be reached
around. That is a deployment decision with its own trade-offs and it is nobody's ticket yet; naming
it here is better than implying this file is more than it is.

**an internet socket cannot be created
by ordinary Python inside this process, and neither can a child that would have one**. demonstrated
against a real HTTP server that records nothing, through every route review has found so far.

**Not here, deliberately:** the filesystem. ``apps/api/test/vendored-nothing-durable.test.ts`` watches the directories a write can land in from
the runtime's own process while a read is running, and
``apps/api/test/support/filesystem-observer.ts`` says what such a watch can and cannot see. The same
sentence as above applies to it: interception raises the floor, the kernel is where the hard form
lives.
"""

from __future__ import annotations

import _socket
import os
import posix
import socket
import subprocess
import sys
from typing import Any, Callable, NoReturn, Sequence

__all__ = ["NetworkBlocked", "ProcessBlocked", "seal"]


class NetworkBlocked(RuntimeError):
    """Raised in place of every call that could have opened, resolved or connected a socket.

    It inherits ``RuntimeError`` rather than ``OSError`` on purpose: a vendored Source's own
    ``except OSError`` retry loops must not swallow this and turn a boundary violation into a
    silent stall. A worker that tries the network is a bug in the fork, and it should end the read
    loudly.
    """


class ProcessBlocked(RuntimeError):
    """Raised in place of every call that could have started a child process. Same reasoning."""


# ── layer 1: the audit hook ──────────────────────────────────────────────────────────────────────
#
# Every one of these is raised by CPython from inside the implementation, so the event is the same
# whatever name the caller used to get there. `socket.__new__` is the load-bearing one: it fires in
# the C constructor, which is the single point every socket in the process must pass through.
_NETWORK_EVENTS = frozenset(
    {
        "socket.__new__",
        "socket.bind",
        "socket.connect",
        "socket.getaddrinfo",
        "socket.gethostbyname",
        "socket.gethostbyaddr",
        "socket.sendto",
    }
)

_PROCESS_EVENTS = frozenset(
    {
        "os.system",
        "os.exec",
        "os.fork",
        "os.forkpty",
        "os.posix_spawn",
        "os.spawn",
        "subprocess.Popen",
        # ⚠ Not raised by CPython 3.13 or 3.14 — measured, both of them — so this line is not the
        # defence against a subinterpreter; the import refusal and the blanked creation functions
        # are. It is here so that a CPython which starts raising it is caught the day it does.
        "cpython.PyInterpreterState_New",
    }
)

# ⚠ A subinterpreter is a second interpreter in this process **with no audit hooks of its own** and
# a pristine `socket`, so it walks straight through every layer here. Review created one and it
# fetched from the server. These are refused outright rather than pinned: nothing a Source does has
# any business creating an interpreter, so "not imported" is the correct steady state for all three.
_FORBIDDEN_IMPORTS = frozenset({"_interpreters", "_xxsubinterpreters", "concurrent.interpreters"})


def _make_audit_hook() -> Callable[[str, tuple[Any, ...]], None]:
    """Build the hook with its rules held in a **closure**, not in module globals.

    ⚠ Found by review: the first version read `_NETWORK_EVENTS` off the module, so job code could
    write `sandbox._NETWORK_EVENTS = frozenset()` — or reach the same dict through
    `_audit.__globals__` — and then walk `object.__subclasses__()` to a working socket. The server
    recorded the hit. Rules a caller can rewrite are not rules.

    `seal` installs the result and keeps no reference to it, so there is no module attribute to
    reach the installed function through either.
    """
    network = _NETWORK_EVENTS
    process = _PROCESS_EVENTS
    pinned = frozenset(_PINNED)
    forbidden = _FORBIDDEN_IMPORTS
    modules = sys.modules

    def hook(event: str, args: tuple[Any, ...]) -> None:
        if event in network:
            raise NetworkBlocked(
                f"the worker may not touch the network: the {event!r} audit event is refused. Every "
                "request a vendored Source makes travels back to the Source Runtime and is performed "
                "there."
            )
        if event in process:
            raise ProcessBlocked(
                f"the worker may not start a process or an interpreter: the {event!r} audit event is "
                "refused. Either would begin life with an unpatched interpreter."
            )
        if event == "import":
            name = args[0] if args else ""
            # ⚠ The unremovable half of the module pin. `sys.meta_path` is a plain list and can be
            # emptied; this cannot. A pinned module may only be imported while it is *already* in
            # `sys.modules` — that is the normal path, which never re-executes anything — so a
            # `del sys.modules[...]` followed by an import lands here instead of handing back a
            # pristine, unpatched module.
            if name in forbidden:
                raise ProcessBlocked(
                    f"{name!r} may not be imported: a subinterpreter starts with no audit hooks and an "
                    "unpatched socket."
                )
            if name in pinned and name not in modules:
                raise NetworkBlocked(
                    f"{name!r} is pinned and has been removed from sys.modules; a fresh copy would not "
                    "carry this worker's patches, so the import is refused."
                )

    return hook


# ── layer 2: pinned modules ──────────────────────────────────────────────────────────────────────

_PINNED: dict[str, type[RuntimeError]] = {
    "_socket": NetworkBlocked,
    "socket": NetworkBlocked,
    "os": ProcessBlocked,
    "posix": ProcessBlocked,
    "subprocess": ProcessBlocked,
    "_posixsubprocess": ProcessBlocked,
}


class _RefuseReimport:
    """Refuses a fresh copy of any module whose patched state the worker depends on.

    ``find_spec`` runs only for a module that is *not* in ``sys.modules``, so nothing in normal
    operation reaches it: this fires exactly when somebody has deleted one to get an unpatched one
    back, or has asked ``importlib`` to reload it.
    """

    def find_spec(self, fullname: str, path: Sequence[str] | None = None, target: object = None) -> None:
        if fullname in _FORBIDDEN_IMPORTS:
            raise ProcessBlocked(f"{fullname!r} may not be imported: a subinterpreter has no audit hooks.")
        failure = _PINNED.get(fullname)
        if failure is None:
            return None
        raise failure(
            f"{fullname!r} is pinned: this worker's copy is patched, and a fresh one would not be. "
            "Deleting it from sys.modules or reloading it is refused."
        )


# ── layer 3: blanked attributes ──────────────────────────────────────────────────────────────────

# ⚠ `SocketType` is `socket` under a second name and was the first escape review found. Every alias
# has to be listed, which is the weakness of this layer and the reason it is only the third one.
_SOCKET_MEMBERS = (
    "socket",
    "SocketType",
    "socketpair",
    "create_connection",
    "create_server",
    "fromfd",
    "fromshare",
    "getaddrinfo",
    "gethostbyname",
    "gethostbyname_ex",
    "gethostbyaddr",
    "getnameinfo",
    "getservbyname",
    "getservbyport",
)

_C_SOCKET_MEMBERS = (
    "socket",
    "SocketType",
    "socketpair",
    "dup",
    "getaddrinfo",
    "gethostbyname",
    "gethostbyname_ex",
    "gethostbyaddr",
    "getnameinfo",
)

_SUBPROCESS_MEMBERS = ("Popen", "run", "call", "check_call", "check_output", "getoutput", "getstatusoutput")

# ⚠ Applied to `os` **and** to `posix`. `os` re-exports `posix`, so patching only `os` leaves every
# one of these reachable under its original module — the second escape review found.
_PROCESS_MEMBERS = (
    "system",
    "popen",
    "fork",
    "forkpty",
    "posix_spawn",
    "posix_spawnp",
    "execv",
    "execve",
    "execvp",
    "execvpe",
    "execl",
    "execle",
    "execlp",
    "execlpe",
    "spawnv",
    "spawnve",
    "spawnvp",
    "spawnvpe",
    "spawnl",
    "spawnle",
    "spawnlp",
    "spawnlpe",
    # ⚠ `setsid` has no audit event and was not blanked, so a descendant could leave the process
    # group and outlive `kill(-pid)` — which is the runtime's last defence. Found by review.
    "setsid",
    "setpgid",
    "setpgrp",
)

# ⚠ The one hole the audit hook does not cover: `_posixsubprocess.fork_exec` raises no audit event,
# and `multiprocessing` calls it directly rather than through `subprocess`.
_C_SUBPROCESS_MEMBERS = ("fork_exec",)

# Whatever an interpreter module offers to make another interpreter with.
_INTERPRETER_MEMBERS = ("create", "new_config", "run_string", "exec", "call", "Interpreter")


def _refuse(what: str, failure: type[RuntimeError], why: str) -> Callable[..., NoReturn]:
    def blocked(*_args: Any, **_kwargs: Any) -> NoReturn:
        raise failure(f"the worker may not {why}: {what} is blocked.")

    blocked.__name__ = f"blocked_{what.replace('.', '_')}"
    return blocked


def _blank_out(module: object, members: tuple[str, ...], label: str, failure: type[RuntimeError], why: str) -> list[str]:
    """Replace each named member with a refusal. Idempotent, so a second call captures nothing."""
    blocked: list[str] = []
    for member in members:
        if not hasattr(module, member):
            continue
        if getattr(getattr(module, member), "__name__", "").startswith("blocked_"):
            continue
        setattr(module, member, _refuse(f"{label}.{member}", failure, why))
        blocked.append(f"{label}.{member}")
    return blocked


def seal() -> tuple[str, ...]:
    """Install all three layers, in the order they must go in. Returns what was closed.

    ⚠ **Call this after the event loop exists and before any job code is imported.** ``__main__``
    is the only caller and its header says why each half of that sentence matters.

    ⚠ The order *within* this function matters too, and only in one direction: the audit hook goes
    on **last**, because it refuses the import of a pinned module that is missing from
    ``sys.modules`` — and ``_posixsubprocess`` is imported here, by us, on the line above it.
    """
    network = "touch the network — every request travels back to the Source Runtime and is performed there"
    process = "start a process"

    blocked = _blank_out(socket, _SOCKET_MEMBERS, "socket", NetworkBlocked, network)
    blocked += _blank_out(_socket, _C_SOCKET_MEMBERS, "_socket", NetworkBlocked, network)
    blocked += _blank_out(subprocess, _SUBPROCESS_MEMBERS, "subprocess", ProcessBlocked, process)
    blocked += _blank_out(os, _PROCESS_MEMBERS, "os", ProcessBlocked, process)
    blocked += _blank_out(posix, _PROCESS_MEMBERS, "posix", ProcessBlocked, process)

    import _posixsubprocess

    blocked += _blank_out(_posixsubprocess, _C_SUBPROCESS_MEMBERS, "_posixsubprocess", ProcessBlocked, process)

    # If an interpreter module is somehow already loaded, take its constructors away as well. The
    # import refusal below is what keeps this from being the only thing standing in the way.
    for name in _FORBIDDEN_IMPORTS:
        module = sys.modules.get(name)
        if module is not None:
            blocked += _blank_out(module, _INTERPRETER_MEMBERS, name, ProcessBlocked, process)

    sys.meta_path.insert(0, _RefuseReimport())
    # ⚠ Installed last, and deliberately not kept: there is no `sandbox` attribute bound to the
    # running hook, so there is nothing to reach its closure or its globals through.
    sys.addaudithook(_make_audit_hook())

    return ("audit-hook", "pinned-modules", *blocked)
