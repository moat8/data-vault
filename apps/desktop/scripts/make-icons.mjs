import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Rasterize the source artwork into the committed app and tray assets.
 * Run this only when changing artwork. Ordinary builds use the committed PNG and ICNS files.
 *
 * Requires `rsvg-convert` (`brew install librsvg`). The `.icns` additionally needs macOS
 * `iconutil`, which is why it is skipped off macOS — the only place a mac build is produced.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(here, "..");
const buildDir = path.join(app, "build");
const devBuildDir = path.join(buildDir, "dev");

const appSvg = path.join(buildDir, "app-icon.svg");
const traySvg = path.join(buildDir, "tray-icon.svg");

/** macOS insets the artwork inside the canvas; the Dock grid leaves ~9% margin. */
const APP_INSET = 0.09;

fs.mkdirSync(buildDir, { recursive: true });

function rsvg(svgPath, size, outPath) {
  try {
    execFileSync("rsvg-convert", ["-w", String(size), "-h", String(size), svgPath, "-o", outPath]);
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error("rsvg-convert not found on PATH — install it with `brew install librsvg`.");
    }
    throw error;
  }
}

/**
 * Wrap the app SVG in a canvas that insets it, so the rounded square doesn't bleed to the
 * edges and sits at native icon weight in the Dock. The source uses a 0..20 viewBox.
 *
 * `overlay` is extra SVG drawn on top of the mark, in the mark's own 0..20 coordinates.
 */
function insetAppSvg(name, overlay = "") {
  const src = fs.readFileSync(appSvg, "utf8");
  const inner = src.replace(/^[\s\S]*?<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "");
  const canvas = 1000;
  const margin = Math.round(canvas * APP_INSET);
  const scale = (canvas - 2 * margin) / 20;
  const wrapped =
    `<svg width="${canvas}" height="${canvas}" viewBox="0 0 ${canvas} ${canvas}" ` +
    `xmlns="http://www.w3.org/2000/svg">` +
    `<g transform="translate(${margin} ${margin}) scale(${scale})">${inner}${overlay}</g></svg>`;
  const tmp = path.join(os.tmpdir(), `moat8-app-icon-${name}.svg`);
  fs.writeFileSync(tmp, wrapped);
  return tmp;
}

/**
 * The DEV band for the dev Flavor's Dock icon: a solid strip across the bottom ~22% of the mark,
 * clipped to the mark's rounded square, with the word centred in it. Colours are read from the
 * mark itself rather than hardcoded — the band is the mark's orange and the word its near-black
 * field. Inverting the mark keeps the label legible at Dock size.
 */
function devBandOverlay() {
  const src = fs.readFileSync(appSvg, "utf8");
  const field = /<rect[^>]*fill="(#[0-9a-fA-F]{6})"/.exec(src)?.[1] ?? "#010101";
  const ink = /<path[^>]*fill="(#[0-9a-fA-F]{6})"/.exec(src)?.[1] ?? "#ff935d";
  const radius = /<rect[^>]*rx="([0-9.]+)"/.exec(src)?.[1] ?? "3.334";
  const bandHeight = 20 * 0.22;
  const bandTop = 20 - bandHeight;
  return (
    `<clipPath id="mark"><rect width="20" height="20" rx="${radius}"/></clipPath>` +
    `<g clip-path="url(#mark)">` +
    `<rect x="0" y="${bandTop}" width="20" height="${bandHeight}" fill="${ink}"/>` +
    `<text x="10" y="${bandTop + bandHeight * 0.74}" text-anchor="middle" ` +
    `font-family="Helvetica, Arial, sans-serif" font-weight="700" font-size="${bandHeight * 0.7}" ` +
    `letter-spacing="0.3" fill="${field}">DEV</text>` +
    `</g>`
  );
}

/** The Dock icon (1024 PNG for macOS/Linux, plus `.icns` on macOS) for one Flavor. */
function writeAppIcon(outDir, appIcon) {
  fs.mkdirSync(outDir, { recursive: true });
  rsvg(appIcon, 1024, path.join(outDir, "icon.png"));

  // `.icns` needs `iconutil`, which only exists on macOS — and macOS is the only place a
  // mac build can be produced anyway.
  if (process.platform !== "darwin") {
    process.stdout.write(`Skipped ${path.relative(app, outDir)}/icon.icns (needs macOS iconutil).\n`);
    return;
  }

  const iconset = path.join(outDir, "icon.iconset");
  fs.rmSync(iconset, { recursive: true, force: true });
  fs.mkdirSync(iconset, { recursive: true });
  for (const size of [16, 32, 128, 256, 512]) {
    rsvg(appIcon, size, path.join(iconset, `icon_${size}x${size}.png`));
    rsvg(appIcon, size * 2, path.join(iconset, `icon_${size}x${size}@2x.png`));
  }
  execFileSync("iconutil", ["--convert", "icns", iconset, "--output", path.join(outDir, "icon.icns")]);
  fs.rmSync(iconset, { recursive: true, force: true });
}

/** The menu-bar set, shared by both Flavors: the monochrome template (18px + Retina) and the colour mark. */
function writeTrayIcons() {
  rsvg(traySvg, 18, path.join(buildDir, "tray.png"));
  rsvg(traySvg, 36, path.join(buildDir, "tray@2x.png"));

  // The same sizes again from the coloured mark, for the tray of a source build and of
  // the installed dev Flavor. It is deliberately the app artwork rather than dedicated
  // artwork: a build that is not the Release has to be unmistakable next to it in the menu bar, and
  // colour does that for free. Not the inset canvas the app icon uses — that margin is for the Dock
  // grid, and at 18px it would only shrink the mark.
  rsvg(appSvg, 18, path.join(buildDir, "tray-dev.png"));
  rsvg(appSvg, 36, path.join(buildDir, "tray-dev@2x.png"));
}

writeAppIcon(buildDir, insetAppSvg("prod"));
writeAppIcon(devBuildDir, insetAppSvg("dev", devBandOverlay()));
writeTrayIcons();
process.stdout.write(`Icons written to ${buildDir} and ${devBuildDir}\n`);
