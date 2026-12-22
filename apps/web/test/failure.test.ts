import { apiErrorCodeSchema, connectionRefusalReasonSchema, DASHBOARD_API_BASE_PATH } from "@moat8/contract";
import { describe, expect, it } from "vitest";
import { ApiFailure, ContractViolation, NetworkFailure } from "../src/api/api-failure.js";
import { copy } from "../src/copy.js";
import { presentFailure } from "../src/errors/failure.js";

/**
 * And its long list of things that never appear.**.
 *
 * The retry rule is the sharp one: retrying is only offered where it **differs from repeating**.
 * A `4xx` is the server having already said no, and a *Try again* on it is theatre.
 */

describe("one action at most, and only where retrying differs from repeating [spec §11.3]", () => {
  it("offers a retry on a 5xx", () => {
    expect(presentFailure(new ApiFailure({ status: 503, error: "internal_error" })).canRetry).toBe(true);
  });

  it("offers a retry when the request never reached a server", () => {
    expect(presentFailure(new NetworkFailure()).canRetry).toBe(true);
  });

  it("offers no retry on any 4xx", () => {
    for (const status of [400, 403, 404, 405, 409, 422, 429]) {
      const presentation = presentFailure(new ApiFailure({ status, error: "request_failed" }));
      expect(presentation.canRetry, `retry offered on ${status}`).toBe(false);
    }
  });

  it("offers a retry on a contract mismatch, because the next request may reach a different build", () => {
    // `query-client.ts` refuses to retry this *automatically* — three immediate attempts against the
    // same build cannot differ. A person pressing a button ten seconds into a rolling deploy can.
    expect(presentFailure(new ContractViolation(`${DASHBOARD_API_BASE_PATH}/connections`, new Error("shape"))).canRetry).toBe(true);
  });

  it("offers nothing at all for a thrown value that is not a wire failure", () => {
    expect(presentFailure(new Error("a bug in a component"))).toEqual({
      sentence: copy.failure.unknownClient,
      canRetry: false,
    });
  });
});

describe("the SPA writes the sentence [spec §11.2]", () => {
  it("maps the closed union to its own copy", () => {
    for (const code of apiErrorCodeSchema.options) {
      const presentation = presentFailure(new ApiFailure({ status: 400, error: code }));
      expect(presentation.sentence).toBe(copy.failure.sentence(code));
    }
  });

  it("never renders the Error's own message, which is the development console's", () => {
    // `ApiFailure` carries no server `message` at all, by design — what it does carry is an
    // `Error.message` holding the code and the status for a stack trace. Neither reaches a person.
    const failure = new ApiFailure({ status: 500, error: "internal_error" });
    expect(failure.message).toContain("internal_error");
    expect(presentFailure(failure).sentence).not.toBe(failure.message);
    expect(presentFailure(failure).sentence).not.toContain(failure.message);
  });
});

/**
 * **`details.reason` is read through the contract's own union, or not at all**.
 *
 * A `409` from the connect path carries a domain fact in `details.reason` while `error` stays
 * `request_failed`, because the envelope's `error` union is the *transport's* vocabulary. So the
 * SPA needs one declared reader for it, and `refusalReason()` is the sibling of `stepUpDetails()`. both exist so that a key of `details` arrives **typed, through a schema, once**.
 */
describe("refusalReason() [connect path §5]", () => {
  it("reads every member of the closed union off a 409", () => {
    for (const reason of connectionRefusalReasonSchema.options) {
      const failure = new ApiFailure({ status: 409, error: "request_failed", details: { reason } });
      expect(failure.refusalReason()).toBe(reason);
    }
  });

  it("answers null for a refusal whose reason this build does not know", () => {
    // A newer server growing a fourth member must reach the generic sentence, not a screen that
    // branches on a string it cannot map. The union is the vocabulary; anything else is not one.
    const failure = new ApiFailure({ status: 409, error: "request_failed", details: { reason: "solar_flare" } });
    expect(failure.refusalReason()).toBeNull();
  });

  it("answers null when there is no reason at all", () => {
    expect(new ApiFailure({ status: 409, error: "request_failed" }).refusalReason()).toBeNull();
  });

  it("answers null for a status that is not a refusal", () => {
    // The status is the branch, exactly as `stepUpDetails()` branches on `error`. A `404` that
    // happened to carry a `reason` key is not a Connection refusing an operation.
    const failure = new ApiFailure({
      status: 404,
      error: "not_found",
      details: { reason: "invalid_transition" },
    });
    expect(failure.refusalReason()).toBeNull();
  });
});

/**
 * Because no component decides what a failure says.
 */
describe("never shown [spec §11.5]", () => {
  const failures: ReadonlyArray<readonly [string, unknown]> = [
    ["a 5xx", new ApiFailure({ status: 503, error: "internal_error" })],
    ["a 4xx", new ApiFailure({ status: 403, error: "forbidden" })],
    [
      "a refusal carrying details",
      new ApiFailure({
        status: 404,
        error: "not_found",
        details: { connection_id: "b2f1e1a4-0000-4000-8000-000000000001", attempts: 7 },
      }),
    ],
    ["offline", new NetworkFailure()],
    ["a contract mismatch", new ContractViolation(`${DASHBOARD_API_BASE_PATH}/connections`, new Error("shape"))],
  ];

  it("prints no status, code, id or raw details for any failure", () => {
    for (const [what, failure] of failures) {
      const { sentence } = presentFailure(failure);

      expect(sentence, what).not.toMatch(/\b[45]\d{2}\b/);
      expect(sentence, what).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
      for (const code of apiErrorCodeSchema.options) expect(sentence, what).not.toContain(code);
      expect(sentence, what).not.toContain("attempts");
    }
  });

  it("never offers a dead end dressed as a door", () => {
    for (const [, failure] of failures) {
      expect(presentFailure(failure).sentence).not.toMatch(/support|contact us|help ?desk/i);
    }
  });
});
