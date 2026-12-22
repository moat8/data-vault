import { afterEach, expect, it, vi } from "vitest";
import { cliCommand } from "../src/screens/client-install.js";

afterEach(() => vi.unstubAllEnvs());

it("uses the standard client by default", () => {
  vi.stubEnv("VITE_MOAT8_CLIENT_FLAVOR", "");
  expect(cliCommand()).toBe("moat8");
});

it("supports a dashboard built for development clients", () => {
  vi.stubEnv("VITE_MOAT8_CLIENT_FLAVOR", "dev");
  expect(cliCommand()).toBe("moat8-dev");
});
