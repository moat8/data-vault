/**
 * **An enumeration that survives its own per-object failure — carried by the compiler, not by a
 * document**.
 *
 * ## The failure this type exists to make unwritable
 *
 * `SourceRuntime.#enumerateOnce` drives the iteration by hand so that a throw from `next()` can be
 * classified and — for `itemGone` and `forbidden` — the iterator asked for the *next* value: *"the
 * runtime offers continuation; the Extractor decides whether it has any."* **A bare `async
 * function*` can never take that offer, because a generator that throws is finished.** So an
 * Extractor written the obvious way turns the first per-object failure into the end of the
 * enumeration, and every object after it is one the read never saw.
 *
 * The runtime's safety net catches the consequence — `answeredSinceThrowing` is `false`, the pass
 * ends `truncated`, `#coverage` refuses `full-connection` and reconciliation deletes nothing
 * [`source-runtime.ts`, `EnumerationEnding`] — so the corpus is safe. What is *not* safe is the
 * Source: a Drive whose crawl trips over one `404` per read is a Connection whose enumeration is
 * **always** truncated, which means it can never earn the deletion permit and a file the person
 * deleted at the provider stays on their disk forever. That is the failure landing on the user
 * because it did not land on the author.
 *
 * ## Why a brand rather than a helper, a boot probe or a test
 *
 * A shared helper enforces nothing — a plugin declines by not calling it, which is why this is a
 * brand the compiler checks rather than a function an author is trusted to reach for. A boot probe
 * needs a fake session and a fake context at boot, which `source-registry.ts` refuses on principle,
 * and it *blesses* the subtly wrong case: a hand-written pass-through iterator forwarding `next()` to a
 * dead generator passes a `Symbol.toStringTag` test and is not resumable. A registry-driven test
 * needs a per-plugin fixture list, which is the hand-written loop the audit already calls out.
 *
 * The brand catches the one thing the others miss: **every plugin that does not call the helper, at
 * the author's desk, before anything runs.** `resumable` is the only expression whose type is
 * `Resumable<T>`, so declaring `enumerate` is declaring that this function was called.
 *
 * ## Where the brand goes, and where it deliberately does not
 *
 * On `Extractor.enumerate`, and **not** on a census. A census is a page walk with no per-object call, so a
 * page failure is read-wide by construction and *presence is completeness*. A *resumable* census would journal the failed page as a skip, resume, end on its own
 * terms over a corpus with a hole in it, and hand `deleteAbsentFromConnection` a kept set missing
 * every object on that page — the one direction in this design where failure flips from *refuses to
 * delete* to *deletes wrongly*.
 *
 * ## The limit, stated rather than pretended
 *
 * A deliberate `iterable as Resumable<T>` compiles; TypeScript's assertion rule only needs overlap
 * and a phantom brand does not stop a two-step lie — the same honesty `provider-object-id.ts` and
 * `source-credential.ts` write about their own brands. What the structure buys is that there is
 * **no accident**: no default, no convenience overload, no second constructor. A cast is a
 * reviewable line in a diff rather than an oversight.
 */

declare const RESUMABLE: unique symbol;

/**
 * An `AsyncIterable` that **can be asked again after it has thrown** — the iterator the runtime's
 * continuation contract has always asked for, now spelled in a type. Constructed only by
 * `resumable` below.
 */
export type Resumable<T> = AsyncIterable<T> & { readonly [RESUMABLE]: true };

/**
 * **One step of an enumeration: a thing that was read, or a thing that was stepped over.**
 *
 * The skip carries the *error*, not an outcome, because classifying is the plugin's `errorClassifier`
 * slot's job and the runtime's skip list wants the real thing — the runtime unwraps an
 * `ObjectReadFailure`, classifies what was inside it, and decides there and not in the plugin what
 * the failure costs.
 */
export type Step<T> =
  | { readonly kind: "entity"; readonly entity: T }
  | { readonly kind: "skip"; readonly error: unknown };

/**
 * **The one door.** An Extractor writes a generator that *yields* its per-object failures instead of
 * throwing them, and hands it here; what comes back is the branded iterator `Extractor.enumerate`
 * requires.
 *
 * The adapter is four lines and the whole mechanism is in them: a generator that yields a `skip` is
 * **suspended**, not finished, so throwing on its behalf from a separate iterator gives the runtime
 * the error it must classify *and* leaves the crawl standing exactly where it was — the runtime's
 * next `next()` resumes it at the following object.
 *
 * The alternative an author reaches for first — swallowing the failure inside the crawl — would keep
 * the read going and tell the runtime nothing, so a `forbidden` object would stop downgrading
 * coverage and the skip list would lose the entry an operator searches for. Throwing from something
 * that can be asked again keeps both.
 *
 * One file to read to know what the obligation means, and one cast,
 * in it.
 */
export function resumable<T>(steps: AsyncGenerator<Step<T>, void>): Resumable<T> {
  const iterator: AsyncIterableIterator<T> = {
    [Symbol.asyncIterator](): AsyncIterableIterator<T> {
      return this;
    },
    async next(): Promise<IteratorResult<T>> {
      const step = await steps.next();
      if (step.done === true) return { done: true, value: undefined };
      if (step.value.kind === "skip") throw step.value.error;
      return { done: false, value: step.value.entity };
    },
    async return(): Promise<IteratorResult<T>> {
      await steps.return();
      return { done: true, value: undefined };
    },
  };
  // The one cast in the mechanism, and the reason the helper is compulsory rather than available:
  // the brand is phantom, so nothing at runtime distinguishes this object from any other iterator,
  // and the property being bought is that an author *came through here*. It needs the
  // two-step form because the brand is a property no value can have, which is exactly the thing that
  // makes writing this line anywhere else a decision somebody made on purpose.
  return iterator as unknown as Resumable<T>;
}
