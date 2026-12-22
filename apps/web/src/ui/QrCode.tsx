import { useMemo } from "react";
import qrcode from "qrcode-generator";
import styles from "./QrCode.module.css";

/**
 * **A QR code, drawn here in the browser**.
 *
 * The encoder is `qrcode-generator` — zero dependencies, no network, no canvas — and it is **the one
 * web dependency** the Telegram effort adds. It only computes the module matrix; the code is
 * drawn as one SVG path in React, so no markup string is ever injected and nothing leaves the page: the
 * value is a secret link that works once, and there is no image route that could log it.
 *
 * Error correction `M` and the standard four-module quiet zone, so a phone camera reads it off a laptop
 * screen. It is decorative for assistive technology (`aria-hidden`): the same link is on the page as
 * text right beside it, which is the accessible form.
 */
const QUIET_ZONE = 4;

export function QrCode({ value }: { readonly value: string }) {
  const { size, path } = useMemo(() => {
    const code = qrcode(0, "M");
    code.addData(value);
    code.make();
    const count = code.getModuleCount();
    let d = "";
    for (let row = 0; row < count; row += 1) {
      for (let col = 0; col < count; col += 1) {
        if (code.isDark(row, col)) d += `M${col + QUIET_ZONE} ${row + QUIET_ZONE}h1v1h-1z`;
      }
    }
    return { size: count + 2 * QUIET_ZONE, path: d };
  }, [value]);

  return (
    <svg
      className={styles.qr}
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      aria-hidden="true"
      focusable="false"
    >
      <rect className={styles.light} width={size} height={size} />
      <path className={styles.dark} d={path} />
    </svg>
  );
}
