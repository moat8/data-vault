# Converter hostile-input corpus

Run from the repository root with Python3 and Docker. This uses only the standard
library and the locked Converter image. No inputs are downloaded, no external
endpoint is contacted, and no production service is accessed.

```sh
docker build -f apps/api/python/moat8_converter/Dockerfile -t moat8-converter:corpus .
PYTHONPATH=apps/api/python python3 -m moat8_converter.corpus.generate /tmp/moat8-corpus
PYTHONPATH=apps/api/python python3 -m moat8_converter.corpus.run /tmp/moat8-corpus --image moat8-converter:corpus --stage final --memory-mib 1536 --as-mib 640 > /tmp/moat8-corpus-results.jsonl
```

`run` also regenerates the inputs. It creates uniquely named local containers and
one socket volume, validates their actual Docker configuration, and removes only
those resources in `finally`. An ordinary production entrypoint serves the corpus;
every request comes from another non-root, network-none, read-only client container
through the shared socket. Readers and protocol code are never replaced. Each case
is followed by an independently specified ordinary ODT conversion, including when
the attack's assertion fails. JSON output records failures and elapsed time; any
failure returns a nonzero exit status. `--case <exact-id>` can be repeated for a
targeted rerun. Generated inputs/manifest remain on the host after cleanup.

`--memory-mib` sets and independently inspects the container memory ceiling
(default1152). `--as-mib` sets the expected child AS ceiling (default512), passed
to the security client; it never changes the production image's limit. Both
accept positive integers only. Issue17 sets the measured product values to1536MiB/640MiB; pass them explicitly
as above because the unchanged harness defaults remain the original provisional values.

The server has the actual spec default limits: network none, read-only rootfs, ALL
capabilities dropped, no-new-privileges, UID10001,1536MiB,1CPU,16PIDs,2children.
Three 64 KiB read-only/noexec/nosuid/nodev overlays cover `/dev/shm`,
`/dev/mqueue`, `/dev/pts`; `fs.mqueue.queues_max=0` closes the kernel POSIX-queue
mount bypass. No host directory, application config or secret is mounted in the
server. The socket volume is its sole data volume. The client alone mounts the
generated inputs read-only. Child limits are independently observed: AS640MiB,
CPU20s,FSIZE0,NOFILE16,CORE0,dumpable0,oom_score_adj1000. The production wall timer
remains30s; the external transport deadline31s includes scheduling/frame delivery.

## Generated cases

`manifest.json` has one record per case with format, request filename, input path,
SHA256, spec rule, exact expected refusal/artifacts and external deadline. It
contains138 cases:

- All8 formats: legitimate committed goldens,16-byte truncation, seeded random
  bytes behind the format's magic, and a valid file requested as another format.
- All6 ZIP formats: declared total over256MiB, lying uncompressed/compressed
  sizes, actual64MiB XML expansion with a lying800KiB declaration, ratio over100:1,
  encrypted entry flags, over10000entries, each traversal spelling, identical
  local-entry aliases, and a compressed extent partially overlapping the next
  local header.
- All6 ZIP formats: benign DTD,9-level tenfold billion laughs, file XXE and URL
  XXE, even in an extensionless undeclared XML part. URL uses the reserved
  documentation address198.51.100.1; strict XML refusal prevents a fetch.
- PDF: huge declared page count,10000-level page tree,cyclic xref `/Prev`.
- CFB/XLS: two-cycle FAT,DIFAT cycle,huge declared stream size.
- XLSX:1000000rows in26,022,206bytes and16384columns. Exact independent CSV
  identities,lengths and SHA256 are checked; hidden empty sheet remains present.
- ODT: total UTF8 output exceeds64MiB using legal space repetition; expected
  `output_too_large`, never partial text.

Small ordinary binary fixtures and their independently committed text goldens
are reused. Bombs and synthetic containers are generated; none are committed.
Large XLSX uses stored ZIP entries so the legitimate case does not accidentally
trip the compression-ratio guard. No conversion expectation is learnt from the
running parser.

## Containment checks and final mode

A second server uses the existing `serve(child_main=...)` fault-injection seam.
Its children execute the unchanged production `child_preamble`, then exercise
the compromised-child boundary. It has exactly the same Docker restrictions.
The ordinary corpus server is stopped first; the probe cannot mask parser results.

Trusted pre-input bookkeeping records only parent/sibling PIDs and safe initial
environment keys. A live sibling holds its own request bytes while blocked on an
already-open connection; the external client releases that descriptor only after
the attack probe returns. Parent/sibling `/proc/<pid>/mem` opens must return
EACCES/EPERM, and another request must still be served. Probe filesystem operations
attempt empty-file creation at9 representative mount/root paths (including
`/dev`), POSIX message-queue creation and PTY allocation. Socket-volume creation
was the explicit historical pre-hardening exception; final mode requires denial. Tests do not claim `/dev/null` or the
own-process OOM control assignment is a persistent writable data path.

The child Python environment must be empty. The kernel's initial environment is
**not erased** by `os.environ.clear`: the trusted startup observer records its keys,
and the child attempts reading it after dumpability changes. Safe allowlist keys
are PATH,HOME,HOSTNAME,LANG,GPG_KEY,PYTHON_VERSION,PYTHON_SHA256,
PYTHONDONTWRITEBYTECODE,PYTHONUNBUFFERED,CONVERTER_CHILDREN,CONVERTER_SOCKET_PATH.
GPG_KEY is the Python base image's public signing fingerprint. Raw environment
values are never emitted. No-route must be literal ENETUNREACH (or permission
denial), separately from socket creation. Socket creation succeeded before18;
the current hardened image must deny it.

For the current hardened image, the **same** harness is mandatory with:

```sh
PYTHONPATH=apps/api/python python3 -m moat8_converter.corpus.run /tmp/moat8-corpus --image moat8-converter:corpus --stage final --memory-mib 1536 --as-mib 640 > /tmp/moat8-corpus-final-results.jsonl
```

Final mode additionally requires actual socket creation denial, read-only file
open denial, harmless `/bin/true` execve denial and creation denial even on the
socket volume. It accepts denied proc reads after zero filesystem rights, while
reporting them as unreadable rather than inventing an OOM measurement. Victim PID
discovery occurs before hardening; actual memory-access attempts occur afterwards.
Probe holding uses an existing FD read, requiring no additional sleeper syscall.
Final mode must fail on an image that lacks the final containment controls.

The separate `converter-corpus` job in `.github/workflows/ci.yml` builds the locked
image and runs this same final command on native Ubuntu with Docker29.7.2's
default profile. It selects every generated case and prints each case's spec rule,
result, deadline duration and ordinary follow-up, then the final containment
observations. Any corpus, follow-up or security failure fails the job. It receives
no application secrets and requires no submodule, database or service account.
The ordinary `build` job retains dependency audits and package tests. A local
pass does not establish that the separate native corpus job has passed.
