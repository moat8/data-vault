// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  STEP_UP_RESUME_KEY,
  clearStepUpResume,
  takeStepUpResume,
  writeStepUpResume,
} from "../src/session/step-up-resume.js";

/**
 * **Browser storage holds exactly one key, and it is gone after logout**.
 *
 * No auth material in browser storage was true by *accident* in the prototype: nobody happened to write anything. The
 * browser half proves the same thing about a real session. What both are guarding against is not a
 * malicious commit but an ordinary one: somebody caching a user object "so the sidebar does not
 * flicker".
 *
 * The DOM comes from a per-file pragma, not a second vitest project — see the note in the root
 * `vitest.config.ts`.
 */

const knowsEverything = () => true;

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});

afterEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});

describe("what this app writes", () => {
  it("writes one sessionStorage key and nothing else, anywhere", () => {
    writeStepUpResume({ path: "/devices/new", intent: "mint-setup-code" });

    expect(Object.keys(sessionStorage)).toEqual([STEP_UP_RESUME_KEY]);
    expect(Object.keys(localStorage)).toEqual([]);
  });

  it("stores a pathname and an intent, and no session material", () => {
    writeStepUpResume({ path: "/devices/new", intent: "mint-setup-code" });

    const stored = sessionStorage.getItem(STEP_UP_RESUME_KEY) ?? "";
    expect(JSON.parse(stored)).toEqual({ path: "/devices/new", intent: "mint-setup-code" });
  });
});

describe("the key is one-shot", () => {
  it("is deleted by the read that consumes it", () => {
    writeStepUpResume({ path: "/devices/new", intent: "mint-setup-code" });

    expect(takeStepUpResume(knowsEverything)).not.toBeNull();
    expect(sessionStorage.getItem(STEP_UP_RESUME_KEY)).toBeNull();
    expect(takeStepUpResume(knowsEverything)).toBeNull();
  });

  it("is deleted even when it fails validation", () => {
    // Order matters: read, delete, *then* validate. A value that survives its own rejection can be
    // retried by a later navigation, which is not what "one-shot" means.
    sessionStorage.setItem(STEP_UP_RESUME_KEY, JSON.stringify({ path: "//evil.example", intent: "mint-setup-code" }));

    expect(takeStepUpResume(knowsEverything)).toBeNull();
    expect(sessionStorage.getItem(STEP_UP_RESUME_KEY)).toBeNull();
  });
});

describe("logout", () => {
  it("removes the key without reading it", () => {
    writeStepUpResume({ path: "/devices/new", intent: "mint-setup-code" });

    clearStepUpResume();

    expect(Object.keys(sessionStorage)).toEqual([]);
  });
});
