/**
 * Restart a CSS animation on an element that may already carry the class. Reading `offsetWidth`
 * between the two writes forces a reflow, which is what makes the browser see two states and
 * replay the animation — the same trick the old renderer used to slide screens in and out.
 */
export function animate(element: HTMLElement, className: "forward" | "back-in"): void {
  element.classList.remove("forward", "back-in");
  void element.offsetWidth;
  element.classList.add(className);
}
