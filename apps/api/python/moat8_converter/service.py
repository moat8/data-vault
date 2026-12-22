"""Parent accepts/forks and validates bounded answers; only children see requests."""
import ctypes
import codecs
import encodings
import os
import mmap
import pkgutil
import resource
import selectors
import signal
import socket
import struct
import time
from collections.abc import Generator
from dataclasses import dataclass
import xml.dom.expatbuilder

# All entrypoints, including the real-fork test seam, share this pre-input warmup.
import pypdfium2, mammoth, markdownify, pptx, openpyxl, xlrd, python_calamine, defusedxml, olefile

from . import books, documents
from .protocol import FORMATS, FRAME_LIMIT, Refused, validate_answer_view, encode_answer, read_request, refusal
from .sniff import sniff
from .hardening import restrict_child

# xlrd supports arbitrary installed BIFF codepages; Expat's unknown-encoding
# handler uses the same codec registry. Warm the finite installed charset
# inventory, not a guessed shortlist that would reject previously valid files.
for encoding in pkgutil.iter_modules(encodings.__path__):
    try:
        codecs.lookup(encoding.name)
    except LookupError:  # helpers and platform-specific codecs are not codecs here.
        pass


def undumpable():
    if ctypes.CDLL(None, use_errno=True).prctl(4, 0, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), 'PR_SET_DUMPABLE')


def child_preamble(connection, pipe):
    keep = {connection.fileno(), pipe}
    for descriptor in os.listdir('/proc/self/fd'):
        fd = int(descriptor)
        if fd not in keep:
            try:
                os.close(fd)
            except OSError:
                pass
    for limit, value in ((resource.RLIMIT_AS, 640 * 1024 * 1024), (resource.RLIMIT_CPU, 20), (resource.RLIMIT_FSIZE, 0), (resource.RLIMIT_NOFILE, 16), (resource.RLIMIT_CORE, 0)):
        resource.setrlimit(limit, (value, value))
    # An inherited dumpable=0 makes proc files root-owned even for uid 10001.
    # No input exists yet; restore ownership only for this pre-input assignment.
    if ctypes.CDLL(None, use_errno=True).prctl(4, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), 'PR_SET_DUMPABLE')
    try:
        with open('/proc/self/oom_score_adj', 'w') as target:
            target.write('1000')
    finally:
        undumpable()
    os.environ.clear()
    restrict_child()


def child(connection, pipe, reader=None):
    wrote_metadata = False
    def metadata(code, size):
        nonlocal wrote_metadata
        os.write(pipe, struct.pack('>BI', code, size))
        wrote_metadata = True
    try:
        child_preamble(connection, pipe)
        try:
            format, body = read_request(connection, metadata)
        except ValueError:
            os._exit(2)  # Invalid request / health probe: close without an answer.
        finally:
            connection.close()
        sniff(body, 'pdf' if format == 'pdf_ocr_probe' else format)
        reader = reader or (books if format in ('xlsx', 'xls', 'ods') else documents)
        answer = encode_answer(reader.convert(format, body))
    except Refused as error:
        answer = refusal(error.reason)
    except BaseException:
        answer = refusal('crashed')
    if not wrote_metadata:
        metadata(0, 0)
    view = memoryview(answer)
    while view:
        view = view[os.write(pipe, view):]


def answer_buffer():
    # The extra byte lets readv detect an over-cap answer without ever allocating a heap chunk.
    data = mmap.mmap(-1, FRAME_LIMIT + 6, flags=mmap.MAP_PRIVATE)
    try:
        data.madvise(mmap.MADV_DONTFORK)
    except BaseException:
        data.close()
        raise
    return data


@dataclass
class Job:
    pid: int
    connection: socket.socket
    pipe: int
    started: float
    data: mmap.mmap
    used: int = 0
    validation: Generator[None, None, str] | None = None
    eof: bool = False
    status: int | None = None
    rss: int = 0
    forced: str | None = None
    outgoing: memoryview | None = None

    def close_answer(self):
        if self.validation is not None:
            self.validation.close()
            self.validation = None
        if self.outgoing is not None:
            self.outgoing.release()
            self.outgoing = None
        self.data.close()


def serve(path, children=2, wall_seconds=30, child_main=child):
    # child_main is the fork boundary used by the supervisor fault-injection suite.
    if children < 1:
        raise ValueError('CONVERTER_CHILDREN must be positive')
    undumpable()
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    listener = socket.socket(socket.AF_UNIX)
    listener.bind(path)
    os.chmod(path, 0o666)
    listener.listen(128)
    listener.setblocking(False)
    selector = selectors.DefaultSelector()
    jobs = {}
    listening = False
    try:
        while True:
            if len(jobs) < children and not listening:
                selector.register(listener, selectors.EVENT_READ, None)
                listening = True
            elif len(jobs) >= children and listening:
                selector.unregister(listener)
                listening = False
            validating = any(job.validation is not None for job in jobs.values())
            for key, _ in selector.select(0 if validating else 0.02):
                if key.fileobj is listener:
                    connection, _ = listener.accept()
                    read_pipe, write_pipe = os.pipe()
                    data = answer_buffer()
                    started = time.monotonic()
                    pid = os.fork()
                    if pid == 0:
                        try:
                            child_main(connection, write_pipe)
                            os._exit(0)
                        except BaseException:
                            os._exit(1)
                    os.close(write_pipe)
                    os.set_blocking(read_pipe, False)
                    job = Job(pid, connection, read_pipe, started, data)
                    jobs[pid] = job
                    selector.register(read_pipe, selectors.EVENT_READ, job)
                else:
                    job = key.data
                    if key.fileobj == job.pipe:
                        start = 5 if job.forced else job.used
                        with memoryview(job.data) as view:
                            count = os.readv(job.pipe, [view[start:min(start + 65536, len(view))]])
                        if count:
                            if not job.forced:
                                job.used += count
                            if job.used > FRAME_LIMIT + 5:
                                job.forced = 'output_too_large'
                        else:
                            selector.unregister(job.pipe)
                            os.close(job.pipe)
                            job.eof = True
                    else:
                        try:
                            count = job.connection.send(job.outgoing)
                            previous = job.outgoing
                            job.outgoing = previous[count:]
                            previous.release()
                        except BlockingIOError:
                            pass
                        except (BrokenPipeError, ConnectionResetError):
                            job.outgoing.release()
                            job.outgoing = memoryview(b'')
            for pid, job in list(jobs.items()):
                if job.status is None:
                    if time.monotonic() - job.started >= wall_seconds and not job.forced:
                        job.forced = 'timeout'
                    if job.forced:
                        try:
                            os.kill(pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                    reaped, status, usage = os.wait4(pid, os.WNOHANG)
                    if reaped:
                        job.status, job.rss = status, usage.ru_maxrss
                if job.status is not None and job.eof and job.outgoing is None:
                    invalid_request = os.WIFEXITED(job.status) and os.WEXITSTATUS(job.status) == 2
                    outcome = job.forced
                    if outcome is None and os.WIFSIGNALED(job.status):
                        outcome = 'timeout' if os.WTERMSIG(job.status) == signal.SIGXCPU else 'crashed'
                    if outcome is None and os.WIFEXITED(job.status) and os.WEXITSTATUS(job.status) != 0 and not invalid_request:
                        outcome = 'crashed'
                    if outcome is None and not invalid_request:
                        if job.validation is None:
                            job.validation = validate_answer_view(memoryview(job.data)[5:job.used])
                        try:
                            next(job.validation)  # At most 64 KiB of UTF-8 before yielding to timers/other jobs.
                            continue
                        except StopIteration as result:
                            outcome = result.value
                            job.validation = None
                        except ValueError:
                            outcome = 'crashed'
                            job.validation = None
                    code, size = struct.unpack_from('>BI', job.data) if job.used >= 5 else (0, 0)
                    if invalid_request:
                        answer = memoryview(b'')
                    elif outcome == 'converted':
                        answer = memoryview(job.data)[5:job.used]
                    else:
                        answer = memoryview(refusal(outcome))
                    if outcome is not None:
                        print(f'format={FORMATS.get(code, "unknown")} bytes={size} outcome={outcome} ms={int((time.monotonic()-job.started)*1000)} peak_rss_kib={job.rss}', flush=True)
                    job.connection.setblocking(False)
                    job.outgoing = answer
                    selector.register(job.connection, selectors.EVENT_WRITE, job)
                if job.outgoing is not None and (not job.outgoing or time.monotonic() - job.started > 120):
                    selector.unregister(job.connection)
                    job.connection.close()
                    job.close_answer()
                    del jobs[pid]
    finally:
        for job in jobs.values():
            if job.status is None:
                os.kill(job.pid, signal.SIGKILL)
                os.waitpid(job.pid, 0)
            job.connection.close()
            job.close_answer()
            if not job.eof:
                os.close(job.pipe)
        selector.close()
        listener.close()


def main():
    serve(os.environ.get('CONVERTER_SOCKET_PATH', '/run/moat8-converter/converter.sock'), int(os.environ.get('CONVERTER_CHILDREN', '2')))
