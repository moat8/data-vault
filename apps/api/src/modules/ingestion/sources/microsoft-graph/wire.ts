import { GraphIncompleteObject } from "./graph-errors.js";

/** **What both Outlook projections read the same way from the wire**. */

export interface WireAddress {
  emailAddress?: { name?: string | null; address?: string | null } | null;
}

export interface OutlookAddress {
  readonly name: string;
  readonly address: string;
}

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export const stringOrBlank = (value: unknown, field: string): string => {
  if (value === null || value === undefined) return "";
  if (typeof value !== "string") throw new GraphIncompleteObject(field);
  return value;
};

/** A person is an object with an `emailAddress` object; its `name` and `address` may be blank, nothing may be malformed. */
export function person(entry: unknown, field: string): OutlookAddress {
  if (!isObject(entry) || !isObject(entry.emailAddress)) throw new GraphIncompleteObject(field);
  return { name: stringOrBlank(entry.emailAddress.name, field), address: stringOrBlank(entry.emailAddress.address, field) };
}
