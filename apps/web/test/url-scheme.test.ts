import { afterEach, expect, it, vi } from "vitest";
import { desktopLinkFor } from "../src/screens/client-install.js";

afterEach(() => vi.unstubAllEnvs());

it("uses the standard client by default", () => {
  vi.stubEnv("VITE_MOAT8_CLIENT_FLAVOR", "");
  expect(desktopLinkFor("setup code")).toBe("moat8vault://enroll?code=setup%20code");
});

it("supports a dashboard built for development clients", () => {
  vi.stubEnv("VITE_MOAT8_CLIENT_FLAVOR", "dev");
  expect(desktopLinkFor("setup code")).toBe("moat8vault-dev://enroll?code=setup%20code");
});
