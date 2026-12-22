import { describe as vitestDescribe, it as vitestIt } from "vitest";

/**
 * **A long `*.suite.ts` runs as several `*-part-N.test.ts` files, each registering its share of the
 * tests**. As one file it was the whole run's wall clock: vitest runs files in parallel and
 * the tests within a file one after another. Each part boots its own app, so no test leans on another
 * part's state. A part file is `selectPart(n, of)` followed by `await import("./<name>.suite.js")`.
 *
 * A small `describe` goes to one part whole (vitest refuses an empty one); `splitDescribe` and the
 * tests outside any nested block are dealt out one by one. An `it.each` table stays whole.
 */
let part = 0;
let parts = 1;
let ordinal = 0;
let wholeBlock = false;

export function selectPart(index: number, of: number): void {
  part = index;
  parts = of;
}

const mine = (): boolean => ordinal++ % parts === part;

type Register = (...args: unknown[]) => void;

export const it = Object.assign(
  (...args: unknown[]): void => {
    if (wholeBlock || mine()) (vitestIt as unknown as Register)(...args);
  },
  {
    each:
      (table: unknown) =>
      (...args: unknown[]): void => {
        if (wholeBlock || mine()) (vitestIt.each as unknown as (rows: unknown) => Register)(table)(...args);
      },
  },
) as unknown as typeof vitestIt;

export const describe = ((name: string, body: () => void): void => {
  if (!mine()) return;
  vitestDescribe(name, () => {
    wholeBlock = true;
    try {
      body();
    } finally {
      wholeBlock = false;
    }
  });
}) as unknown as typeof vitestDescribe;

export const splitDescribe = vitestDescribe;
