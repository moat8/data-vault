import { IBKR_MONTH_KIND, type IbkrRaw } from "./raw.js";

/**
 * **Where an IBKR file lands**  — block C owns this file; the scaffold's version already
 * places files where the plan says, so blocks A and B can run reads end to end.
 *
 * ```
 * ibkr/<Connection name>__<account>/positions.md
 * ibkr/<Connection name>__<account>/account.md
 * ibkr/<Connection name>__<account>/<yyyy>/<yyyy-mm>.md
 * ```
 */

export const IBKR_CORPUS_SEGMENT = "ibkr";
const NAME_ID_SEPARATOR = "__";
const LEAF_EXTENSION = ".md";

export interface IbkrVaultPath {
  readonly segments: readonly string[];
  readonly kind: string;
}

export function ibkrVaultPath(raw: IbkrRaw): IbkrVaultPath {
  const folder = [IBKR_CORPUS_SEGMENT, `${raw.connectionName}${NAME_ID_SEPARATOR}${raw.account}`];
  if (raw.kind === IBKR_MONTH_KIND) {
    return { segments: [...folder, raw.month.slice(0, 4), `${raw.month}${LEAF_EXTENSION}`], kind: raw.kind };
  }
  // `positions.md` and `account.md`: the leaf carries the stable id, as the Exporter requires.
  return { segments: [...folder, `${raw.kind}${LEAF_EXTENSION}`], kind: raw.kind };
}
