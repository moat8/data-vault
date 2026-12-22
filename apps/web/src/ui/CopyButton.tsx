import { useState } from "react";
import { copy } from "../copy.js";
import { Button } from "./Button.js";

/**
 * The clipboard, and it fails quietly. `navigator.clipboard` is absent over plain HTTP and refused
 * in some contexts; whatever this copies is also on screen and selectable, so a copy that did not
 * happen costs a person one gesture. An error banner here would be noise about something they can see is not copied.
 */
export function CopyButton({
  value,
  label,
  ariaLabel,
}: {
  readonly value: string;
  readonly label: string;
  /** Only where two buttons on the same screen would otherwise share `label`'s exact words. */
  readonly ariaLabel?: string;
}) {
  const [copied, setCopied] = useState(false);

  return (
    <Button
      tone="secondary"
      size="sm"
      aria-label={ariaLabel === undefined ? undefined : copied ? copy.deviceNew.copied : ariaLabel}
      onClick={() => {
        void navigator.clipboard
          ?.writeText(value)
          .then(() => setCopied(true))
          .catch(() => setCopied(false));
      }}
    >
      {copied ? copy.deviceNew.copied : label}
    </Button>
  );
}
