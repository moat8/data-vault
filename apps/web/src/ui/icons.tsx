import type { ReactElement, SVGProps } from "react";

/**
 * The three navigation glyphs, inline.
 *
 * Inline SVG rather than an icon package: three icons do not justify a dependency, and `currentColor`
 * is what makes the active-item colour a single CSS rule instead of a second computed value (see
 * `AppShell.module.css`'s note on the v2 mockup's JavaScript colour map).
 *
 * Source icons are a different matter. `sourceIconFor` at the bottom of
 * this file is that table.
 */

type IconProps = Omit<SVGProps<SVGSVGElement>, "viewBox" | "xmlns">;

function Icon({ children, ...rest }: IconProps) {
  return (
    <svg
      {...rest}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

/** Sources — stacked layers, the collective noun for "the things flowing in". */
export function SourcesIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M12 3 3 7.5l9 4.5 9-4.5L12 3Z" />
      <path d="m3 16.5 9 4.5 9-4.5" />
      <path d="m3 12 9 4.5L21 12" />
    </Icon>
  );
}

/** Devices — a machine that receives your files. */
export function DevicesIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="2.5" y="4" width="19" height="12" rx="2" />
      <path d="M8 20h8" />
      <path d="M12 16v4" />
    </Icon>
  );
}

/**
 * **The generic Source glyph — the degraded case, drawn deliberately.**
 *
 * With a missing one degrading
 * visually and never functionally. This is what a `source_type` with no asset of its own gets, and
 * it is the only thing pass 1 had. Rejected: initials in the tile, which reads as a brand mark that
 * is not one.
 */
export function SourceIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M4 7c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3Z" />
      <path d="M4 7v10c0 1.7 3.6 3 8 3s8-1.3 8-3V7" />
      <path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3" />
    </Icon>
  );
}

/** Drive's triangular mark, in one stroke weight and `currentColor` like every other glyph here. */
function GoogleDriveIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M9.4 3h5.2l6.4 11h-5.2L9.4 3Z" />
      <path d="M9.4 3 3 14l2.6 4.5L15 3.2" />
      <path d="M5.6 18.5h12.8l2.6-4.5H8.2l-2.6 4.5Z" />
    </Icon>
  );
}

/**
 * Gmail's envelope with the `M` its flap makes — the same one stroke weight and `currentColor`.
 *
 * The **only** edit `apps/web` takes for a second Source, and it is optional: without it Gmail's card
 * would render `SourceIcon` and keep its name, its blurb, its form and its button.
 */
function GmailIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M3 6.5C3 5.7 3.7 5 4.5 5h15c.8 0 1.5.7 1.5 1.5v11c0 .8-.7 1.5-1.5 1.5h-15C3.7 19 3 18.3 3 17.5v-11Z" />
      <path d="M3 6.5 12 13l9-6.5" />
      <path d="M7.5 19V9.5L12 13l4.5-3.5V19" />
    </Icon>
  );
}

/**
 * Calendar's grid with its two hanging rings — same one stroke weight and `currentColor`.
 *
 * The **whole** of what a third Source costs this app,
 * and optional in exactly the way Gmail's was: without it a Google Calendar card renders
 * `SourceIcon` and keeps its name, its blurb, its generated form and its button, all of which arrive
 * from the plugin through `GET /api/dashboard/catalog`. *adding a Source is zero edits to `apps/web`, which keeps icons only*. has held to the letter three times.
 */
function GoogleCalendarIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="3" y="5" width="18" height="16" rx="2" />
      <path d="M3 10h18" />
      <path d="M8 3v4" />
      <path d="M16 3v4" />
      <path d="M7.5 14h4" />
    </Icon>
  );
}

/**
 * Slack's pinwheel — four capsules around a hollow centre, in the same one stroke weight and
 * `currentColor` as the rest.
 *
 * **The whole of what a fourth Source costs this app**, and optional in exactly the way Gmail's and
 * Calendar's were: without it a Slack card renders `SourceIcon` and keeps its name, its blurb, its
 * generated form and its button, all of which arrive from the plugin through
 * `GET /api/dashboard/catalog`. *adding a Source is zero edits to `apps/web`, which keeps icons only*. has held to the letter four
 * times.
 */
function SlackIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M9 3.5v7" />
      <path d="M13.5 3.5v7" />
      <path d="M20.5 9h-7" />
      <path d="M20.5 13.5h-7" />
      <path d="M15 20.5v-7" />
      <path d="M10.5 20.5v-7" />
      <path d="M3.5 15h7" />
      <path d="M3.5 10.5h7" />
    </Icon>
  );
}

/**
 * Fathom — a recorder with a voice in it: what a meeting becomes before it is text. Not Fathom's own
 * mark; the same one stroke weight and `currentColor` as the rest.
 *
 * Optional in exactly the way every icon above is: without it a Fathom card renders `SourceIcon`
 * and loses nothing else.
 */
function FathomIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="2.5" y="6" width="13" height="12" rx="2" />
      <path d="m15.5 10.5 6-3.5v10l-6-3.5" />
      <path d="M6.5 10.5v3" />
      <path d="M9 9v6" />
      <path d="M11.5 10.5v3" />
    </Icon>
  );
}

/**
 * Telegram's paper plane — the wing, the fold and the keel, in the same one stroke weight and
 * `currentColor` as the rest. The sixth Source's whole cost to this app, and optional like the others.
 */
function TelegramIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M21 4 3 11l6.5 2.5L21 4Z" />
      <path d="m9.5 13.5 1.5 6.5 3-4" />
      <path d="M21 4 14 16l-4.5-2.5" />
    </Icon>
  );
}

/**
 * PostgreSQL's elephant — a head, an ear, a trunk and one tusk line, in the one stroke weight and
 * `currentColor`, drawn for this set rather than taken from the project's logo. Optional like every icon here.
 */
function PostgresIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M8 19v-3.5C5.2 14.4 4 12 4 9.5 4 6 6.8 4 10.5 4c3.3 0 5.5 1.6 6.2 4" />
      <path d="M16.7 8c2.2.4 3.3 2 3.3 4 0 2.6-1.8 4.5-4 5-.9.2-1.6.9-1.6 1.8V20" />
      <path d="M10 8.5c-1.4 0-2.5 1.2-2.5 2.7 0 1.3.8 2.3 2 2.6" />
      <path d="M12.5 12v8" />
      <path d="M15 10.5h.01" />
    </Icon>
  );
}

/**
 * tl;dv — a speech bubble with a play triangle in it: a call, and the thing you press to hear it back.
 * Not tl;dv's own mark; the same one stroke weight and `currentColor` as the rest. The seventh
 * Source's whole cost to this app, and optional like the others.
 */
function TldvIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M21 14a3 3 0 0 1-3 3H9l-5 4V6a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3Z" />
      <path d="m10.5 8 5 3.5-5 3.5Z" />
    </Icon>
  );
}

/**
 * Fireflies — a spark over a waveform: a meeting caught as it happens. Not Fireflies' own mark; the same
 * one stroke weight and `currentColor` as the rest, and optional like the others.
 */
function FirefliesIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M12 3v3" />
      <path d="m7.5 5.5 1.5 2" />
      <path d="m16.5 5.5-1.5 2" />
      <path d="M3 15h2l2-3 3 6 3-8 3 7 2-2h3" />
    </Icon>
  );
}

/**
 * Shopify — a shopping bag: a store's orders and products. Not Shopify's own mark; the same one stroke
 * weight and `currentColor` as the rest, and optional like the others.
 */
function ShopifyIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M5 8h14l-1 12H6Z" />
      <path d="M9 8V6a3 3 0 0 1 6 0v2" />
    </Icon>
  );
}

/**
 * Interactive Brokers — two candlesticks over a baseline: a brokerage account's trades. Not IBKR's own
 * mark; the same one stroke weight and `currentColor` as the rest, and optional like the others
 * [ibkr plan, Task 8].
 */
function IbkrIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M8 4v3m0 7v3" />
      <rect x="6" y="7" width="4" height="7" rx="1" />
      <path d="M16 7v3m0 6v3" />
      <rect x="14" y="10" width="4" height="6" rx="1" />
      <path d="M3 21h18" />
    </Icon>
  );
}

/**
 * Jira — an issue card on a board: a ticked line and two lines of text. Not Atlassian's mark; the same
 * one stroke weight and `currentColor` as the rest, and optional like the others.
 */
function JiraIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="4" y="3" width="16" height="18" rx="2" />
      <path d="m7.5 8 1.5 1.5 3-3" />
      <path d="M7.5 13.5h9" />
      <path d="M7.5 17h6" />
    </Icon>
  );
}

/**
 * Confluence — two stacked pages, the wiki's page tree. Not Atlassian's mark; the same one stroke
 * weight and `currentColor` as the rest, and optional like the others.
 */
function ConfluenceIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="7" y="3" width="13" height="15" rx="2" />
      <path d="M4 7v12a2 2 0 0 0 2 2h10" />
      <path d="M10.5 8h6" />
      <path d="M10.5 12h6" />
    </Icon>
  );
}

/**
 * Notion — a page with a folded corner and three lines of text. Not Notion's own mark; the same one
 * stroke weight and `currentColor` as the rest, and optional like the others.
 */
function NotionIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z" />
      <path d="M14 3v6h6" />
      <path d="M8 13h8" />
      <path d="M8 17h5" />
    </Icon>
  );
}

/**
 * **The icon table, and it is the *only* thing in `apps/web` keyed by `source_type`**.
 *
 * The name and the blurb come from the plugin through `GET /api/dashboard/catalog`, precisely so that
 * adding a Source is zero edits to this app. An icon cannot travel that way. it is an asset, not a
 * sentence. That is what the fallback below is: a Source this build has never heard of gets a
 * glyph, a name, a blurb and a working button, and only the picture is generic.
 *
 *  A hardcoded list decides *what exists*;
 * this decides *what a known one looks like*, and its absence changes nothing a person can act on.
 */
const SOURCE_ICONS: Readonly<Record<string, (props: IconProps) => ReactElement>> = {
  google_drive: GoogleDriveIcon,
  gmail: GmailIcon,
  google_calendar: GoogleCalendarIcon,
  slack: SlackIcon,
  fathom: FathomIcon,
  // Mid-list, not at the tail.
  postgres: PostgresIcon,
  telegram: TelegramIcon,
  tldv: TldvIcon,
  fireflies: FirefliesIcon,
  shopify: ShopifyIcon,
  ibkr: IbkrIcon,
  jira: JiraIcon,
  confluence: ConfluenceIcon,
  notion: NotionIcon,
};

export function sourceIconFor(sourceType: string): (props: IconProps) => ReactElement {
  return SOURCE_ICONS[sourceType] ?? SourceIcon;
}

/** Sign out — an arrow leaving a door frame, the glyph the sidebar's icon-only control carries. */
export function SignOutIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <path d="m16 17 5-5-5-5" />
      <path d="M21 12H9" />
    </Icon>
  );
}

export function CreditCardIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="2" y="5" width="20" height="14" rx="2" />
      <path d="M2 10h20M6 15h3" />
    </Icon>
  );
}

/** Settings — a gear. */
export function SettingsIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </Icon>
  );
}

/** Up-down chevrons — the account card opens a menu. */
export function ChevronsUpDownIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m7 15 5 5 5-5" />
      <path d="m7 9 5-5 5 5" />
    </Icon>
  );
}

/** A plus — make one more of what the menu lists. */
export function PlusIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </Icon>
  );
}

/** A check — the item of a list you are on. */
export function CheckIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m5 12 5 5 9-10" />
    </Icon>
  );
}

/** A single chevron, pointing down — a row that opens. */
export function ChevronDownIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m6 9 6 6 6-6" />
    </Icon>
  );
}

/** A right chevron — a tree node's disclosure; CSS turns it down when the node is open. */
export function ChevronRightIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m9 6 6 6-6 6" />
    </Icon>
  );
}

/** A folder — a tree node with something under it. */
export function FolderIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4l2 2.5h9A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5v-12Z" />
    </Icon>
  );
}

/** A page with a folded corner — a tree node with nothing under it. */
export function ItemIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M14 3H6.5A1.5 1.5 0 0 0 5 4.5v15A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V8l-5-5Z" />
      <path d="M14 3v5h5" />
    </Icon>
  );
}

/** A speech bubble — the help assistant's launcher. */
export function AssistantIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12Z" />
    </Icon>
  );
}

/** A question mark in a circle — *Help & support* in the sidebar. */
export function HelpIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17h.01" />
    </Icon>
  );
}

/** Three bars — a phone's menu, at the top bar's end. */
export function MenuIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M4 7h16M4 12h16M4 17h16" />
    </Icon>
  );
}

/** A cross — closes a panel that is not a dialog. */
export function CloseIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M6 6l12 12M18 6 6 18" />
    </Icon>
  );
}

/** A link that opens a resource outside the app. */
export function ExternalLinkIcon(props: IconProps) {
  return <Icon {...props}><path d="M14 3h7v7M21 3l-10 10M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5" /></Icon>;
}
