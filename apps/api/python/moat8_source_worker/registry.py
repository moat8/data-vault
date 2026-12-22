"""What a job names, and what the worker does with the name.

**Nothing about the channel assumes a particular Source**. The job carries a name, the
registry turns it into a factory, and the wire never learns anything about the provider behind it.
If the channel had to know what a Source was, it could not be tested without one.

**A name, never a module path.** The job arrives from our own runtime, but a field that says *which
Python to import* is an arbitrary-code-execution shape, and a registry is the same amount of work.
``sources/vendored.py`` adds the fork's Source classes here under the same rule.

The two-method run object mirrors the vendor exactly: their cursor is an in-memory object passed *in* as a call parameter
and read *out* after the generator is exhausted, so a factory that returned a bare async generator
would have nowhere to put the answer.

⚠ **A factory takes two arguments, not one**. The job is what crossed the wire; the
services are what this process can *do* — today, exactly one thing: build an HTTP client whose every
call travels back to the Source Runtime. It is a second parameter rather than a field on
``JobRequest`` because ``JobRequest`` is the wire's shape and nothing else, and a capability smuggled
into it would be a capability the runtime looks like it sent.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, AsyncIterator, Callable, Protocol

from .outcomes import NamedFailure

__all__ = ["JobRequest", "SourceRun", "SourceFactory", "WorkerServices", "register", "resolve", "registered_names"]


@dataclass(frozen=True)
class JobRequest:
    """One read. A Source, its config, a cursor and the ids a person picked.

    ⚠⚠ **No token,, and the absence is the design**. The job
    used to carry one, which meant the worker held a bearer from the moment it started whether or not
    the Source it was about to run ever authenticated anything. A token is now *asked for* —
    ``WorkerServices.auth()`` below — so the only way into this process is a question the Runtime
    answers, and the same door carries the ``force_refresh()`` a 401 provokes.

    Empty is *everything* — the vendor's own
    whole-grant walk — never a filter that happens to match nothing. What a Source does with it is
    the Source's own row in ``VENDORED_SOURCES``: an adapter turns each id into the vendor's
    ``NodeSelectionData``, and a row with none ignores this field exactly as an empty list does.

    ``experimental``: the read is an experimental
    Source's, and the process caps itself harder before running it (``__main__.cap_experimental``).
    """

    source: str
    config: Any
    cursor: Any
    selection: list[str]
    experimental: bool = False
    deferred_files: bool = False


class WorkerServices(Protocol):
    """What this process can do for a Source: reach the Runtime, and ask it two kinds of question.

    ⚠ The returns are deliberately untyped here. The client is ``vendor_client.ChannelHttpClient``,
    which imports ``httpx`` — and ``httpx`` arrives with the fork, not with this package. Naming the
    type here would make every worker pay for a dependency only a vendored Source needs.
    """

    def http_client(self, *, runtime_signed: bool = False) -> Any:
        """A fresh HTTP client for this read. Every call it makes crosses back to the Runtime."""
        ...

    def auth(self) -> Any:
        """This read's token provider — ``token.ChannelTokenProvider``.

        ⚠ **One per read, not one per call.** It is the object a Source is constructed with and
        holds for its whole life, and a second instance would be a second thing the runtime is
        answering questions from with no way to tell them apart.
        """
        ...

    def failures(self) -> Any:
        """What the boundary saw and the Source never surfaced — ``failures.FailureLedger``.

        ⚠ **Reached from here and never from a Source.** A vendored Source is constructed with a
        client, a token provider, a logger and a config; the services object is not among them, so
        the one door onto this ledger belongs to ``sources/*.py`` and to ``run.run_one_job``.
        """
        ...


class SourceRun(Protocol):
    """One Source, constructed for one job."""

    def entities(self) -> AsyncIterator[Any]:
        """The whole entity dump, in order. Raise ``NamedFailure`` to end the read with an outcome."""
        ...

    def cursor_out(self) -> Any:
        """The cursor after the generator is exhausted. ``None`` when the Source keeps none."""
        ...


SourceFactory = Callable[[JobRequest, WorkerServices], SourceRun]

_SOURCES: dict[str, SourceFactory] = {}


def register(name: str, factory: SourceFactory) -> None:
    if name in _SOURCES:
        raise ValueError(f"a Source named {name!r} is already registered")
    _SOURCES[name] = factory


def registered_names() -> tuple[str, ...]:
    return tuple(sorted(_SOURCES))


def resolve(name: str) -> SourceFactory:
    factory = _SOURCES.get(name)
    if factory is None:
        raise NamedFailure(
            "fatal",
            f"the worker has no Source named {name!r}; it knows {', '.join(registered_names()) or 'none'}",
        )
    return factory
