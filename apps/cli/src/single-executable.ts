/**
 * Whether this process is the single-executable build rather than Node running a script — in which
 * case `process.execPath` is *our* binary, not Node's. Two things hang on the answer: the Background
 * service's unit re-invokes the binary alone (`service/host.ts`), and only a single executable ever
 * updates itself (`update/`), since replacing Node would be replacing somebody else's program.
 *
 * Synchronous and `import()`-free on purpose. Node documents that `import()` does not work in a
 * single executable built with `useCodeCache: true`, and a failed import reads as "not a single
 * executable" — a unit pointed at the wrong argv, and self-update silently off. The build sets
 * `useCodeCache: false` today (`scripts/binary.mjs`), so this is a guard against that flag coming
 * back rather than a live bug. `process.getBuiltinModule` exists from Node 20.16 / 22.3; before that
 * this answers `false`.
 */
export function runningAsSingleExecutable(): boolean {
  try {
    const sea = process.getBuiltinModule?.("node:sea") as { isSea?: () => boolean } | undefined;
    return sea?.isSea?.() === true;
  } catch {
    return false;
  }
}
