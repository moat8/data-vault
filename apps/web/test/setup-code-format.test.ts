import { describe, expect, it } from "vitest";
import { setupCodeDisplay } from "../src/dashboard/setup-code-format.js";

/** A code typed into the web on its way to the app: the display form the app accepts, or nothing. */
describe("setupCodeDisplay", () => {
  it.each([
    ["M8-HFSS-HKQE-SXD4", "M8-HFSS-HKQE-SXD4"],
    [" m8 hfss hkqe sxd4 \n", "M8-HFSS-HKQE-SXD4"],
    ["HFSSHKQESXD4", "M8-HFSS-HKQE-SXD4"],
    ["hfss-hkqe-sxd4", "M8-HFSS-HKQE-SXD4"],
    // `M` and `8` are in the alphabet: twelve characters starting `M8` are a code, not a prefix.
    ["M8HFSSHKQESX", "M8-M8HF-SSHK-QESX"],
  ])("reads %j as %s", (typed, display) => {
    expect(setupCodeDisplay(typed)).toBe(display);
  });

  it.each(["", "hello", "M8-HFSS-HKQE", "M8-HFSS-HKQE-SXD4-EXTRA", "M8-HFS0-HKQE-SXD4", "M8-HFSI-HKQE-SXD4"])(
    "refuses %j",
    (typed) => {
      expect(setupCodeDisplay(typed)).toBeNull();
    },
  );
});
