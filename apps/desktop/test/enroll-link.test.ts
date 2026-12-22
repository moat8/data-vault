import { describe, expect, it } from "vitest";
import { parseEnrollLink } from "../src/main/enroll-link.js";

/**
 * The link the dashboard hands a Setup code back through. Anything else reaching the app's scheme is somebody else's link, and is nothing.
 */
describe("parseEnrollLink", () => {
  it("takes the code from the app's own link, with or without a trailing slash", () => {
    for (const url of ["moat8vault-dev://enroll?code=M8-4F2K-9QX7-K4TP", "moat8vault-dev://enroll/?code=M8-4F2K-9QX7-K4TP"]) {
      expect(parseEnrollLink(url, "moat8vault-dev"), url).toBe("M8-4F2K-9QX7-K4TP");
    }
  });

  it("ignores every other link", () => {
    for (const url of [
      "moat8vault://enroll?code=M8-4F2K-9QX7-K4TP", // the other Flavor's scheme
      "moat8vault-dev://other?code=M8-4F2K-9QX7-K4TP", // wrong host
      "moat8vault-dev://enroll/x?code=M8-4F2K-9QX7-K4TP", // wrong path
      "moat8vault-dev://enroll", // no code
      "moat8vault-dev://enroll?code=4F2K9QX7K4TP", // not the display form
      "moat8vault-dev://enroll?code=m8-4f2k-9qx7-k4tp", // lower case
      "moat8vault-dev://enroll?code=M8-4F2K-9QX7-K4TP&x=1", // extra param
      "moat8vault-dev://enroll?code=M8-4F2K-9QX7-K4TP&code=M8-AAAA-BBBB-CCCC",
      "moat8vault-dev://enroll?code=M8-4F2K-9QX7-K4TP#junk", // fragment
      "moat8vault-dev://user:password@enroll?code=M8-4F2K-9QX7-K4TP", // user-info
      "moat8vault-dev://enroll?code=M8-4F2K-9QX7-K4TP&&", // stray separators
      "file:///etc/passwd",
      "not a url",
    ]) {
      expect(parseEnrollLink(url, "moat8vault-dev"), url).toBeNull();
    }
  });
});
