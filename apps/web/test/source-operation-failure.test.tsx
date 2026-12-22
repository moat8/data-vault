// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ApiFailure } from "../src/api/api-failure.js";
import { ScreenFailure } from "../src/ui/Failure.js";

afterEach(cleanup);

it("shows the owner a safe calendar restart instruction without offering a refused-request retry", () => {
  render(<ScreenFailure error={new ApiFailure({status: 409, error: "provider_sync_token_expired"})} onRetry={vi.fn()} />);
  expect(screen.getByRole("alert").textContent).toBe("The application needs to restart its calendar synchronization.");
  expect(screen.queryByRole("button")).toBeNull();
});
