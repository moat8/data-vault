// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { ALL_CONNECTIONS, CLI_INSTALL_PATH, type MintSetupCodeResponseWire } from "@moat8/contract";
import { copy } from "../src/copy.js";
import { DESKTOP_DOWNLOAD_URL, WINDOWS_DOWNLOAD_URL } from "../src/download.js";
import { ClientInstall, useInstallChoice } from "../src/screens/client-install.js";
import { MintedCodePanels } from "../src/screens/setup-code.js";

/**
 * **One platform's instructions at a time, and the same choice picks how the code is used.**
 */

const MINTED: MintSetupCodeResponseWire = {
  code: "M8-4F2K-9QX7-K4TP",
  expires_at: "2099-01-01T00:00:00.000Z",
  sources: ALL_CONNECTIONS,
};

function Harness() {
  const [choice, setChoice] = useInstallChoice();
  return (
    <>
      <ClientInstall choice={choice} onChange={setChoice} />
      <MintedCodePanels minted={MINTED} method={choice.method} />
    </>
  );
}

function renderAs(userAgent: string) {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
  render(<Harness />);
}

const tabs = () => screen.getByRole("tablist", { name: copy.install.installOn });
const chosen = () => screen.getByRole("tab", { selected: true }).textContent;
const choose = (label: string) => fireEvent.click(screen.getByRole("tab", { name: label }));
const installLine = `curl -fsSL ${window.location.origin}${CLI_INSTALL_PATH} | sh`;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("installing on a computer", () => {
  it("defaults to the macOS desktop app, and the code is pasted rather than run", () => {
    renderAs("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36");

    expect(chosen()).toBe(copy.install.tab.desktop);
    expect(screen.getByRole("link", { name: copy.install.download }).getAttribute("href")).toBe(DESKTOP_DOWNLOAD_URL);
    expect(screen.queryByText(installLine)).toBeNull();

    expect(screen.getByText(copy.deviceNew.desktopSteps)).toBeTruthy();
    expect(screen.getByText(MINTED.code)).toBeTruthy();
    expect(screen.queryByText(/enroll/)).toBeNull();
  });

  it("defaults to Windows on Windows and opens the desktop app with the setup code", () => {
    renderAs("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36");

    expect(chosen()).toBe(copy.install.tab.windows);
    expect(screen.getByRole("link", { name: copy.install.downloadWindows }).getAttribute("href")).toBe(WINDOWS_DOWNLOAD_URL);
    expect(screen.getByRole("link", { name: copy.deviceNew.openInApp }).getAttribute("href")).toBe(`moat8vault://enroll?code=${MINTED.code}`);
    expect(screen.getByText(copy.deviceNew.desktopSteps)).toBeTruthy();
    expect(screen.queryByText(installLine)).toBeNull();

    choose(copy.install.tab.desktop);
    expect(screen.getByRole("link", { name: copy.install.download }).getAttribute("href")).toBe(DESKTOP_DOWNLOAD_URL);
    choose(copy.install.tab.windows);
    expect(screen.getByRole("link", { name: copy.install.downloadWindows }).getAttribute("href")).toBe(WINDOWS_DOWNLOAD_URL);
  });

  it("the desktop code opens the app, and the code stays on the page to paste", () => {
    renderAs("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36");

    const open = screen.getByRole("link", { name: copy.deviceNew.openInApp });
    expect(open.getAttribute("href")).toBe(`moat8vault://enroll?code=${MINTED.code}`);
    // An app without the scheme (an older install) opens nothing: the paste path is still all here.
    expect(screen.getByText(MINTED.code)).toBeTruthy();
    expect(screen.getByRole("button", { name: copy.deviceNew.copyCode })).toBeTruthy();
  });

  it("defaults to the command line on Linux, which has no desktop app", () => {
    renderAs("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36");

    expect(chosen()).toBe(copy.install.tab.cli);
    expect(screen.getByText(installLine)).toBeTruthy();
    expect(screen.getByText(copy.install.cliHint)).toBeTruthy();
  });

  it("is one row of three tabs, and only the chosen one is marked", () => {
    renderAs("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36");

    const all = within(tabs()).getAllByRole("tab");
    expect(all.map((tab) => tab.textContent)).toEqual([copy.install.tab.desktop, copy.install.tab.windows, copy.install.tab.cli]);
    expect(all.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["true", "false", "false"]);
    // Same text on both: the unchosen tab is not dressed as a link — the rule is the only mark.
    expect(all.some((tab) => tab.classList.contains("link"))).toBe(false);
    // One tab stop for the row: the chosen tab takes focus, the other is reached with the arrows.
    expect(all.map((tab) => tab.tabIndex)).toEqual([0, -1, -1]);
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(all[0]?.id);
  });

  it("moves between tabs with the arrow keys, selecting as it goes", () => {
    renderAs("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36");

    fireEvent.keyDown(screen.getByRole("tab", { name: copy.install.tab.desktop }), { key: "ArrowRight" });
    expect(chosen()).toBe(copy.install.tab.windows);
    expect(document.activeElement?.textContent).toBe(copy.install.tab.windows);

    fireEvent.keyDown(screen.getByRole("tab", { name: copy.install.tab.windows }), { key: "ArrowRight" });
    expect(chosen()).toBe(copy.install.tab.cli);
    expect(document.activeElement?.textContent).toBe(copy.install.tab.cli);

    fireEvent.keyDown(screen.getByRole("tab", { name: copy.install.tab.cli }), { key: "ArrowRight" });
    expect(chosen()).toBe(copy.install.tab.desktop);
  });

  it("switching hides the other platform's instructions, and the command carries the code", () => {
    renderAs("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36");

    choose(copy.install.tab.cli);

    expect(screen.queryByRole("link", { name: copy.install.download })).toBeNull();
    expect(screen.getByText(installLine)).toBeTruthy();
    expect(screen.getByText(`moat8 enroll ${MINTED.code}`)).toBeTruthy();
    expect(screen.getByText("moat8 install")).toBeTruthy();
    // The code only inside the command — never on its own line beside it.
    expect(screen.queryByText(MINTED.code)).toBeNull();
    expect(screen.queryByText(copy.deviceNew.desktopSteps)).toBeNull();
    expect(screen.queryByRole("link", { name: copy.deviceNew.openInApp })).toBeNull();
  });

  it("points to the client build guide instead of dead downloads when downloadsAvailable is false", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36");
    render(<ClientInstall choice={{ method: "desktop" }} onChange={() => {}} downloadsAvailable={false} />);

    expect(screen.queryByRole("link", { name: copy.install.download })).toBeNull();
    const guide = screen.getByRole("link", { name: copy.install.buildFromSourceLink });
    expect(guide.getAttribute("href")).toBe("https://github.com/moat8/data-vault/blob/main/guides/client-releases.md");
  });
});
