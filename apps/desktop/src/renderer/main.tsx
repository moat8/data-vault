import { createRoot } from "react-dom/client";
import { App } from "./App.js";

/**
 * The renderer's one entry point: forward this process' faults to the main log, then mount React
 * into the shell's single root node.
 *
 * The window is a separate process with its own console, and in a packaged Release nobody has
 * DevTools open to read it — so an uncaught render error would leave the main log saying only
 * that the UI stopped repainting. These two handlers are what make the file tell the whole story.
 * They are installed before `createRoot` on purpose: a crash while mounting is exactly the case
 * that must not be missed.
 */
window.addEventListener("error", (event) => {
  void window.moat8.logUi({
    level: "error",
    message: event.message,
    fields: { source: event.filename, line: event.lineno, column: event.colno },
  });
});

window.addEventListener("unhandledrejection", (event) => {
  const reason: unknown = event.reason;
  void window.moat8.logUi({
    level: "error",
    message: `unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`,
  });
});

document.title = window.moat8.displayName;
createRoot(document.getElementById("root")!).render(<App />);
