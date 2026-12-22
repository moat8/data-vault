import { BillingBar } from "../billing/BillingBar.js";
import { useAssistantEnabled, useBillingEnabled } from "../billing/enabled.js";
import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { DropdownMenu } from "radix-ui";
import { Assistant, type HelpState } from "../assistant/Assistant.js";
import { copy } from "../copy.js";
import { accountQueryOptions } from "../dashboard/queries.js";
import { LegalFooter } from "../legal/LegalLinks.js";
import { useSignOut } from "../session/sign-out.js";
import { ConfirmDialog, Dialog } from "./Dialog.js";
import { ChevronsUpDownIcon, CreditCardIcon, DevicesIcon, HelpIcon, MenuIcon, SettingsIcon, SignOutIcon, SourcesIcon } from "./icons.js";
import styles from "./AppShell.module.css";
import { cx } from "./cx.js";
import { Wordmark } from "./Wordmark.js";
import { VaultPicker } from "./VaultPicker.js";

/**
 * The frame every authenticated screen hangs in: a sidebar (a top bar on a phone) and one content
 * column.
 *
 * **Two navigation items, and the omissions are decisions**:
 *
 * - The nav word is **Sources**. The class is never named on screen, and *integration*,
 *   *connection*, *connected account* and *workspace* are banned words.
 * - **Settings (`/account`) is not in the navigation either.** It is reached from the account card's
 *   menu at the bottom of the sidebar, beside Sign out — on a phone, from the menu sheet.
 * - `/sources/new` and `/devices/new` are screens, not nav items — they are entered from the screen
 *   that offers them.
 *
 * Active state comes from `data-status="active"`, which TanStack Router writes on the anchor
 * itself. The v2 mockup computed those colours in JavaScript. and this is the selector they became.
 */
export function AppShell({ children }: { readonly children: ReactNode }) {
  // The help panel's open state lives here, not in the panel, so the sidebar can open it too.
  const [help, setHelp] = useState<HelpState>({ open: false, tab: "ask" });
  const assistantEnabled = useAssistantEnabled();
  const onHelp = assistantEnabled ? () => setHelp({ open: true, tab: "requests" }) : undefined;
  return (
    <div className={styles.frame}>
      <BillingBar />
      <div className={styles.shell}>
        <Sidebar onHelp={onHelp} />
        <main className={styles.main}>
          <div className={styles.content}>{children}</div>
          <LegalFooter className={styles.legal} />
        </main>
        {assistantEnabled ? <Assistant help={help} onHelp={setHelp} /> : null}
      </div>
    </div>
  );
}

function Sidebar({ onHelp }: { readonly onHelp: (() => void) | undefined }) {
  const [signingOut, setSigningOut] = useState(false);
  const signOut = useSignOut();
  const account = useQuery({ ...accountQueryOptions(), staleTime: Number.POSITIVE_INFINITY });
  const email = account.data?.email;
  const pages = useAccountPages();

  return (
    <aside className={styles.sidebar}>
      <div className={styles.wordmark}>
        <Wordmark collapsible />
      </div>

      <VaultPicker />
      <nav className={styles.nav} aria-label={copy.shell.navLabel}>
        <Link to="/" className={styles.navItem} activeOptions={{ exact: true }} title={copy.shell.nav.sources}>
          <SourcesIcon className={styles.navIcon} />
          <span className={styles.navLabel}>{copy.shell.nav.sources}</span>
        </Link>
        <Link to="/devices" className={styles.navItem} title={copy.shell.nav.devices}>
          <DevicesIcon className={styles.navIcon} />
          <span className={styles.navLabel}>{copy.shell.nav.devices}</span>
        </Link>
      </nav>

      <div className={styles.sidebarFooter}>
        {/* Not a nav item: it opens the help panel on *Your requests* and leaves the page as it is. */}
        {onHelp === undefined ? null : (
          <button type="button" className={cx(styles.navItem, styles.helpItem)} onClick={onHelp} title={copy.support.sidebar}>
            <HelpIcon className={styles.navIcon} />
            <span className={styles.navLabel}>{copy.support.sidebar}</span>
          </button>
        )}
        <AccountMenu email={email} pages={pages} onSignOut={() => setSigningOut(true)} />
      </div>
      <PhoneMenu email={email} pages={pages} onHelp={onHelp} onSignOut={() => setSigningOut(true)} />
      <ConfirmDialog
        open={signingOut}
        onOpenChange={setSigningOut}
        title={copy.shell.signOut.title}
        description={copy.shell.signOut.description}
        cancelLabel={copy.shell.signOut.cancel}
        confirmLabel={copy.shell.signOut.confirm}
        onConfirm={() => signOut.mutate()}
      />
    </aside>
  );
}

/** The account's pages: in the account card's menu, and in a phone's menu sheet. */
function useAccountPages() {
  const billingEnabled = useBillingEnabled();
  return [
    { to: "/devices/new", Icon: DevicesIcon, label: copy.shell.accountMenu.addDevice },
    { to: "/account", Icon: SettingsIcon, label: copy.shell.accountMenu.settings },
    ...(billingEnabled ? [{ to: "/billing", Icon: CreditCardIcon, label: copy.shell.accountMenu.billing }] : []),
  ] as const;
}

type AccountPages = ReturnType<typeof useAccountPages>;

/**
 * **The account card's menu: Add a device, Settings, Billing and Sign out.**
 *
 * The card says whose session this is — an avatar, *Signed in as*, the email. The session answer
 * carries no email by design (`auth-session.ts`), so it is read from `GET /api/dashboard/account` —
 * without suspense, because the frame must never wait on it: until the answer arrives the trigger
 * shows only its chevrons, and the menu still works. Once fetched it never goes stale: an email
 * changes only by signing in as somebody else, which drops the whole cache. There is no name on any
 * wire, so the avatar is the email's first letter.
 *
 * **Signing out owes one sentence**: *signing out does not stop your
 * devices*. A Device is a separate principal with its own credential, so the confirmation exists to
 * carry that fact, not to guard against a misclick.
 *
 * `modal={false}`: a modal menu that closes into an `AlertDialog` leaves Radix's `pointer-events:
 * none` on `<body>` behind, and the page stops answering clicks.
 */
function AccountMenu({ email, pages, onSignOut }: { readonly email: string | undefined; readonly pages: AccountPages; readonly onSignOut: () => void }) {
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger className={styles.identityRow} aria-label={copy.shell.accountMenu.trigger}>
        {email === undefined ? null : (
          <>
            <span className={styles.avatar} aria-hidden="true">
              {email.charAt(0).toUpperCase()}
            </span>
            <span className={styles.identity}>
              <span className={styles.identityLabel}>{copy.shell.signedInAs}</span>
              <span className={cx(styles.identityName, styles.truncate)} title={email}>
                {email}
              </span>
            </span>
          </>
        )}
        <ChevronsUpDownIcon className={styles.chevrons} />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className={styles.menu} side="top" align="start" sideOffset={6} collisionPadding={8}>
          {pages.map(({ to, Icon, label }) => (
            <DropdownMenu.Item key={to} className={styles.menuItem} asChild>
              <Link to={to}>
                <Icon className={styles.menuIcon} />
                {label}
              </Link>
            </DropdownMenu.Item>
          ))}
          <DropdownMenu.Item className={styles.menuItem} onSelect={onSignOut}>
            <SignOutIcon className={styles.menuIcon} />
            {copy.shell.signOut.trigger}
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/**
 * **A phone's menu** — what the foot of the sidebar holds on a computer: whose session this is, the
 * account's pages, help and Sign out, in a sheet from the bottom edge behind one button at the top
 * bar's end. The Vault picker stays in the bar, as it heads the sidebar. Hidden beside a sidebar.
 */
function PhoneMenu(props: {
  readonly email: string | undefined;
  readonly pages: AccountPages;
  readonly onHelp: (() => void) | undefined;
  readonly onSignOut: () => void;
}) {
  const [open, setOpen] = useState(false);
  const closeThen = (next: () => void) => () => {
    setOpen(false);
    next();
  };

  return (
    <>
      <button
        type="button"
        className={styles.menuButton}
        aria-label={copy.shell.menu}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <MenuIcon width={22} height={22} />
      </button>
      <Dialog
        dismissible
        open={open}
        onOpenChange={setOpen}
        title={copy.shell.menu}
        description={props.email === undefined ? undefined : `${copy.shell.signedInAs} ${props.email}`}
      >
        <div className={styles.sheetMenu}>
          {props.pages.map(({ to, Icon, label }) => (
            <Link key={to} to={to} className={cx(styles.menuItem, styles.sheetItem)} onClick={() => setOpen(false)}>
              <Icon className={styles.menuIcon} />
              {label}
            </Link>
          ))}
          {props.onHelp === undefined ? null : (
            <button type="button" className={cx(styles.menuItem, styles.sheetItem)} onClick={closeThen(props.onHelp)}>
              <HelpIcon className={styles.menuIcon} />
              {copy.support.sidebar}
            </button>
          )}
          <button type="button" className={cx(styles.menuItem, styles.sheetItem)} onClick={closeThen(props.onSignOut)}>
            <SignOutIcon className={styles.menuIcon} />
            {copy.shell.signOut.trigger}
          </button>
        </div>
      </Dialog>
    </>
  );
}

/**
 * What is on screen while `GET /api/auth/session` is in flight — the page, and nothing on it.
 *
 * Not a spinner: the request usually answers in tens of milliseconds and a spinner that appears and
 * vanishes reads as a glitch. Not the sign-in screen: a signed-in person must never see it flash
 * past, which is the most common way this goes wrong.
 */
export function BootShell() {
  return <div className={cx(styles.boot)} aria-busy="true" />;
}
