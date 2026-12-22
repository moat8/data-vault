import type { BillingPublicConfigWire } from "@moat8/contract";

export interface Paddle {
  Environment: { set: (environment: "sandbox" | "production") => void };
  Initialize: (options: {
    token: string;
    checkout: { settings: { displayMode: "overlay"; variant: "one-page"; allowLogout: false; showAddDiscounts: true } };
    eventCallback: (event: { name: string }) => void;
  }) => void;
  Checkout: { open: (options: { transactionId: string }) => void; close: () => void };
}
declare global { interface Window { Paddle?: Paddle } }
let script: Promise<Paddle> | undefined;
let initialized = false;
let onEvent: ((name: string) => void) | undefined;

export async function initializePaddle(config: BillingPublicConfigWire, callback?: (name: string) => void): Promise<Paddle> {
  if (!config.enabled || (config.environment !== "sandbox" && config.environment !== "live") || !config.client_token) throw new Error("Payment UI unavailable");
  onEvent = callback;
  script ??= new Promise<Paddle>((resolve, reject) => {
    if (window.Paddle) { resolve(window.Paddle); return; }
    const element = document.createElement("script");
    element.src = "https://cdn.paddle.com/paddle/v2/paddle.js";
    element.async = true;
    element.onload = () => {
      if (window.Paddle) resolve(window.Paddle);
      else { script = undefined; element.remove(); reject(new Error("Payment UI unavailable")); }
    };
    element.onerror = () => { script = undefined; element.remove(); reject(new Error("Payment UI unavailable")); };
    document.head.append(element);
  });
  const paddle = await script;
  if (!initialized) {
    paddle.Environment.set(config.environment === "live" ? "production" : "sandbox");
    paddle.Initialize({
      token: config.client_token,
      checkout: { settings: { displayMode: "overlay", variant: "one-page", allowLogout: false, showAddDiscounts: true } },
      eventCallback: (event) => {
        onEvent?.(event.name);
        if (event.name === "checkout.completed") paddle.Checkout.close();
      },
    });
    initialized = true;
  }
  return paddle;
}
