import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { EmptyState } from "../src/renderer/vaults/EmptyState.js";

afterEach(() => vi.unstubAllGlobals());

describe("first-run setup guidance", () => {
  it("explains that this computer needs its own code without calling Windows a Mac", () => {
    vi.stubGlobal("window", { moat8: { platform: "win32" } });
    const html = renderToStaticMarkup(
      <EmptyState serverConfigurable onConnect={() => {}} onHaveCode={() => {}} onSettings={() => {}} settingsButton={null} />,
    );
    expect(html).toContain("Each computer needs its own setup code.");
    expect(html).toContain("Codes are single-use and short-lived.");
    expect(html).toContain("Connect Vault opens your browser");
    expect(html).toContain('id="change-server-empty" class="link"');
    expect(html).not.toContain("onboarding-server-url");
    expect(html).not.toContain("Mac");
  });
});
