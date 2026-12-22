import type {
  AdmissionStateWire,
  ApiErrorCode,
  ConnectFailureReason,
  ClientKindWire,
  ConnectionRefusalReason,
  DashboardConnectionState,
  DatabaseCaRefusal,
  DatabaseTlsModeWire,
  SignInReason,
  SourceUnavailableReason,
  StepUpWindowReason,
} from "@moat8/contract";
import { MAX_DATABASE_CA_BYTES, POSTGRES_MINIMUM_MAJOR_VERSION, VAULT_LIMIT, VAULT_SSH_KEY_COMMENT_USER } from "@moat8/contract";

/**
 * **Every sentence this app says, in one file**.
 *
 * Two rules make this module worth its indirection, and neither is tidiness:
 *
 * 1. **No user-facing sentence sits inside a component.** A component takes a string and never
 *    contains one. A claim about somebody's data must be reviewable in one file rather than
 *    grepped for across a component tree.
 * 2. **A promise is rendered from the fact that makes it true, never typed**. Anything
 *    asserting **access, retention or deletion** is a *function* here, taking the served fact as an
 *    argument taking the served fact, so numbers and booleans are never literals in a `.ts` file.
 *    `test/copy.test.ts` fails on a duration literal anywhere in this file.
 *
 * **Never written, in any variant**: *everything is deleted after 24 hours*. It is false in both
 * directions.
 *
 * ## Tone
 *
 * Short, second person, present tense. Say what happened, then what to do. No apologies, no
 * exclamation marks, no word a person would have to look up. *integration*, *connection*, *connected account*, *workspace*, *revoked*, *token* (for a
 * Setup code), *endpoint*, *credential*, *manifest*, *buffer*, *enrolled*, *principal*, *scope* as a
 * noun, and every internal state string. `test/copy.test.ts` is that list, executable.
 *
 * ## Where the words that are not here come from
 *
 * `format/intl.ts`. `20 minutes ago`, `24 hours`, `1,834` and `5 August 2026` are **generated** by
 * `Intl` from a value, so they are not authored English and do not belong in this file. That is what
 * lets the retention sentence be true for any window between 1 hour and 30 days.
 *
 * No i18n framework. One language; a second is a different effort with different machinery.
 */

/* ── The shell ─────────────────────────────────────────────────────────────────────────────── */

const shell = {
  wordmark: "Moat8 Data Vault",
  /** The label beside the logo in the lockup, as the landing's header sets it; the logo says "Moat8". */
  wordmarkProduct: "Vault",
  navLabel: "Primary",
  /** The close button of a dialog, which a phone shows as a sheet from the bottom edge. */
  closeDialog: "Close dialog",
  /** A phone's menu button, and the sheet it opens: the account's pages, help and sign-out. */
  menu: "Menu",
  nav: {
    sources: "Sources",
    devices: "Devices",
  },
  /** The account card opens a menu: settings and sign-out live there, not in the nav. */
  accountMenu: {
    trigger: "Account menu",
    addDevice: "Add a device",
    settings: "Settings",
    billing: "Billing",
  },
  /** Above the email in the sidebar's account card, so the control beside it names whose session ends. */
  signedInAs: "Signed in as",
  signOut: {
    trigger: "Sign out",
    title: "Sign out?",
    /**
     * A Device is a separate principal with its own
     * credential.** Signing a browser session out does not touch a Device's own credential, so a
     * person who signs out to "stop the syncing" has done nothing of the kind. Which is why it is the dialog's description and not a line on `/account`.
     */
    description:
      "Signing out of the dashboard does not stop your devices. They keep collecting your files until you turn them off.",
    cancel: "Stay signed in",
    confirm: "Sign out",
  },
} as const;

/* ── /sign-in ──────────────────────────────────────────────────────────────────────────────── */

const signIn = {
  /**
   * Why the browser is here, by `signInReasonSchema`. The three the API sends replace what used to be
   * a raw JSON error in the tab; each says what to do next, and the
   * two Google ones point at the second way in on the same screen.
   */
  reason: {
    signed_out: "You were signed out. Sign in to continue.",
    google_cancelled: "Google sign-in was cancelled. Try again, or get a sign-in link by email below.",
    google_failed: "Google could not sign you in. Try again, or get a sign-in link by email below.",
    rate_limited: "Too many accounts have been created from this network recently. Try again later.",
  } satisfies Record<SignInReason, string>,
  title: "Sign in to your Vault",
  lede: "Your work data, collected onto computers you control.",
  google: "Continue with Google",
  footnote: "Signing in with Google creates your account if you do not have one yet. There is nothing else to fill in.",
  /**
   * Under both ways in, where the address is collected: what we will send, and the one box
   * that refuses the optional part. Unchecked by default — an opt-out offered at sign-up, not a
   * consent box. Change with the Privacy Policy's own words on these emails.
   */
  tipsLine:
    "We will email you about your account. We may also send tips on setting up and offers of Moat8 Pro, which you can stop with the link in any of them.",
  tipsOptOut: "Don't send me tips and offers",
  /**
   * Under the box once a sign-in link has gone: the link carries the box as it was when it was sent,
   * so from then on the box is shown as sent and cannot be changed here.
   */
  tipsSentWithLink: "Your choice was sent with the link.",
  privacyPolicy: "Privacy Policy",
} as const;

/* ── Sign in by email  ────────────────────── */

/**
 * **The second way in, on the same screen and on the page the emailed link opens.**
 *
 * The sentences a *refusal* produces are not here: `confirm`'s three codes are members of the closed
 * `error` union, so they live in `FAILURE_SENTENCE` below with every other code and reach the screen
 * through `presentFailure()`. What is here is what has no code behind it — the labels, the invitation
 * and the one thing said after a link has been sent.
 */
const signInEmail = {
  emailLabel: "Email address",
  submit: "Email me a sign-in link",
  submitting: "Sending…",
  /**
   * **Said before anything is sent, from the same rule the wire enforces**. `type="email"` alone lets a browser through addresses `emailSignInRequestSchema`
   * refuses (`a@b`, no dot) — this is the sentence for the gap between the two, checked with the
   * schema itself so it can never drift from what the server actually accepts.
   */
  invalidEmail: "Enter a valid email address.",

  /**
   * Said whether or not the address has an account, because the server answers the same either way
   * [D3]: this screen is not an oracle for who has signed up, and a different sentence here would
   * make it one.
   */
  sent: (email: string) => `Check your inbox. We sent a sign-in link to ${email}.`,
  /**
   * **No number in it, and that is not a matter of taste**. The link's lifetime is the
   * server's — `request` answers `{sent: true}` and carries no window — so *fifteen minutes* here
   * would be a promise this file cannot see the fact for, and one a config change could falsify.
   * `test/copy.test.ts` refuses a digit anywhere in this file for exactly that reason.
   */
  sentHint: "The link stops working after a short while, so open it soon. If it is not there, look in your spam folder.",

  /* The page the link opens. A `GET` spends nothing — the button is the whole of it [D3]. */
  confirmTitle: "Finish signing in",
  confirmLede: "You opened the link from your email. This is the last step.",
  confirm: "Sign in",
  confirming: "Signing you in…",
  /** The one action an expired link offers. */
  requestNew: "Request a new link",
  /** A link that was already used worked once, so there is somewhere to go rather than something to fix. */
  goToVault: "Go to your sources",
} as const;

/* ── The step-up warning  ─────────────────────────────────────────────────────── */

const stepUp = {
  title: "Confirm it is you",
  description:
    "Google will ask you to sign in again before this can happen. It is the same account you are already signed in with.",
  cancel: "Not now",
  confirm: "Continue to Google",
  footnote: "You will come back to this screen. Nothing happens until you confirm it here again.",
  /** Said on arrival back, because nothing is replayed — the write is still the person's click. */
  // True whether Google confirmed you or you pressed Cancel there: a refused step-up returns a
  // person who still holds a session to the same screen [`auth.controller.ts`, `callback`], and
  // "signed in again" would then be a claim about something that did not happen.
  resumed: "You are back from Google. Nothing has happened yet — try again to finish.",

  /**
   * **Confirming without leaving the page**. The warning §8
   * asks for is still said first; what changed is that neither door navigates this page away, so the
   * sentence can promise what the old one could not — that what was typed stays.
   */
  doorsDescription: "Before this can happen, confirm it is you. What you have typed here stays as it is.",
  google: "Continue with Google",
  email: "Email me a link",
  /** The other door, as a line of text under the one primary button. */
  orGoogle: "or continue with Google",
  orEmail: "or email me a link",
  googleWaiting: "Finish in the Google window. This page carries on by itself when you are done.",
  googleBlocked: "Your browser did not open the Google window.",
  googleAgain: "Open the Google window again",
  /** The full-page fallback, with the one cost it has said out loud before the click. */
  inThisTab: "Continue in this tab instead",
  inThisTabCost: "This page will reload, and what you typed here will be lost.",
  emailSending: "Sending…",
  emailSent: (to: string) => `We sent a link to ${to}. Open it in this browser — this page carries on by itself.`,
  emailAgain: "Send another link",
  /** The step-up link's own line for `email_sign_in_unavailable` — no Google advice, the Account may lack it. */
  emailUnavailable: "Email links are not switched on for this server.",
  confirmedTitle: "Confirmed",
  /** Nothing is replayed, so the sentence hands the click back rather than implying it happened. */
  confirmed: "It is you. Press the button again to finish — nothing has happened yet.",
  close: "Close",

  /**
   * A gated screen whose window has already run out asks **in place of its form**, before anything is
   * typed [`screens/step-up-first.tsx`]; the form appears once it is confirmed.
   */
  firstTitle: "First, confirm it is you",
  firstLine: "A setup code lets a computer read your files, so we check it is you before you make one. Then you choose what it can read.",
  firstConfirmed: "Confirmed. Now choose what this device can read.",

  /**
   * `/confirm/email?token=…` — the page the step-up link opens. It confirms as it opens, so it says
   * one line and offers nothing to press: the tab the person came from is where they continue.
   */
  linkTitle: "Confirm it is you",
  linkConfirming: "Confirming…",
  linkDone: "Confirmed. Go back to your Moat8 tab — it has carried on.",
  /** The link is not spent by this: it still works in the browser that asked, until it expires. */
  linkOtherBrowser: "This link was asked for in another browser. It still works there — open it in that browser.",
  linkSignedOut: "You are not signed in in this browser. Open the link in the browser where you asked for it.",
  linkExpired: "This link has expired. Go back to your Moat8 tab and ask for a new one.",
  linkUsed: "This link was already used. Go back to your Moat8 tab.",
  linkInvalid: "This link is not valid. Go back to your Moat8 tab and ask for a new one.",

  /** `/confirm/done` — where the Google window lands. */
  /** Said only when the window could not close itself — a browser that refuses a script's `close()`. */
  windowDone: "Confirmed. Go back to your Moat8 tab.",
  windowReason: {
    google_cancelled: "You cancelled at Google, so nothing changed. Close this window and try again.",
    google_failed: "Google did not confirm it, so nothing changed. Close this window and try again.",
    rate_limited: "Too many tries just now. Wait a moment, then try again.",
    other_account:
      "That was a different Google account, so nothing changed. Close this window and choose the account you signed in with.",
    signed_out: "You are no longer signed in in this browser. Close this window and sign in again.",
  } satisfies Record<StepUpWindowReason, string>,
} as const;

/* ── / — Sources  ─────────────────────────────────────────────────────── */

/**
 * Two words, and there is no third.**.
 *
 * Keyed by the wire enum so a state added to `DASHBOARD_CONNECTION_STATES` is a **compile error
 * here** rather than a card that renders nothing. `disconnected` is absent from the wire because it
 * has no card at all, which is why it is absent from this map without a comment saying so at each
 * call site; `connecting` for the same reason.
 */
const CONNECTION_STATE_WORD: Record<DashboardConnectionState, string> = {
  active: "Connected",
  needs_reconnect: "Reconnect needed",
};

const quotaSelection = {
  title: "Choose sources to keep updating",
  direction: (plan: string) => `Your sources exceed the ${plan} limit. Choose which sources will keep updating.`,
  action: "Choose sources", back: "Back to sources",
  // On Free the choice is fixed and a paused source cannot resume or reconnect, but disconnecting a
  // kept source frees its place for a new one. It used to say the choice could never change at all.
  once: "The others will be paused and their saved files kept. While you stay on Free, this choice cannot be changed and paused sources cannot be resumed. Disconnecting a source frees its place for another and deletes its files. Pro resumes all paused sources.",
  count: (selected: number, limit: number) => `Selected ${selected} of ${limit}`,
  confirm: "Confirm selection", saving: "Checking selection…",
  refreshRequired: "We could not check whether your choice was saved. Try again before confirming.",
  paused: "Paused on your plan", kept: "Saved files are kept. Get Pro to resume updates.",
  keep: (source: string, account: string | null) => `Keep ${source}${account === null ? "" : ` — ${account}`}`,
};

const sources = {
  oldestRetainedDay: (day: string) => `Oldest retained day: ${day}.`,
  archiveQueued: "History import is queued.",
  archiveCold: "History import will continue when a Device syncs.",
  archiveReading: "Importing history…",
  archivePaused: "History import is paused and will retry.",
  archiveCompleted: "History import completed.",
  rereadQueued: "History reread is queued.",
  rereadCold: "History reread will continue when a Device syncs.",
  rereadReading: "Rereading history…",
  rereadPaused: "History reread is paused and will retry.",
  rereadCompleted: "History reread completed.",

  title: "Sources",
  lede: "Where your files come from, and whether they are arriving.",

  stateWord: (state: DashboardConnectionState, tariffPaused = false): string => tariffPaused ? "Paused" : CONNECTION_STATE_WORD[state],

  /**
   * A pure function of two timestamps and nothing else, so it
   * cannot drift from what happened. The three branches are chosen in `dashboard/connection-line.ts`;
   * these are the sentences they choose between.
   */
  readFailed: (sourceName: string) => `We could not read ${sourceName} on the last try. We keep trying.`,
  lastRead: (relative: string) => `Last read ${relative}.`,
  neverRead: "Not read yet.",

  /**
   * **The fourth branch: a read that is happening right now**.
   *
   * Three sentences and not one, because there are three honestly different things to say and the
   * difference is what a person is here for:
   *
   * - **No count yet.** The listing is walking and the Source has yielded nothing — which is the
   *   ordinary state of a corpus that has to be sorted before it can be listed. The only number
   *   anybody has is the requests we have made, so that is the number said. Inventing a `0 items`
   *   here would be inventing the one number nobody has.
   * - **A count and no total.** A walk yields as it goes and never learns a corpus size, so this
   *   sentence stops where the knowledge does.
   * - **Both.** The one sentence with a denominator, and it is a **coverage** statement — *how much
   *   of what we just listed do we hold* — which is why it is allowed to be `104,218 of 104,220`
   *   forever on a quiet corpus rather than being forced to close.
   *
   * ⚠ **No percentage, in any of them.** `done / of` is trivially computable and the moment it is on
   * screen it is a promise about an end time this system cannot make. The two numbers say everything
   * the fraction would and imply nothing extra.
   *
   * The unit noun is *items* and is deliberately generic: the runtime computes this for every Source
   * and no plugin participates, so a per-Source noun is a word one Source would be wrong about.
   * *Files* is not available either — a Source object may become several files, and the file count is
   * its own line.
   */
  readingRequests: (requests: string) => `Reading now — finding what is there, ${requests} requests so far.`,
  readingCount: (done: string) => `Reading now — ${done} items so far.`,
  readingCoverage: (done: string, of: string) => `Reading now — ${done} of ${of} items.`,
  /**
   * **Recency, never a verdict**. v1 ships the moved-at instant and no stall
   * judgement: a fixed threshold fires on a legitimate budget pause, and the honest test judges
   * lateness against this Connection's own observed durations, which is its own ticket. So this
   * clause says when the number last moved and says nothing about whether that is good.
   */
  readingMoved: (relative: string) => `Most recently ${relative}.`,

  /** The count is the whole of it. */
  fileCount: (formatted: string, exact: number) => (exact === 1 ? `${formatted} file` : `${formatted} files`),
  noFiles: "No files yet",

  /**
   * ⚠⚠ **What the archive actually holds, said as two dates and nothing else**. Shown only where the two genuinely differ, and it appears once.
   *
   * The failure this sentence exists to prevent is a Vault that quietly presents as complete: a
   * person asks for twelve months, the source serves ninety days, and their agent then answers
   * *"there is nothing there about that"* about a conversation that exists. Nothing is broken, no
   * read failed, and the only thing missing is a sentence.
   *
   * ⚠⚠ **It states a date and never a cause, and that is a rule rather than a style.** Not the
   * provider's plan, not a limit, not a retention policy. We cannot read any of those, and a young
   * source, a channel somebody was invited to last month, and a provider withholding old history all
   * produce the same true sentence while needing three different diagnoses — two of which we would
   * get wrong. Telling a person something about their own billing that we inferred is worse than
   * telling them the date.
   *
   * ⚠ **Second person for the half that is theirs, and no verdict on either half.** *You asked for*
   * names the setting the person themselves chose, which is what makes the sentence actionable
   * without instructing anyone: the horizon is on this source's own settings, one screen away. It
   * does not say *short*, *incomplete*, *missing* or *only* — the archive is exactly what it is, and
   * an adjective would be the judgement the date already lets the person make.
   *
   * The dates arrive from `format/intl.ts`, generated rather than authored, so the sentence carries
   * no month name of its own.
   */
  archiveReachesBack: (from: string, requested: string) =>
    `This source's archive reaches back to ${from}. You asked for ${requested}.`,

  /**
   * `dashboard/vault-line.ts` picks
   * one, this file says it. The collective noun is *sources*. Rejected: transcribing §1.3 verbatim, which would put a banned word in the largest
   * sentence on the home screen.
   *
   * *Healthy* appears nowhere, in any variant: it asserts a check we only perform while a Device is
   * running.
   */
  vaultNeedsReconnect: (needing: number, total: number, sourceName: string | null) =>
    sourceName === null
      ? `${needing} of ${total} sources need reconnecting.`
      : `${needing} of ${total} sources needs reconnecting — ${sourceName}.`,
  vaultCold: "No computer is collecting your files right now. Nothing is being read until one is running.",
  vaultReadFailed: (failing: number, total: number) =>
    `We could not read ${failing} of ${total} sources on the last try. We keep trying.`,
  vaultAllConnected: (total: number) => `All ${total} sources are connected.`,

  /**
   * **The empty state is the real screen, empty**  — two invitations in order, and no
   * wizard. The first one has no control in pass 1 because the route that creates a source is pass
   * 2's; saying so plainly beats a button that leads nowhere (map, standing rules).
   */
  /** The way in, from the header of a screen that already has sources on it. */
  add: "Add a source",

  /**
   * **The empty state is still the real screen, empty — and its two invitations are now one door**.
   *
   *  The two invitations are the
   * same two steps in the same order, and asking somebody to hold that order in their head while
   * looking at two equal-weight links is the part that reads as work. They are `/start` now — one
   * action, and the order lives in the screen behind it.
   *
   * The **first** half of §2.3 is untouched, and it is the half that mattered: this is the Sources
   * screen with real emptiness on it, under §1.3's line already saying that no computer is
   * collecting. Nothing takes the screen hostage and nothing is a modal.
   *
   * ⚠ **The first sentence used to end *"Adding one is not available yet"***, which was true in pass
   * 1 and became a lie the moment `/sources/new` existed. `test/copy.test.ts` now refuses that
   * phrasing anywhere in this file, because a sentence that goes stale by somebody else finishing
   * their work is nobody's job to notice.
   */
  empty: {
    title: "Nothing is connected yet.",
    lede: "This is where your sources will appear. Connect one, install Moat8 on a computer to receive the files, and they start arriving.",
    action: "Set up your Vault",
  },

  /** After several consecutive poll failures, one quiet line and nothing else. */
  notUpdating: "Not updating right now.",
} as const;

/* ── /start — first run  ────────────────────────────────────────────────────────── */

/**
 * Two steps and a finish, and both steps are *facts about the Vault* rather than places in a
 * remembered journey — `dashboard/setup.ts` derives which one is current from the same two reads the
 * rest of the app makes. Nothing here is a promise about access, retention or deletion, which is why
 * every string below is a literal and none of them is a function.
 *
 * ## The order is connecting first, and it is the owner's reversal
 *
 * The prototype asked for the install first. Nothing has
 * been shown to work at that point, so the first thing the product does is ask for a download. So a
 * source is connected first, and the app is asked for once there is something for it to deliver.
 *
 * ## The step numbers are not in these strings
 *
 * `test/copy.test.ts` refuses a digit anywhere in this file, and it is right to: the rail renders
 * its own ordinals from the position of the step, so a third step added later renumbers itself
 * rather than being renumbered by hand in two places that then disagree.
 */
const start = {
  title: "Set up your Vault",
  lede: "Choose a plan, connect a source, then add your computer.",

  /** The rail. Short enough to survive the narrow layout, where only the current one is shown. */
  stepPlan: "Choose a plan",
  stepSource: "Connect a source",
  stepComputer: "Add your computer",
  /**
   * **Read out, never drawn.** A finished step swaps its ordinal for a check mark, and a check mark
   * is decoration — `aria-current` says which step you are *on* and says nothing about the ones
   * behind it. This is that missing half, in a visually hidden span.
   */
  stepDone: "Done",

  source: {
    title: "Connect your first source",
    lede: "Start with the account you use most. You will be sent to it to give Moat8 permission, and brought back here.",
    action: "Connect",
    /**
     * The prototype's *What happens next*, kept because it is the sentence that makes the download
     * on the next step feel like a step rather than an ambush.
     *
     * It is shown **only while nothing is connected**. Once the step has a list on it, `Next` is the
     * sentence — a paragraph about a step a person can now simply take is filler.
     */
    nextTitle: "What happens after that",
    nextItem: "You install Moat8 on a computer with one setup code. Your files start arriving there.",

    /**
     * **The step once it has something on it**. Different title and lede rather than one
     * pair that fits both: *Connect your first source* is a lie the moment there is a second, and
     * the lede's promise of being *brought back here* has already been kept by then.
     */
    listTitle: "Your sources",
    listLede: "Connect as many as you want. You can add more later.",
    /**
     * The accent on this step, and it stays on *adding* rather than moving to `Next` — connecting
     * sources is what the step is for, and a person who has one is much more likely to want a second
     * than a person who has none is to want to stop.
     */
    addAnother: "Add another source",
    /** Outlined, not accent. It appears only once something is connected. */
    next: "Next",
  },

  computer: {
    title: "Install Moat8 on your computer",
    lede: "Moat8 writes your files into a folder on a computer you control, and your agents read them from there. Nothing arrives until one is running.",
    codeTitle: "Then link it",
    /** Shown while a code is out and no computer has arrived yet. */
    waitingTitle: "Waiting for your computer",
    waiting: "Use the code on that computer. This page notices when it arrives.",
    waitingElsewhere: "A code is already waiting to be used. Use it on the computer you want to add.",
    seeCodes: "See your codes",
  },

  /**
   * The last step. *You are set up* is said only once a computer has said files are on
   * its disk; until then the step is *Almost there* and lists what is true so far, one line per
   * fact. Each unfinished line is phrased as not-yet, so the sentence carries the state and the
   * mark beside it is decoration.
   */
  done: {
    title: "You are set up",
    lede: "Your files are in your computer's Vault folder, and your agents read them from there.",
    waitingTitle: "Almost there",
    waitingLede: "Moat8 reads your sources, and the app on your computer writes the files into its folder while it runs. This page notices when they arrive.",
    sourceCheck: "A source is connected.",
    /** Linked, not *receiving*: that was the old line's claim, and a linked computer may have nothing yet. */
    computerCheck: "A computer is linked.",
    runningCheck: "Moat8 is running on it.",
    notRunning: "Moat8 is not running on it right now.",
    /** Said while `not-running`: the desktop app, or the command line's background service. */
    startIt: "Open the Moat8 app on that computer. From the command line, keep it running in the background:",
    readCheck: "Your sources have been read.",
    reading: "Reading your sources.",
    filesCheck: "Files are on your computer.",
    filesComing: "Waiting for the first files to reach it.",
    action: "Go to your sources",
    /** A second computer — the desktop app's first-run screen sends a person here for a code. */
    anotherComputer: "Set up another computer",
  },

  /** Leaving is a navigation, not a dismissal — there is no flag to set and nothing to remember. */
  skip: "I will finish this later",
} as const;

/* ── The half-finished setup notice  ────────────────────────────────────────────── */

/**
 * **One notice, two sentences, and it only speaks when exactly one half is missing**.
 *
 * The prototype ranked three page-level banners and rendered only the top one, on the argument that
 * conditions which are not independently actionable teach people to read past the slot. This app has
 * one candidate for that slot and no others: failures have their own three placements,
 * the poll is silent by design, and the Vault line is the server's ranking already. So there is no
 * ranking here — there is one notice, and the ranking that mattered is that it **does not appear on
 * an untouched Vault**, where the empty Sources screen is the invitation.
 *
 * It is what makes the flow survive the trip to a provider. Connecting lands on `/sources/:id`, not
 * back on `/start`. so
 * without this the second half of setup would be something a person has to go looking for.
 *
 * **Neither sentence claims anything is being read.** A Vault with no computer is not read at all, which is what §1.3's cold line already says on the same
 * screen; a notice saying *your sources are syncing* over that line would be the app contradicting
 * itself in two paragraphs.
 */
const setupNotice = {
  needsComputer: "Your source is connected. Install Moat8 on a computer and your files start arriving on it.",
  needsComputerAction: "Add your computer",
  needsSource: "Your computer is ready and nothing is connected to it yet.",
  needsSourceAction: "Connect a source",
} as const;

/* ── /sources/new — the catalog  ──────────────────────────────── */

/**
 * **Why a catalog entry cannot be connected right now, keyed by the wire's own union.**
 *
 * `Record<SourceUnavailableReason, …>` so a third reason added to `packages/contract` is a compile
 * error here rather than a card with a missing sentence — the same discipline `FAILURE_SENTENCE`
 * has, for the same reason.
 *
 * Both branches exist because a card with **no button** must say why, in a sentence a person can
 * act on or knowingly ignore. Spec's own settled argument, at `sources.tsx`: never a *disabled*
 * button, which claims the ability exists and is momentarily unavailable.
 */
const SOURCE_UNAVAILABLE_SENTENCE: Record<SourceUnavailableReason, () => string> = {
  /**
   * The Source exists and this version of Moat8 has no way to add it yet. A sentence and **not** a disabled button, which is `sources.tsx`'s settled rule: a disabled
   * button claims the ability exists and is momentarily away.
   *
   * It says *this version* because that is the true thing and it is the only one a person can act
   * on — waiting for an update is a real action; changing a setting is not. It deliberately does not
   * name the AuthKind, the flow or anything else about why: the SPA is told `connect_via: null` and
   * nothing more, which is the boundary this reason exists to keep.
   */
  not_connectable: () => "This one cannot be added in this version of Moat8 yet. Nothing you do here will change that.",
  // Reachable in any deployment: Google's client pair is required outside development, but the
  // Fathom, Jira and Notion pairs are optional everywhere [`config.schema.ts`], so a server without
  // one serves this card. Deliberately not softened into "try again later" — nothing the person
  // does will help. The catalog puts such cards after every Source that can be added.
  not_configured: () => "This one is not set up on this server. Nothing you do here will change that.",
  // An experimental Source the operator switched off, or whose fork
  // class failed to import. The spec's own sentence, verbatim — short, because the fix is not this
  // person's to make either.
  switched_off: () => "Temporarily unavailable.",
};

const sourceNew = {
  title: "Add a source",
  lede: "Choose where Moat8 should read from. You can add more later.",

  /**
   * The production truth until the first live Source ships.**
   * `/sources/new` states it and never renders a blank grid.
   */
  empty: "There is nothing to add yet. Sources appear here as they are switched on.",

  searchLabel: "Search sources",
  searchPlaceholder: "Search sources…",
  noMatch: (query: string) => `No source matches “${query}”.`,

  connect: "Connect",
  connectAnother: "Connect another",
  connectWithPro: "Connect with Pro",
  /** Counted in the browser from the sources already added; it ranks nothing and decides nothing. */
  alreadyAdded: (accounts: number) =>
    accounts === 1 ? `You have added ${accounts} account` : `You have added ${accounts} accounts`,

  unavailable: (reason: SourceUnavailableReason): string => SOURCE_UNAVAILABLE_SENTENCE[reason](),

  /**
   * **The experimental mark**  — the served
   * `experimental` flag, rendered as a group after the verified Sources, a tag on each card (repeated
   * on the connect screen) and RnD's one-line tip as the tag's hover title.
   */
  experimentalHeading: "Experimental",
  experimentalTag: "experimental",
  experimentalTip: "Works, but hasn't been verified with live customer data yet. Verified Sources are recommended.",

  /** The tile that asks for a Source the catalog lacks. */
  request: {
    tileTitle: "Missing a source?",
    tileLine: "Tell us what to add.",
    open: "Request",
    title: "Request a source",
    description: "Which source should we add?",
    fieldLabel: "Source",
    /** The one suggestion row when nothing matches: the person's own text, trimmed. */
    useOwn: (typed: string) => `Use “${typed}”`,
    noteLabel: "What would you use it for?",
    noteHint: "Optional",
    /** The typed text names a list entry a served Source already syncs. */
    covered: (name: string, via: string) => `You can already sync ${name} via ${via}.`,
    connectCovered: (via: string) => `Connect ${via} →`,
    /** The note's label while that notice shows — the note is then required. */
    coveredNoteLabel: (via: string) => `Why isn't ${via} enough?`,
    coveredNoteHint: "Required",
    /** The second line of a covered entry's suggestion row. */
    via: (via: string) => `via ${via}`,
    cancel: "Cancel",
    confirm: "Request",
    /** The dialog after *Request*. No promise of a reply — nobody answers these. */
    sentTitle: "Request sent",
    sentLine: "Thanks — we'll use it to decide what to build next.",
    sentOk: "OK",
  },

  /**
   * **A promise, and its fact is the Source's own declared grant**. It is a served boolean rather than anything computed here,
   * because the claim is about what will be *asked for* at the provider and only the plugin knows.
   *
   * The unhappy branch is not softer. A Source that can do more than read gets the honest sentence,
   * which is the entire reason the claim is derived rather than typed.
   */
  readsOnly: "Moat8 only reads from this. It cannot change or delete anything inside it.",
  canWrite: "This one can change things inside the account, not only read them.",
} as const;

/* ── /sources/new/:sourceType — the form and the consent, on one screen  ───── */

/**
 * **Why a write against a source was refused**, keyed by the contract's `details.reason` union.
 *
 * Which parses it or answers `null`. because a second place to write
 * *"that didn't work"* is a second place for it to drift.
 */
const CONNECTION_REFUSED_SENTENCE: Record<ConnectionRefusalReason, () => string> = {
  // The screen offered something the state does not allow — a reconnect on a source that is already
  // being set up, most likely. The honest instruction is to look again rather than to retry.
  invalid_transition: () => "That cannot happen to this source right now. Go back and look at it again.",
  source_not_available: () => "This one cannot be added right now. Go back and see what it says.",

  // ── The five that arrive with pasting a key rather than signing in  ────────────
  //
  // ⚠ None of them may name the thing that was pasted by its wire name. *Key*
  // is the word the connect screen uses for it.

  // The screen offered the wrong half of the connect path — a source that is added by pasting,
  // reached through the sign-in route, or the reverse. The server names the right one in `details`;
  // this map is keyed on the reason alone, so the sentence sends the person back rather than
  // pretending to know which screen they should be on.
  wrong_connect_path: () => "This one is added a different way. Go back to the sources list and start again from there.",
  // The paste reached the other end and was turned down. Almost always a partial copy.
  token_rejected: () =>
    "That key was not accepted. Check that you copied the whole of it, and that it is the one this source asks for.",
  // Genuinely different from the one above, and the difference is the repair: the key is real, the
  // install behind it is short of something. Saying *that key is wrong* here sends a person to
  // re-copy a key that was never the problem.
  token_missing_scopes: () =>
    "That key works, but it does not allow everything this source needs to read. Go through the steps again and " +
    "allow all of them.",
  // The same event `CONNECT_FAILURE_SENTENCE` names, arriving as a refusal instead of a return — so
  // it says the same thing, and for the same reason it names no second account: the one that was
  // just offered is not on the wire and must not be put there.
  different_account: () =>
    "That belongs to a different account from the one this source was set up with. Add it as a source of its own " +
    "instead.",
  already_connected: () =>
    "That account is already set up here. Open it from your sources and reconnect it, rather than adding it again.",

  // ── The ones a database login adds  ─────────────────────────────
  //
  // Mid-list, not at the tail. These are the host-free floors, since this map
  // is exhaustive over the union; the database form says `host_unreachable` with the port it holds
  // (`databaseConnect.refused`). The spec's drafts, with *connection* — a banned word here — written
  // around: *reachable from the internet*, *the pooler*, *the server answered*.
  host_refused: () =>
    "This host resolves to a private, local or reserved address, which Moat8 does not connect to. Use a public " +
    "address, or connect through an SSH tunnel.",
  host_not_found: () => "This host name could not be resolved.",
  host_unreachable: () =>
    "Moat8 could not reach this host on that port. The database must be reachable from the internet, or connect " +
    "through an SSH tunnel.",
  // TLS [§5.5, §8.4]. `tls_unavailable` is the direct sentence: the bastion's, *choose No TLS*, arrives
  // with the tunnel. The database form names the typed host in `tls_name_mismatch`.
  tls_unavailable: () => "This server does not offer TLS. Enable TLS on the server, or connect through an SSH tunnel.",
  tls_untrusted: () =>
    "The server's certificate is not signed by a CA Moat8 trusts. Enable Use a custom CA and add your provider's CA certificate — the root, " +
    "an intermediate alone is not enough.",
  tls_name_mismatch: () =>
    "The certificate is not issued for this host. Type the host name the certificate is for, or choose Verify " +
    "certificate only.",
  // The tunnel [§6.6, §8.4]. The host-key refusal is really a question — the database form draws the
  // bastion's fingerprint with *Trust and connect* — so its floor here says only what to do.
  ssh_unreachable: () => "Moat8 could not reach the SSH server. It must accept SSH from the internet.",
  ssh_penalised: () => "The SSH server is refusing Moat8 for a moment after failed logins. Wait a minute, then try again.",
  ssh_host_key_unconfirmed: () => "Moat8 does not know this SSH server yet. Check its fingerprint, then trust it to go on.",
  ssh_key_refused: () => "The SSH server refused Moat8's key. Check the line in authorized_keys for this user.",
  ssh_forward_denied: () =>
    "The SSH server would not open a path to the database. Check permitopen and AllowTcpForwarding, and that the " +
    "SSH server can resolve the database host.",
  ssh_target_unreachable: () => "The SSH server could not reach the database host.",
  login_rejected: () => "The user name or password is wrong.",
  login_refused_by_pooler: () =>
    "The pooler refused this login. Check the user name, the password and the database name.",
  login_not_allowed: () =>
    "Check the user name, then pg_hba.conf or your provider's network rules: the server does not accept this login " +
    "from Moat8.",
  login_timed_out: () =>
    "The server answered but did not finish the login. If this is a pooler, its database may be down.",
  database_not_found: () => "There is no database with this name.",
  database_not_allowed: () => "This user may not connect to this database. Grant it CONNECT — see the guide.",
  // The version is the contract's, so the promise has one author and this file carries no digit.
  server_too_old: () => `Moat8 needs PostgreSQL ${POSTGRES_MINIMUM_MAJOR_VERSION} or later.`,
  nothing_readable: () => "This user can read no tables here. Grant it SELECT — see the guide.",

  /**
   * ⚠ **The one refusal whose real sentence is the *server's*, and this is only the floor**. The screen that can act on it — the settings panel, which holds the
   * document that was refused — renders `ApiFailure.narrowingWarning()` verbatim in a confirmation
   * and offers to send the same write again. This entry is what any *other* caller says, and it
   * says the two true things a screen with nothing to confirm can say: nothing was changed, and the
   * place to do it is where the setting is.
   */
  horizon_narrowing_requires_confirmation: () =>
    "Nothing was changed. Shortening how far back a source reaches deletes files, so it has to be confirmed where " +
    "the setting is.",
  /**
   * ⚠ **Its real sentence is the server's, and this is only the floor**. The route authors the takeover warning with the other service's host in it,
   * and the connect screen renders that verbatim beside *Connect anyway*
   * (`ApiFailure.takeoverWarning()`). This is what a caller with nothing to confirm says — or a
   * refusal whose warning did not parse: the same warning without a host, in the spec's words.
   */
  webhook_in_use_requires_confirmation: () =>
    "Another service receives this account's messages right now. Connecting here takes all of them away from it: " +
    "from now on they come only to Moat8, and that service stops receiving anything.",
  /**
   * The account is live in another Vault and its provider delivers to one place only
   * [telegram-connector spec Further Notes, *Copy*]. It says nothing about that Vault, because the
   * server told it nothing.
   */
  connected_in_another_vault: () =>
    "That account is already set up in another Moat8 Data Vault, and it can deliver its messages to only one. Disconnect " +
    "it there first.",
  /**
   * ⚠ **A sentence no screen here can reach, kept honest anyway**. A source whose catalog row says it cannot be repaired draws no *Reconnect* on its
   * card and no repair panel on its page, so nothing in the SPA offers the write this refuses — and
   * the source's own served note has already said what to do. This is what any other caller reads,
   * and it says the one true thing: a new key cannot go into this one.
   */
  not_repairable: () => "This one cannot be reconnected. Remove it and add it again.",
  /**
   * ⚠ **A sentence no screen here can reach, kept honest anyway**. The
   * connect form only draws a name field when the catalog row says `account_nameless: true`, so
   * nothing built here can send a name for a Source that did not ask for one. This is what a
   * hand-made request reads instead.
   */
  name_not_allowed: () => "This source names its own account. Remove the name and try again.",
  /** Its mirror: the form draws a required name field for such a Source, so again only a hand-made request. */
  name_required: () => "This source can't name its account. Give it a name and try again.",
};

const sourceConnect = {
  back: "All sources",
  title: (sourceName: string) => `Add ${sourceName}`,

  /** What happens next, before it happens. */
  whatHappens:
    "You sign in with the account you want Moat8 to read from, and come straight back here. Nothing is read until you do.",
  submit: "Continue",
  submitting: "Taking you there…",

  /* ── The paste path — keyed on `connect_via` and never on a source type  ────────── */

  /**
   * ⚠ **There is no *Test key* button, and this is the reason there is not**: the
   * probe runs before any write, so *Connect* **is** the test. A second button doing the same call
   * for a smaller outcome would be a second home for the refusal copy.
   */
  connect: "Connect",
  connecting: "Checking it…",

  /**
   * The generic label for the one field a source with no install guide still needs — the Fixture is
   * one. A source whose key needs no instructions is a source with no instructions to render, not a
   * source that cannot be added.
   */
  keyLabel: "Key",

  /**
   * Above the list the refusal names. The list itself is the **source's** own words, through
   * `ApiFailure.missingGrants()` — the names belong to the provider, and a screen that knew them
   * would be this app learning what one provider is.
   */
  missingGrants: "Missing:",
  /** The button beside a block an install step says to paste. */
  copyBlock: "Copy",

  /**
   * ⚠ **The two buttons under the server's takeover warning, and the only words here that are ours**. The warning itself is
   * the route's, rendered verbatim through `ApiFailure.takeoverWarning()`. *Connect anyway* re-sends the
   * same form with the confirmation; *Cancel* withdraws the question and sends nothing.
   */
  takeover: {
    confirm: "Connect anyway",
    cancel: "Cancel",
  },

  /**
   * **The honest sentence a form that cannot be drawn says, and it offers no button**.
   *
   * The closed field vocabulary is `string`, `secret`, `number`, `boolean`, `enum`; a registered
   * Source with a required setting outside it cannot be filled in from this screen, and inventing a
   * widget for it in a hurry is how a person submits something the server then refuses. Nothing
   * declares one today — this is the branch that exists so the day one does, the screen says so.
   */
  unrenderable: "This one needs a setting this page cannot ask for yet. Nothing has been added.",

  /** react-hook-form's message for a field the schema marks required. Said at the field, not above it. */
  fieldRequired: "Fill this in.",

  /*
 * ── Own OAuth client — drawn when the catalog says `needs_own_oauth_client`. No provider word here: the guide beside these fields is the plugin's own. ──
 */

  redirectUriLabel: "Redirect URL",
  redirectUriHint: "Paste this into the app's own redirect setting.",
  clientIdLabel: "Client ID",
  clientSecretLabel: "Client secret",

  /*
 * ── Instance address — drawn when the catalog says `needs_instance_address`. Sealed with the key; there is no way to change it later. ──
 */

  addressLabel: "Address",
  addressHint: "The public address it opens at, starting with https.",

  /* ── The name — asked only when the account means nothing to a person  ── */

  nameLabel: "Name",
  nameHint: "How it shows in your sources.",
  /**
   * ⚠ **`Fathom 2`, not `Fathom connection 2`**. This file
   * may not say *connection*. so the owner's template lost a word. The number is an argument, so the
   * no-digit rule holds.
   */
  nameDefault: (sourceName: string, n: number): string => `${sourceName} ${n}`,

  refused: (reason: ConnectionRefusalReason): string => CONNECTION_REFUSED_SENTENCE[reason](),
} as const;

/* ── The database form — the `direct_connection` path  ── */

/** The CA's ceiling is the contract's, in bytes; the sentence says it in KiB, as the spec does. */
const KIB = 1024;

/** A pasted CA that is not one, per reason the field can tell (§5.3) — the contract's four. */
const CA_REFUSED_SENTENCE: Record<DatabaseCaRefusal, string> = {
  too_large: `That is more than ${MAX_DATABASE_CA_BYTES / KIB} KiB. Paste the CA certificate alone.`,
  no_certificate: "No certificate here. Paste the PEM text, from -----BEGIN CERTIFICATE----- on.",
  private_key: "That is a private key. Paste the CA certificate — never a key.",
  not_a_certificate: "Every block here must be a certificate.",
};

/**
 * **The database form's own words**, keyed on the connect path and never on a Source: what is about
 * the database's engine — the guide, the password's label and hint — is the plugin's, served as
 * `install`. The spec's drafts, with *connections* (banned here) written as *reachable*.
 */
const databaseConnect = {
  direct: "Your database must be reachable from the internet.",
  hostLabel: "Host",
  portLabel: "Port",
  databaseLabel: "Database",
  userLabel: "User",

  hostPasteHint: "You can also paste a PostgreSQL URL here to fill in the other fields.",
  hostSshHint: "Use the database address as seen from the SSH server, for example localhost.",
  pasteFilled: "Database details filled from URL.",
  pasteUnreadable: "Moat8 can't read this string. Fill in the fields.",
  pasteIgnored: "Other settings in the string are ignored.",

  /** A value that is not a port: the field's own rule, said at the field. */
  portInvalid: "Fill in a port number.",

  /**
   * **The TLS section** [§5.1–§5.3]. The mode labels are §5.1's drafts; *No TLS* is offered only
   * through a bastion (§5.2), so off a tunnel it shows only when a pasted `sslmode=disable` put it
   * there, with {@link databaseConnect.tlsOffNeedsBastion} under it.
   */
  tlsLabel: "TLS",
  tlsModes: {
    "verify-full": "Verify certificate and host name",
    "verify-ca": "Verify certificate only",
    encrypt: "Encrypt only, don't verify the server",
    off: "No TLS",
  } satisfies Record<DatabaseTlsModeWire, string>,
  tlsOffHint: "SSH encrypts traffic to the SSH server. Traffic from the SSH server to the database has no TLS.",
  tlsOffNeedsBastion: "Moat8 goes without TLS only through an SSH tunnel. Choose another option.",
  caSwitch: "Use a custom CA",
  caTrustHint: "Moat8 uses standard trusted CAs unless you provide your own.",
  caFileLabel: "Choose a CA certificate file",
  caLabel: "CA certificate",
  caHint: "Or paste the root CA in PEM format, including the BEGIN and END CERTIFICATE lines.",
  caMissing: "Choose a CA certificate file or paste the certificate, or turn off Use a custom CA.",
  caFileFailed: "Could not read this file. Choose it again or paste the PEM certificate.",
  caRefused: (reason: DatabaseCaRefusal): string => CA_REFUSED_SENTENCE[reason],

  /**
   * **The SSH section** [§6.4, §8.8]: the switch, the bastion's three fields, the Vault's key and the
   * line built from the typed database host and port, and the guide's lines. The spec's drafts where it
   * has them; each number arrives as an argument (`dashboard/bastion.ts`), since this file holds none.
   */
  sshSwitch: "Connect through an SSH tunnel",
  /** In place of the direct one. */
  tunnel: "Your SSH server must accept connections from the internet.",
  sshHostLabel: "SSH host",
  sshPortLabel: "SSH port",
  sshUserLabel: "SSH user",
  sshKeyMaking: "Making Moat8's key for this Vault…",
  sshLineLabel: "The line for the SSH server",
  sshSteps: (folderMode: string, fileMode: string): string =>
    `Create a user for Moat8 on the SSH server. Put this line in its ~/.ssh/authorized_keys (folder ${folderMode}, file ` +
    `${fileMode}). Make sure AllowTcpForwarding is not no.`,
  sshKeepQuoted: "Keep the quoted host exactly as written.",
  sshSecondDatabase: 'For a second database behind this SSH server, add another permitopen="…" to the same line.',
  sshFloor: (version: string): string => `OpenSSH ${version} or later.`,
  sshSlowLink: (mbits: number): string => `A link slower than about ${mbits} Mbit/s may not finish a large table.`,
  lockDown: "Lock it down further",
  /** In the block until the bastion's user is typed, as the guide writes it. */
  lockDownUser: "<that user>",
  lockDownPenalty: (version: string): string => `On OpenSSH ${version} or later, PerSourcePenaltyExemptList is there too.`,

  /**
   * **The bastion's host key, to check and trust** [§6.5] — the box a `ssh_host_key_unconfirmed` refusal
   * draws, with the file to check it against named after its type. The spec's drafts.
   */
  hostKey: (fingerprint: string, keyLabel: string, file: string): string =>
    `SSH server fingerprint ${fingerprint} (${keyLabel}). Check it on the SSH server with ssh-keygen -lf ${file}.`,
  hostKeyChanged:
    "The SSH server's host key changed. If you rebuilt or re-keyed it, confirm the new fingerprint. If not, check what " +
    "answers at this address.",
  trust: "Trust and connect",

  /**
   * A refusal, composed with what the form holds (§8.4): the port where the sentence names one, the
   * typed host where the certificate is not issued for it, a word about TLS where the server may
   * require it and *No TLS* was chosen, the bastion's own sentences where the login went through one,
   * and *database* where the generic sentence says *account*. Every other reason is the map's.
   */
  refused: (reason: ConnectionRefusalReason, sent: DatabaseLoginSent): string => {
    // Through a bastion the guard judged the bastion, and the tunnel already encrypts (§8.4). The spec's
    // *encrypts the connection* says a banned word, so it says what the tunnel carries.
    if (reason === "host_refused" && sent.tunnelled) {
      return "The SSH server resolves to a private, local or reserved address. Use its public address.";
    }
    if (reason === "tls_unavailable" && sent.tunnelled) {
      return "This server does not offer TLS. Choose No TLS — the SSH tunnel already encrypts everything it carries.";
    }
    if (reason === "host_unreachable" && sent.port !== null) {
      return (
        `Moat8 could not reach this host on port ${sent.port}. The database must be reachable from the internet, or ` +
        "connect through an SSH tunnel."
      );
    }
    if (reason === "tls_name_mismatch" && sent.host !== null && sent.host !== "") {
      return (
        `The certificate is not issued for ${sent.host}. Type the host name the certificate is for, or choose ` +
        "Verify certificate only."
      );
    }
    if (reason === "login_not_allowed" && sent.tlsMode === "off") {
      return `${CONNECTION_REFUSED_SENTENCE.login_not_allowed()} The server may require TLS.`;
    }
    if (reason === "already_connected") {
      return "That database is already set up here. Open it from your sources, rather than adding it again.";
    }
    return CONNECTION_REFUSED_SENTENCE[reason]();
  },
} as const;

/**
 * What the database form sent when a refusal came back — what its sentences are composed with. The edit
 * form holds no route and may keep the stored TLS, so it sends `null` for each it did not send: each
 * sentence then falls to its host-free floor.
 */
export interface DatabaseLoginSent {
  /** The host typed, or `null` when the form holds none (the edit: the route is not editable). */
  readonly host: string | null;
  readonly port: number | null;
  /** The mode sent, or `null` when the form sent none (the edit kept the stored TLS). */
  readonly tlsMode: DatabaseTlsModeWire | null;
  /** Whether the login goes through an SSH bastion. */
  readonly tunnelled: boolean;
}

/* ── The return from the provider  ────────────────────────────────── */

/**
 * **One sentence per way a connect can fail to finish, and the union is total.**
 *
 * ⚠ **The account argument is the *expected* account and there is no second one.** The contract's
 * own table suggests *"This Connection is linked to `a@b.com`; you signed in as `c@d.com`"* — and the
 * second address cannot be written, because the return carries a reason and nothing else,
 * deliberately. Naming only the account we do know is the honest half of that sentence;
 * `connections.ts` carries the same note beside the schema so neither side invents the other half.
 *
 * The other argument is the **Source's** name from the catalog, when the landing knows which Source
 * it was — only `provider_error` reads it.
 */
const CONNECT_FAILURE_SENTENCE: Record<
  ConnectFailureReason,
  (expectedAccount: string | null, sourceName: string | null) => string
> = {
  connection_tariff_paused: () => "This source is paused on your plan. Your saved files are kept. Get Pro to resume updates.",
  connection_limit_reached: () => "Your Free plan has room for three sources. Remove a source or get Pro, then try connecting again.",
  link_expired: () => "That link no longer works. Start again.",
  // *Start again* is useless advice to somebody sitting in the wrong browser, who would start again
  // there and fail identically — which is why this is a separate code from the one above it.
  wrong_browser: () =>
    "Finish this in the browser you started in. This one did not start it — open Moat8 there and start again.",
  denied: () => "You did not give Moat8 access, so nothing was added.",
  insufficient_scopes: () =>
    "Not everything Moat8 asked for was allowed, so nothing was added. Try again and leave every box ticked.",
  different_account: (expectedAccount) =>
    expectedAccount === null
      ? "That was a different account from the one this source uses. Sign in with the one it was set up with."
      : `This source reads ${expectedAccount}. You signed in as something else — sign in as ${expectedAccount}, or add the other account as a source of its own.`,
  // The account signed in fine and is simply already set up here, on a source that is live and has a
  // card — which is what makes *open it from your sources* an instruction rather than a dead end. It never appears for one that was removed: that account is handed back to the new
  // source instead, so there is nothing to say. The expected account is not named, for the same
  // reason `different_account` only names half its sentence — the one that just signed in is not on
  // the wire, and this one is the same address anyway.
  already_connected: () =>
    "That account is already set up here. Open it from your sources and reconnect it, rather than adding it again.",
  // The person's own OAuth app, refused at the token endpoint.
  oauth_client_rejected: () => "The provider rejected the client ID or secret. Check them and connect again.",
  // It named Google, which stopped being true with the first Source that is not Google's. `/` has no Connection to read a Source from, so it gets the
  // sentence that blames nobody by name.
  provider_error: (_expectedAccount, sourceName) =>
    sourceName === null
      ? "The sign-in could not be finished. Try again."
      : `${sourceName} could not finish this. Try again.`,
};

const connectReturn = {
  /** The one good outcome. It says what happens next rather than congratulating anybody. */
  ok: "That source is connected. Your files start arriving on the next sync.",
  failure: (reason: ConnectFailureReason, expectedAccount: string | null, sourceName: string | null): string =>
    CONNECT_FAILURE_SENTENCE[reason](expectedAccount, sourceName),
  /**
   * Said when the address carries a failure this build cannot name — a newer server, an edited URL.
   * The banner still appears, because *something happened and it did not work* is true and useful;
   * what it does not do is guess.
   */
  failureUnknown: "That did not finish, and nothing was added. Try again.",
  dismiss: "Dismiss",
} as const;

/* ── /sources/:id  ────────────────────────────────────────────────────────── */

/**
 * Two of the reconnect explainer's three sentences, held apart because both repairs say them: what
 * broke, and what does *not* happen. Only the middle one — what fixes it — differs between signing in
 * and pasting a key.
 */
const RECONNECT_WHAT_BROKE =
  "Moat8 can no longer read this account — usually because the permission was withdrawn or it simply expired.";
const RECONNECT_NOTHING_LOST = "Nothing you have already collected is lost.";

/**
 * **A one-time code's deadline, counted down** — the waiting Setup code's row on `/devices` and the
 * pairing link on a Source's page say it the same way, because it is
 * the same fact: something that works once stops working at a time. `span` is generated, never typed.
 */
const STOPS_WORKING_IN = (span: string): string => `Stops working in ${span}`;

const sourceDetail = {
  eyebrow: "Source",
  /**
   * The `<h1>` before the name has arrived. One word stands in for the half-second before the wire supplies it. because a heading that
   * appears and then changes is better than a screen with no heading to navigate by.
   */
  fallbackTitle: "Source",

  whatItIs: "What this is",

  /**
   * **Offered on `needs_reconnect` and on nothing else**.
   *
   * Not on a working source: each authorization spends one of Google's hundred refresh grants per
   * account, so a general *repair* button is one a person presses weekly and which silently evicts
   * their own other sources. Not while one is being set up: the server refuses that transition, and
   * a button that produces a refusal is a label on a `409`.
   *
   * One word for three controls, because it is one act: the sign-in
   * button, the button under a pasted key's field, and the card's link to the page that holds both. While a pasted key is being checked, the button
   * says the connect screen's *Checking it…* — the same probe is running.
   */
  reconnect: "Reconnect",
  reconnecting: "Taking you there…",
  reconnectTitle: "This needs signing in again",
  /**
   * The three things a person needs: what broke, what fixes it, and what does *not* happen. The
   * last is the one people get wrong — reconnecting replaces the access in place and keeps the
   * identity, the choices and the files, so nothing is re-downloaded.
   */
  reconnectExplainer: `${RECONNECT_WHAT_BROKE} Sign in again and it picks up where it stopped. ${RECONNECT_NOTHING_LOST}`,

  /**
   * **The same repair for a source added by pasting a key**. The title is the one the Telegram spec names the section by.
   *
   * ⚠ **The explainer is the sign-in one minus its middle sentence**, and not a new one: *sign in
   * again* is false here, while *what broke* and *nothing is lost* are exactly as true — and the second
   * is the one that matters most, because the only other way out of this state is a disconnect, which
   * deletes the files. What fixes it is the field under it, labelled in the source's own words.
   */
  replaceKeyTitle: "Replace the key",
  replaceKeyExplainer: `${RECONNECT_WHAT_BROKE} ${RECONNECT_NOTHING_LOST}`,
  /**
   * **The same section on a source that still works**  — quiet, because
   * nothing is broken: *what broke* would be false, so only *nothing is lost* is said, and it is exactly
   * as true here. A key that leaked is replaced before any read notices it has died.
   */
  replaceKeyQuiet: RECONNECT_NOTHING_LOST,

  /* ── Choosing what to sync  ─────────────────────────────────────────────────── */

  chooseTitle: "What to collect",
  /**
   * Inheritance, said once and in a person's words: a pick covers what's added to it later, too. It is the sentence that stops somebody re-picking the same thing every time
   * something is added to it — a Drive folder, a Jira site, whatever this Source's tree holds.
   *
   * ⚠ **Source-neutral**: Drive's "Pick folders" named one Source's
   * nouns on a screen every picker shares. Nothing here names a node kind, because the next Source
   * to grow a tree — a Jira project, a Notion page — should not have to reword it again.
   */
  chooseLede: "Pick what to collect. Anything added to a pick later is collected too.",
  /**
   * **The two modes, said as a choice rather than read off an empty tree**. An empty
   * `selection` means the whole account; a person could not previously tell that apart from *nothing
   * chosen yet*, and un-ticking the last box flipped a Source back to everything with nothing said.
   * `chooseEverything` is now the first radio's label and `choosePicked` the second's, and the tree
   * only ever shows under the second.
   */
  chooseEverything: "Everything in this account",
  chooseEverythingHint: "Collect all of it, including anything added later.",
  choosePicked: "Only what I pick",
  /**
   * Nothing ticked in *Only what I pick* would save as *everything* — the exact confusion this
   * toggle exists to remove. Save is disabled instead, and this is the line that says why, next to
   * the button it explains.
   */
  choosePickRequired: "Pick something, or choose Everything in this account.",
  chooseIncluded: "Included because a folder above this one is picked",
  chooseEmpty: "Empty",
  chooseMore: "Show more",
  /** The chevron beside a node's box. The node's name is served data; the verb is ours. */
  chooseOpen: (name: string) => `Open ${name}`,
  chooseClose: (name: string) => `Close ${name}`,
  /** The picked tree's header: explicit picks only, not what they include. */
  chooseSelectedCount: (count: number) => `${count} selected`,
  /**
   * A node's setting holding a value the Source no longer offers — a sort column dropped since it was
   * picked. Kept and said, never swapped for the first option.
   */
  chooseSettingGone: (value: string) => `${value} (gone)`,
  /**
   * ⚠ **A selected thing the provider no longer answers for is kept and reported, never silently
   * dropped**. Dropping it would mean a folder restored from the trash never comes
   * back. Google cannot tell deletion from un-sharing apart, so neither does this sentence.
   */
  chooseUnresolvable: (missing: number) =>
    missing === 1
      ? `${missing} thing you picked is no longer available. It stays picked in case it comes back.`
      : `${missing} things you picked are no longer available. They stay picked in case they come back.`,
  chooseSave: "Save",
  chooseSaving: "Saving…",
  /**
   * **A promise, and its fact is that the write deletes nothing**. It sets
   * a flag; the next read enumerates the narrowed selection and reconciliation removes what did not
   * come back — and a read needs a computer to be running. So the sentence says *will
   * go*, never *has gone*: the files are still on the person's disk when they read it.
   */
  chooseSaved: "Saved. Anything you removed goes from your computers on their next sync.",
  /**
   * ⚠⚠ **A removal takes effect only on a pass that could see the whole account**. Reconciliation removes what a *complete* enumeration did not name, and any part of a
   * read that could not be finished — one channel a token can no longer open, a provider refusing
   * for an hour — defers the whole removal to the next pass that manages it.
   *
   * It is here rather than in a footnote because the alternative is a support ticket every time: a
   * person unpicks four hundred channels, watches the files stay, and has no way to tell a delay
   * from a failure. Said beside the promise it qualifies, so it is read by whoever reads that.
   */
  chooseSavedDeferred: "If a sync cannot read all of it, the removal waits for one that can.",

  /* ── The Source's own settings, and the one write that is gated ─────────────────────────── */

  /**
   * **The Source's own settings, generated from its `config_schema`**. The
   * heading names what the panel is for rather than what it is made of: *Settings* is the word a
   * person uses, `config` is ours.
   */
  history: {
    title: "Reread history",
    starting: "Requesting reread…",
    description: "Reread the available history in this source. This can update or remove previously imported files and cannot recover history Slack no longer serves.",
    next: (time: string) => `Next reread available ${time}.`,
    inactive: "Reconnect this source before rereading history.",
    suspended: "History reread will resume when this Source is allowed to update.",
    refusals: {
      history_unavailable: "This source cannot reread history.",
      history_inactive: "Reconnect this source before rereading history.",
      history_unfinished: "History work is already unfinished. It will continue when a Device syncs.",
      history_cooldown: "You can reread history at the next available time shown below.",
    },
  },
  settingsTitle: "Settings",
  settingsLede: "These belong to this source. Each one explains itself.",
  settingsSave: "Save",
  settingsSaving: "Saving…",
  settingsSaved: "Saved.",
  /** The same honest sentence the connect screen says about a form it cannot draw. */
  settingsUnrenderable: "This source has a setting this screen cannot show yet, so nothing here can be changed.",

  /**
   * ⚠⚠ **The narrowing confirmation, and the body of it is not here**.
   *
   * The **server** authors the sentence about what is deleted, and the screen renders it verbatim
   * from the refusal's own declared field. One author, and it is the route, because the route is
   * what enforces the deletion — a second wording here would be a second, softer warning about the
   * same irreversible thing, and the wording is what the confirmation actually protects.
   *
   * What is authored here is the frame: the heading, and the two buttons. **Two, and no third** —
   * *Narrow it anyway* and *Keep it as it is* — and the destructive one is not the default, which
   * `ConfirmDialog` gives by moving focus to the cancelling action.
   */
  narrowing: {
    title: "This deletes files, and it cannot be undone",
    confirm: "Narrow it anyway",
    cancel: "Keep it as it is",
  },

  /* ── Pairing  ─────────────────────────────────────── */

  /**
   * **The pairing panel's own words are the Source's**, served on the catalog row (`pairing`) — its
   * prompt, its linked line and its three controls — so this screen never names the provider. What is
   * here is only the countdown under the link, which says what the Setup code's row says.
   */
  pairingLinkExpires: STOPS_WORKING_IN,

  /**
   * ⚠ **The switch's confirmation, its two buttons**. The switch's
   * label and the warning the dialog shows are the Source's, served (`pairing.gate_switch`,
   * `gate_off_warning`); the dialog is titled with the label. The spec's *Copy* has no words for the two
   * buttons, so these are words this app already says for the same two acts — *Turn off*, a device's, and
   * *Cancel*, the takeover box's — not new ones. For the owner's copy pass.
   */
  gateSwitch: {
    confirmOff: "Turn off",
    cancel: "Cancel",
  },

  /* ── The group list  ───────────────────────────────── */

  /**
   * **The group list's sentences are the Source's too**: each group's reason and action are resolved by
   * the server, and the footnote and the discarded line are served on the catalog row (`admissions`).
   * What is here is the page's own frame — a word for each state, and the line of times under a group.
   *
   * ⚠ **Neither is in the spec's *Copy***, which names the states and says they are drawn "with generic
   * words": the words are the states' own names, keyed by the wire's closed list so a sixth state is a
   * compile error here. The times line says *since* as the linked line does. Both are for the owner's
   * copy pass.
   */
  groupState: {
    pending: "Pending",
    collecting: "Collecting",
    refused: "Refused",
    stopped: "Stopped",
    removed: "Removed",
  } satisfies Record<AdmissionStateWire, string>,
  groupFacts: (since: string, lastMessage: string | null): string =>
    lastMessage === null ? `Since ${since}` : `Since ${since} · last message ${lastMessage}`,

  /**
   * **A group's one control, *Leave*, and its confirmation**. None of it names the
   * provider: the group is named by the title the server served. It says what stays — nothing is
   * deleted — and how to undo it.
   */
  groupLeave: {
    button: "Leave",
    title: (group: string): string => `Remove the bot from ${group}?`,
    description: "Moat8 stops collecting this group. What it already collected stays. Add the bot again to resume.",
    confirm: "Leave",
    cancel: "Cancel",
  },

  removeTitle: "Remove this source",

  /**
   * **A promise. Which is why there is no keep/delete choice here and no `keep_files` in the body.
   *
   * What is deleted, that it happens on your computers
   * on their next sync, and that nothing changes inside the provider.
   *
   * ⚠ **Split into the clause true of every Source and the ones that are not**. For a Source that cannot be read again, *nothing changes inside the account* and
   * *connecting again downloads everything* are both false, so the screen puts the catalog's served
   * `disconnect_note` where they stand — the words are the plugin's, never typed here. Joined with a
   * space, the pieces read exactly as the sentences did before the split.
   */
  removeFiles:
    "Disconnecting deletes the files this source put into your Vault. They go from your computers on their next sync.",
  removeAccount: "Nothing changes inside the account itself — Moat8 only stops reading it.",
  disconnect: "Disconnect",
  /** The control shows it is working; the screen changes only after the server has said so (§11.6). */
  disconnecting: "Disconnecting…",
  confirm: {
    title: "Disconnect this source?",
    files: "The files this source put into your Vault are deleted. They go from your computers on their next sync.",
    account: "Nothing changes inside the account itself.",
    final: "This cannot be undone.",
    readAgain: "Connecting the same account again downloads everything from the start.",
    /**
     * After the generic clauses, for a database connected with a login  — keyed on the connect path, not the Source. Our key's comment names this site's host,
     * which the page takes from its own address.
     */
    databaseLogin: (siteHost: string) =>
      "You can drop the role you made for Moat8. If you connected through an SSH server no other database here uses, " +
      `delete Moat8's line from its authorized_keys — it ends in ${VAULT_SSH_KEY_COMMENT_USER}@${siteHost}.`,
    cancel: "Keep it",
    confirm: "Disconnect",
  },
} as const;

/* ── The database login, edited in place — the `direct_connection` repair  ── */

/**
 * **The edit form's own words**, keyed on the connect path. On *reconnect needed* the Source's served
 * `repair_note` says what broke and that saving says why (§12.5); these are the form's frame. The
 * spec's drafts where it has them — *Leave empty to keep it.*, *Change TLS*, the new-source line, the
 * *Save* its repair note names — and a title in the manner of *Replace the key*.
 */
const databaseEdit = {
  title: "Change the login",
  /** Under the route, shown read-only through the Connection's name (§8.5). */
  newSource: "Another host, database, user or SSH server is a new source.",
  /** Under the password: absent means keep, on the server. */
  keep: "Leave empty to keep it.",
  /** The folded TLS section: open, the mode and CA go as a whole; folded, what is stored stays. */
  changeTls: "Change TLS",
  /** Saving with nothing typed checks the stored login again — the diagnosis the repair note promises. */
  save: "Save",
  /** Nothing is moved by a save: the same files, the same read position. */
  nothingLost: RECONNECT_NOTHING_LOST,
} as const;

/* ── Moat8's SSH key for this Vault  ────────────────────────────── */

/**
 * **The Vault key panel's words** — the spec's drafts, as written. One key per Vault, the same on every
 * database reached through a bastion, so the panel says so; *Regenerate* keeps the old key working until
 * it is retired, and retiring warns first, because a bastion still holding only the old line stops
 * letting Moat8 in.
 */
const vaultKey = {
  title: "Moat8's key for this Vault",
  sameKey: "The same key works for every database here.",
  copy: "Copy",
  /** Beside the `SHA256:` fingerprint — what the bastion's own log shows on every login. */
  fingerprint: (value: string): string => `Fingerprint ${value}`,
  /** Labels only while two keys are kept: with one there is nothing to tell apart. */
  newKey: "New key",
  oldKey: "Old key",
  regenerate: "Regenerate",
  regenerating: "Making a new key…",
  regenerateNote: "Makes a new key. The old one keeps working until you retire it.",
  retire: "Retire the old key",
  retiring: "Retiring…",
  retireConfirm: {
    title: "Retire the old key?",
    warning: "SSH servers that still have only the old line will stop working.",
    cancel: "Keep it",
    confirm: "Retire",
  },
} as const;

/* ── /devices  ────────────────────────────────────────────────────────────────────── */

const devices = {
  title: "Devices",
  lede: "The computers that receive your files.",
  add: "Add a device",

  empty: "No computer is set up yet. Add one and your files start arriving on it.",

  lastSeen: (relative: string) => `Last seen ${relative}`,
  neverSeen: "Not seen yet",
  readsAll: "Reads all your sources",
  // The singular interpolates its own `1` rather than spelling it, so the no-literal-number rule
  // stays blunt enough to be worth having — a digit in this file is always a served fact missing.
  readsSome: (chosen: number) =>
    chosen === 1 ? `Reads ${chosen} source you chose` : `Reads ${chosen} sources you chose`,

  // The same two halves as a Sources card, so two mailboxes on one provider can be told apart.
  // `dashboard/connection-line.ts`'s `connectionLabel` delegates here rather than joining them a
  // second way, so every one-line rendering of a Connection's name agrees with this one.
  sourceName: (name: string, account: string | null) => (account === null ? name : `${name} · ${account}`),
  sourceGone: "A source that is no longer connected",
  sourceFiltered: (source: string, parts: readonly string[]) => `${source} — ${parts.join(" · ")}`,
  filterOnly: (needles: readonly string[]) => `only: ${needles.join(", ")}`,
  filterExcept: (needles: readonly string[]) => `except: ${needles.join(", ")}`,

  /**
   * Naming *turned off* as the
   * replacement. The two sections disagree about one label and §12.4 is the copy authority — §9's
   * wording is the operation's name in the domain, which is still what the route, the ADR and
   * `step-up.operations.ts` call it. Rejected: labelling the button *Revoke* and the disclosure
   * *Show revoked (N)*, which is §9 verbatim and is the word §12.4 replaced.
   */
  turnOff: "Turn off",
  turnedOff: (relative: string) => `Turned off ${relative}`,

  /** Renaming in place. The name is display only, so it takes no confirmation and no step-up. */
  rename: "Rename",
  /** The field's accessible name — the row's own name is the visible context. */
  renameLabel: (name: string) => `New name for ${name}`,
  renameSave: "Save",
  renameCancel: "Cancel",
  showTurnedOff: (turnedOff: number) => `Show turned off (${turnedOff})`,
  hideTurnedOff: (turnedOff: number) => `Hide turned off (${turnedOff})`,

  turnOffConfirm: {
    title: "Turn off this device?",
    description: "This device stops receiving files from this Vault right away. Your other devices keep their access. Files already on this device stay unless you also request cleanup.",
    deleteData: "Also delete Vault-managed files from this device",
    deleteDescription: "This device stops receiving files from this Vault right away. Cleanup runs when its client next contacts the Vault and receives the request.",
    deleteHelp: "Cleanup removes this Vault's synced files, including local edits, and generated guides. Files you added separately are kept. This cannot be undone locally.",
    deleteUnsupported: "Update and run this client, then refresh Devices to enable cleanup.",
    deleteRequested: "Vault file cleanup requested.",
    cancel: "Keep it on",
    confirm: "Turn it off",
  },

  /** Install only — the code is `/devices/new`'s, behind the Devices panel's *Add a device*. */
  installTitle: "Install Moat8",
  installLede: "Install it on the computer first, then add a device to get its code.",

  codesTitle: "Codes waiting to be used",
  unnamedDevice: "Unnamed device",
  codeExpires: STOPS_WORKING_IN,
  cancelCode: "Cancel",

  details: "Details",
  detailsFor: (name: string) => `Details: ${name}`,
  detail: {
    client: "Client",
    clientKind: "Client type",
    platform: "Platform",
    added: "Added",
    lastSeen: "Last seen",
    lastPulse: "Last pulse",
    ip: "IP address",
  },
  notCheckedIn: "This device hasn't checked in yet.",
  clientKind: { cli: "CLI", desktop: "Desktop" },
  scopeReady: "This client's last report supports scope editing.",
  scopeUpdate: (kind: ClientKindWire | null) =>
    `Update and run ${kind === "cli" ? "the Moat8 CLI" : kind === "desktop" ? "the Moat8 desktop app" : "the client"} on this computer to edit its Sources and file filters.`,
  scopeReport: "Last known client information, not a live check. After updating, run this client; its report can take about a minute to appear. Refresh only reloads this information.",
  refreshClient: "Refresh client information",
} as const;

/* ── /devices/new  ────────────────────────────────────────────────────────────────── */

/**
 * **`/connect` — the desktop app's own page**. The app sends people here; they should see one choice and one button, then be told to
 * go back to the app. The page is shared by the Windows and macOS desktop clients.
 */
const connectApp = {
  title: (machine: string) => `Connect this ${machine}`,
  signedInAs: (email: string) => `Signed in as ${email}`,
  lede: "Choose what it can read, then press Connect. Each computer needs its own single-use setup code. The app takes it from there.",
  connect: "Connect",
  /** The name a computer gets when the app could not say its own (after a sign-in, the address loses it). */
  defaultName: (machine: string) => `My ${machine}`,
  openingTitle: "Opening the Moat8 app…",
  openingLine: "Finish in the app: name the Vault, pick its folder and press Connect. If it did not open, open it again.",
  /** Short on purpose: it is one line on a phone, and the title above already says the app is opening. */
  openAgain: "Open the app again",
  pasteLine: "Or paste this code into the app yourself:",
  connectedTitle: "Connected",
  connectedLine: (machine: string) => `This ${machine} is linked to your Vault. You can close this tab.`,
  /** A Vault with no source yet has nothing for the computer to collect, so closing the tab is not the next step. */
  connectedNoSourceLine: (machine: string) => `This ${machine} is linked to your Vault. The next step is to connect a source for it to collect.`,
  toNewSource: "Connect a source",
  toSources: "Go to your sources",
  /** The sign-in screen, when the desktop app sent the person here and they were not signed in. */
  signInTitle: (machine: string) => `Sign in to connect this ${machine}`,
  signInLede: "Sign in, then finish in the app.",
  haveCodeTitle: "Already have a setup code?",
  haveCodeLabel: "Setup code",
  haveCodeOpen: "Open in the app",
  haveCodeInvalid: "That is not a setup code. Copy it again from where you got it.",
};

const deviceNew = {
  title: "Add a device",
  lede: "A device is a computer that receives your files.",

  /**
   * **Show-once, said before minting**  — not as a caption under the code, because a
   * caption arrives after the person has decided how much attention to pay.
   *
   * The fact it rests on: only `code_sha256` is stored (`setup-codes.table.ts`), and no repository
   * method returns a code. That is also why the waiting row offers *Cancel* and never *Show again*,
   * and why the honest answer to losing one is "make another" with no hedging.
   */
  showOnce: "The code appears once, when you create it. It is not kept anywhere we can show it again.",
  lostIt: "If you lose it, make another one. There is nothing to recover.",

  nameLabel: "Device name (optional)",
  namePlaceholder: "MacBook, CI runner, home server",
  nameHint: "Leave empty to use the name reported by your computer.",

  scopeTitle: "What this device can read",
  scopeAll: "All your sources, including ones you connect later",
  scopeAllHint: "The choice that does not go stale — a source you connect next month is included on its own.",
  scopeChosen: "Only the sources I choose",
  scopeNothingConnected: "You have not connected any sources yet, so a device can only be given all of them.",
  scopeEmptyChoice: "Choose at least one source, or give the device all of them.",

  filterHint:
    "Optional. One piece of a file name per line, matched as typed and ignoring case — against the file's name, not its folder. Leave both empty for every file.",
  filterInclude: "Only files whose name contains",
  filterIncludePlaceholder: "invoice\ncontract",
  filterExclude: "Skip files whose name contains",
  filterExcludePlaceholder: "newsletter",
  filterOverLimit: (entries: number, length: number) =>
    `Up to ${entries} lines, each at most ${length} characters.`,

  create: "Create the code",
  creating: "Creating…",

  codeTitle: "Your setup code",
  codeExpires: (relative: string) => `It stops working ${relative}.`,
  copyCode: "Copy code",
  /** Hands the code to the desktop app by its link scheme; the code and its paste line are the fallback. */
  openInApp: "Open in the Moat8 app",
  /** The desktop's own labels, verbatim: `VaultsScreen`'s button is *Connect Vault*, its field *Setup code*. */
  desktopSteps: "Open it in the Moat8 app, or paste it there: Connect Vault, then Setup code.",
  commandLede: "Run this on the computer that will receive your files:",
  /** `enroll` syncs once; the background service is what keeps it current (`apps/cli` install). */
  serviceLede: "Then keep it in sync in the background:",
  copyCommand: "Copy command",
  /**
   * Screen-reader names only, for the panel's two identically-labelled *Copy command* buttons —
   * `copyCommand` stays what's on screen, since two visible labels here would be one for a
   * difference nobody reading the screen needs.
   */
  copyEnrollCommand: "Copy enroll command",
  copyServiceCommand: "Copy background command",
  copied: "Copied",
  done: "Done",
} as const;

/* ── Installing on a computer [client-install.tsx] ─────────────────────────────────────────── */

const install = {
  /** The tab row's accessible name — read out, never drawn: the tabs say it themselves. */
  installOn: "Install on",
  /** One tab per install method. The command line has no system in its name: it is one install on both. */
  tab: { desktop: "macOS app", windows: "Windows app", cli: "CLI" },
  download: "Download for macOS",
  downloadWindows: "Download for Windows",
  /** Where the command line runs, said once under the command since the tab no longer says it. */
  cliHint: "For macOS and Linux. Run it in a terminal.",
  /** Said because a click that starts a download without warning feels like nothing happened. */
  downloadHint: "Downloads the latest version.",
  /** Screen-reader name for this panel's own *Copy command* button, told apart from the two below it. */
  copyCommand: "Copy install command",
  /** Shown on self-hosted deployments with no prebuilt client releases configured. */
  buildFromSource: "This server does not host prebuilt client installers. Build the desktop app or CLI from source using the ",
  buildFromSourceLink: "client build guide",
} as const;

/* ── /account  ─────────────────────────────────────────────────────────────────── */

const account = {
  title: "Settings",
  lede: (email: string, since: string) => `${email} · with Moat8 since ${since}`,


  sessionsTitle: "Signed-in browsers",

  /**
   * The *Usage analytics* switch. What it says is recorded and never
   * recorded is the Privacy Policy's §10.4–10.5, in fewer words — change them together.
   */
  analyticsTitle: "Usage analytics",
  analyticsOn:
    "Moat8 records a few facts about how you use it — that you signed in, which kind of source you connected or clicked, that a device was paired — to see where setting up gets stuck. Never what is in your sources, their names, or your email.",
  analyticsOff: (since: string) => `Off since ${since}. Nothing about how you use Moat8 is recorded for this account.`,
  /** Turning it off stops recording; deleting what PostHog already holds is a request [privacy §10.6]. */
  analyticsDelete: "To delete what was recorded before, send an Account and data request from Help.",
  analyticsTurnOff: "Turn off",
  analyticsTurnOn: "Turn on",
  /** `Chrome on macOS`; either half may be unknown. */
  sessionName: (browser: string | null, system: string | null) =>
    browser && system ? `${browser} on ${system}` : (browser ?? system ?? "Unknown browser"),
  sessionMeta: (ip: string | null, since: string) => (ip ? `${ip} · signed in ${since}` : `Signed in ${since}`),
  thisBrowser: "This browser",
  signOut: "Sign out",
  signOutEverywhere: "Sign out everywhere",
  /** The current browser's row: the same fact the shell's sign-out owes. */
  signOutThisConfirm: {
    title: "Sign out of this browser?",
    description: "You will need to sign in again here. Your devices keep collecting your files until you turn them off.",
    cancel: "Stay signed in",
    confirm: "Sign out",
  },
  signOutOtherConfirm: {
    title: (name: string) => `Sign out ${name}?`,
    description: "That browser will need to sign in again.",
    cancel: "Cancel",
    confirm: "Sign out",
  },
  signOutEverywhereConfirm: {
    title: "Sign out everywhere?",
    description:
      "Every browser signed in to this account is signed out, including this one. Your devices keep collecting your files until you turn them off.",
    cancel: "Stay signed in",
    confirm: "Sign out everywhere",
  },
} as const;

/* ── The SPA's own 404 ─────────────────────────────────────────────────────────────────────── */

const notFound = {
  title: "That page does not exist",
  lede: "The link may be old, or the address may have a typo in it.",
  home: "Go to your sources",
} as const;

/* ── Failures  ──────────────────────────────────────────────────────────── */

/** Said by the refusal of a delete of Main and, ahead of it, beside Settings' disabled button. */
const MAIN_STAYS = "Main is the vault every sign-in opens, so it cannot be deleted.";

/**
 * **One sentence per `error` code, and the record is exhaustive on purpose.**
 *
 * `message` from the server is never rendered: *carries no internals* is a much weaker
 * property than *useful to this person*, so the SPA maps the closed union to its own copy and the
 * server's sentence stops at the development console.
 *
 * `Record<ApiErrorCode, string>` rather than a partial map, so **a code added to the union without a
 * sentence is a compile error**. Four of these belong to the Device API and
 * cannot reach a dashboard screen; they are written anyway, because the day one does, the floor is
 * not where a person should land.
 *
 * **The code itself is never in the sentence**, in any size or colour. `test/copy.test.ts` asserts
 * no sentence below contains any member of the union.
 */
const FAILURE_SENTENCE: Record<ApiErrorCode, string> = {
  device_cleanup_required: "This device is turned off and its local data deletion has been requested.",
  device_cleanup_unsupported: "Update and run this client, then refresh Devices before deleting its data.",
  connection_tariff_paused: "This source is paused on your plan. Your saved files are kept. Get Pro to resume updates.",
  connection_selection_stale: "Your plan or sources changed. Refresh the list, then confirm your choice again.",
  connection_limit_reached: "Your Free plan has room for three sources. Remove a source or get Pro, then try connecting again.",
  platform_access_required: "Platform access has ended. Open Billing to restore it.",
  billing_source_occupied: "You already have a subscription or manual Pro. Open Billing to manage it.",
  billing_checkout_pending: "A checkout is already in progress. Wait for payment verification in Billing.",
  billing_operation_unresolved: "Payment is still being checked. Open Billing for help.",
  billing_identity_conflict: "Billing ownership needs help from support before you can purchase.",
  billing_provider_unavailable: "Billing cannot be reached right now. Try again in a moment.",
  billing_checkout_refused: "Checkout could not be created. Contact support before trying again.",
  source_operations_unavailable: "Direct service access is temporarily unavailable.",
  idempotency_key_reused: "That command key belongs to a different request. Check its status before sending another command.",
  provider_permissions_missing: "The connected service needs additional permission for this action.",
  provider_permissions_unknown: "Reconnect the service to confirm its permissions.",
  connection_needs_reconnect: "Reconnect this source before using it.",
  connection_blocked: "This source cannot process requests right now.",
  provider_unavailable: "The connected service could not complete this request.",
  provider_sync_token_expired: "The application needs to restart its calendar synchronization.",
  unsupported_media_type: "This request format is not supported.",
  validation_failed: "That was not accepted. Change what you chose and try again.",
  // The session layer owns it. Written for the floor.
  unauthorized: "You are not signed in any more.",
  forbidden: "You are not allowed to do that.",
  not_found: "That is not here any more. It may have been removed already.",
  method_not_allowed: "That did not work.",
  // A body parser's `413`: a pasted CA over the database routes' 512 KiB ceiling reaches it.
  payload_too_large: "That was too much to send at once. Try with less.",
  request_failed: "That did not work.",
  internal_error: "Something went wrong on our side. Try again in a moment.",
  // The `426` version floor. On this surface it means the page is older than the server it is
  // talking to, and the browser holds the fix.
  client_too_old: "This page is out of date. Reload it and try again.",
  // Device API codes. A dashboard screen never asks for a file, so neither can arrive
  // here today.
  content_unavailable: "That is not ready yet. It should arrive on its own.",
  file_too_large: "That file is too large to be collected.",
  // Regenerate while the old key is still kept: two slots, no queue.
  previous_key_exists: "Retire the old key before making a new one.",
  // Never reaches here either — the step-up flow's own signal (§11.7).
  step_up_required: "Google needs to check it is you before that can happen.",
  // Enrollment's limit, on the Device API, so no dashboard call can produce it today.
  // Written for the floor, and written as a wait rather than as a fault: nothing the person did is
  // wrong and nothing they hold needs replacing. The seconds the server names are in `details` and
  // are not interpolated here.
  rate_limited: "Too many tries just now. Wait a moment, then try again.",
  /**
   * **Sign-in by email**. All three refusals below need
   * a link in hand, so none of them tells a stranger whether an address has an account.
   *
   * None of them names the thing in the address bar either — the word for it is banned on screen and *link* is what a person clicked anyway.
   */
  invalid_token: "This link is not valid. Ask for a new one from the sign-in page.",
  link_expired: "This link has expired.",
  // Not a fault, and the sentence says so: the link is spent because it worked. Somebody who closed
  // the wrong tab is signed in and does not know it yet.
  link_used: "This link was already used — you are probably signed in in another window.",
  // `request` on a server with no mail set up. Nothing the person does here will change it, so the
  // sentence points at the way in that does work rather than at trying again.
  email_sign_in_unavailable: "Signing in by email is not switched on for this server. Continue with Google instead.",
  // The step-up link, opened in a browser other than the one that
  // asked. Not spent — the sentence says where it still works.
  step_up_other_session: "This link works only in the browser where you asked for it. Open it there.",
  // The tab recovers on its own (`vaultSwitched` below); this is
  // for a screen that shows the code anyway.
  vault_switched: "You switched Vaults in another tab. Reload this page to continue.",
  application_connected_elsewhere: "This application already has access to another of your Vaults. Disconnect it there first, in Devices.",
  invalid_vault_name: "Give the vault a shorter name that is not blank.",
  vault_name_taken: "You already have a vault with this name.",
  vault_not_found: "That vault is not one of yours anymore. Reload the page to see your vaults.",
  vault_limit_reached: `You already have ${VAULT_LIMIT} vaults, the most one account can hold.`,
  vault_is_main: MAIN_STAYS,
  device_scope_unsupported: "Update and run this client, then refresh its information in Devices before editing access.",
  vault_busy: "This vault is still finishing something, a source connecting or a file arriving. Try again in a minute.",
};

/** `<Skeleton>`'s visually-hidden status text — one word, since nothing on screen is named yet. */
const loading = "Loading";

const failure = {
  manageSources: "Manage sources",
  sentence: (code: ApiErrorCode): string => FAILURE_SENTENCE[code],
  /**
   * So §11.4's two sentences are those two entries above,
   * with the same retry rule. There is deliberately no third pair here: a second place to write
   * "something went wrong on our side" is a second place for it to drift.
   *
   * This one is for a thrown value that is not a wire failure at all — a bug in a component.
   */
  unknownClient: "That did not work.",
  /** Neither a `4xx` nor a `5xx`: the request never reached a server that could answer. */
  // "Check your network", not "check your connection".
  offline: "We could not reach Moat8. Check your network and try again.",
  /**
   * A `2xx` whose body its own contract schema rejects — the two halves genuinely disagree, which
   * in practice means a deploy is mid-flight and the next request may reach a different build.
   */
  mismatch: "Something went wrong on our side. Try again in a moment.",
  retry: "Try again",
} as const;

/* ── Another tab switched the Vault  ──────────────────────── */

const vaultSwitched = {
  /** While the tab reads its session again; nothing of the Vault it showed is on screen. */
  recovering: "Opening the Vault you switched to in another tab…",
  /** Once, when the tab shows the Session's Vault. The refused request is never sent again. */
  notice: "You switched Vaults in another tab, so this tab shows that Vault now. Anything you were doing here was not saved.",
  failed: "This tab could not open the Vault you switched to. Check your network and try again.",
  /** `notice`, once the tab knows the name of the Vault it now shows. */
  noticeNamed: (vault: string) =>
    `You switched to “${vault}” in another tab, so this tab shows it now. Anything you were doing here was not saved.`,
} as const;

/* ── The Vault picker and the Vault's name  ─────────────────── */

const vaults = {
  /** Above the name in the picker's button. */
  eyebrow: "Vault",
  pickerLabel: "Switch vault",
  creating: "Creating…",
  /** The name field of the create and rename dialogs. */
  nameLabel: "Vault name",
  save: "Save",
  saving: "Saving…",
  /** A Source's OAuth return that landed while the tab shows another Vault (Task 12). */
  connectedIn: (vault: string, current: string) => `A source was connected in “${vault}”. You are looking at “${current}”.`,
  failedIn: (vault: string, current: string) => `Connecting a source in “${vault}” did not finish. You are looking at “${current}”.`,
  open: (vault: string) => `Open “${vault}”`,
  /** The quota selection screen groups the Account's sources under their Vault's name (Task 9b). */
  quotaGroup: (vault: string) => `Sources in “${vault}”`,
  /** The picker's menu. */
  menuTitle: "Vaults",
  newVault: "New vault",
  manage: "Manage vaults",
  limitHint: `${VAULT_LIMIT} of ${VAULT_LIMIT}`,
  createTitle: "New vault",
  createDescription: "A vault keeps its own sources and devices.",
  createConfirm: "Create vault",
  cancel: "Cancel",
  /** The Vaults screen (`/vaults`). */
  pageTitle: "Vaults",
  pageLede: "Each vault keeps its own sources and devices. Open one to work in it.",
  pageSummary: (count: number) => `${count} of ${VAULT_LIMIT} vaults`,
  rowMeta: (date: string, sources: number, computers: number) =>
    [`Created ${date}`, sources === 1 ? `${sources} source` : `${sources} sources`, computers === 1 ? `${computers} computer` : `${computers} computers`].join(" · "),
  current: "current",
  openVault: "Open",
  renameDescription: "The name is a label for you; nothing inside the vault changes.",
  rename: "Rename",
  /** A row's buttons by name, for a screen reader that lists them apart from their row. */
  renameNamed: (vault: string) => `Rename “${vault}”`,
  renameTitle: "Rename vault",
  delete: "Delete",
  deleteNamed: (vault: string) => `Delete “${vault}”`,
  deleting: "Deleting…",
  deleteTitle: (vault: string) => `Delete “${vault}”?`,
  deleteDescription:
    "Its sources are disconnected, its devices stop syncing, and everything it collected is deleted. Files already on your computers stay there. This cannot be undone.",
  deleteConfirm: "Delete",
  deleteFieldLabel: "Type the vault's name to confirm",
} as const;

/* ── The help assistant  ─────────────────── */

const assistant = {
  launcher: "Ask Moat8",
  title: "Help",
  tab: "Ask AI",
  close: "Close help",
  lede: "Ask how the Vault works, how to add a source or a device, or why files are not arriving. It cannot see your Vault or change anything.",
  suggestions: [
    "How do I connect Gmail?",
    "Why are my files not arriving?",
    "How do I add a computer?",
  ],
  placeholder: "Ask a question",
  send: "Send",
  you: "You",
  answer: "Moat8",
  thinking: "Thinking…",
  failed: "The answer did not arrive.",
  retry: "Try again",
  busy: "Too many questions at once. Wait a moment, then ask again.",
  limited: "That is all the questions for now. Ask again later.",
  off: "Help is switched off on this server.",
  expert: "Hire an expert",
  workflows: "Workflow guides",
} as const;

/* ── Support requests: the help panel's second tab  ────── */

const support = {
  tab: "Your requests",
  sidebar: "Help & support",
  newRequest: "New request",
  empty: "When the assistant cannot help, write to the Moat8 team here. The answer arrives here and by email.",
  back: "All requests",
  states: { open: "Open", awaiting_you: "Awaiting your reply", resolved: "Resolved" },
  types: { problem: "Problem", question: "Question", account_data: "Account and data" },
  opened: (date: string) => `opened ${date}`,
  lastActivity: (when: string) => `last activity ${when}`,
  you: "You",
  team: "Moat8 support",
  replyLabel: "Write a reply",
  replyByEmail: "You can also reply to our email.",
  reopens: "Writing here reopens this request.",
  escalate: "Did not help? Contact support",
  form: {
    type: "Type",
    subject: "Subject",
    message: "Message",
    includeChat: "Share today’s conversation with the assistant",
    submit: "Send request",
    cancel: "Cancel",
  },
  notFound: "This request cannot be opened.",
  unavailable: (email?: string) => email
    ? `Support cannot be reached right now. Write to ${email} instead.`
    : "Support cannot be reached right now.",
} as const;

const billing = {
  pageTitle: "Billing",
  transactionsTitle: "Recent transactions",
  transactionsEmpty: "No transactions yet.",
  transactionPlan: (interval: "monthly" | "yearly" | null) => interval === "yearly" ? "Pro (Annually)" : interval === "monthly" ? "Pro (monthly)" : "Pro",
  invoice: "Invoice",
  invoiceLabel: (plan: string, date: string) => `Invoice for ${plan}, ${date} (opens in a new tab)`,
  invoiceUnavailable: "An invoice is not available for this payment.",
  fixPayment: "Fix payment",
  issue: "Billing Issue",
  newTab: (label: string) => `${label} (opens in a new tab)`,
  portalTitle: "Paddle customer portal",
  portalContinue: "Continue to Paddle",
  paymentTitle: "Payment",
  paymentLede: "Paddle securely handles payment details. Your Account access updates after the server confirms payment.",
  invalidLink: "This payment link is invalid. Open the original link from your email.",
  paymentUnavailable: "Payments are currently unavailable. Please try again later.",
  opening: "Opening secure payment…",
  paymentCompleted: "Checkout complete. You can return to Billing to check your plan.",
  signIn: "Sign in",
  settingsLink: "Billing",
  title: "Subscription",
  plan: (plan: "free" | "pro") => plan === "pro" ? "Pro plan" : "Free plan",
  quota: (usage: number, limit: number | null) => limit === null ? `${usage} sources connected · Unlimited` : `${usage} of ${limit} allowed sources connected`,
  sourcesUsed: (usage: number, limit: number | null) => `${usage} of ${limit ?? "unlimited"} sources used`,
  noSubscription: "No subscription",
  indefinite: "Lifetime",
  manualUntil: (date: string) => `Expires on ${date}`,
  renewsOn: (date: string) => `Renews on ${date}`,
  validUntil: (date: string) => `Valid until ${date}`,
  trialUntil: (date: string) => `Trial until ${date}`,
  pausesOn: (date: string) => `Pauses on ${date}`,
  unresolved: "Billing is still being checked. Contact support if this continues.",
  buyPro: "Get Pro",
  freeTitle: "Free",
  proTitle: "Pro",
  freePrice: "Free forever",
  freeFeatures: ["Up to 3 Connections", "All available Source types", "Files on your computer"],
  proFeatures: ["Everything in Free", "Unlimited connectors", "Premium support"],
  stayFree: "Stay on Free",
  currentPlan: "Welcome to Pro",
  proActiveLede: "Your Pro plan is active.",
  continue: "Continue",
  billingInterval: "Billing interval",
  intervals: {yearly: "Annual", monthly: "Monthly"},
  monthlyPrice: (amount: string) => `${amount} / month`,
  annualTotal: (amount: string) => `${amount} billed annually`,
  monthlyTotal: "Billed monthly",
  taxNote: "Excluding VAT. Final total calculated at checkout.",
  checking: "Checking payment…",
  checkingLede: "We're confirming your subscription.",
  checkStatus: "Check status",
  checkingSupport: (reference: string | null) => `Billing is still being checked. Contact support${reference ? ` with reference ${reference}` : ""} before trying another purchase.`,
  recovery: "Your existing Paddle subscription needs billing management or payment recovery before another purchase.",
  manage: "Manage subscription via Paddle",
  settings: "Open Billing",
} as const;

/**
 * **The landing's legal pages, reached from every screen**. Paddle
 * sells Pro as merchant of record and asks that the buyer accepts the Terms of Service and the
 * Refund Policy before paying; `agreement` is said beside every way into checkout, with the two
 * documents passed in as links.
 */
const legal = {
  navLabel: "Legal",
  terms: "Terms of Service",
  refunds: "Refund Policy",
  privacy: "Privacy Policy",
  subprocessors: "Subprocessors",
  pricing: "Pricing",
  sourceCode: "Source code",
  agreement: <T>(terms: T, refunds: T) => ["By continuing to payment, you agree to the ", terms, " and the ", refunds, "."] as const,
} as const;

const oauthConsent = {
  title: "Authorize an application",
  requested: "This application asks to:",
  readSources: "Read the names and status of your sources.",
  createDevices: "Create application devices that can download your files.",
  executeSources: "Read original data and make supported changes in connected services, including sending email. This covers every current and future source in this Vault, including data outside your synchronization selection. Each service’s permissions apply; some actions cannot be undone.",
  sourceChanges: "A successful change happens in the service. Your Vault updates through ordinary synchronization; data outside your selection may never appear here.",
  wholeVault: "Access covers your whole Vault, including sources you add in the future.",
  approve: "Approve",
  deny: "Deny",
  pending: "Saving your decision…",
  confirmIdentity: "Application access can let devices download your files. Confirm it is you, then review and approve the request.",
  unavailable: "This authorization request is no longer available. Restart from the application.",
  vault: (name: string) => `This application will access the Vault “${name}”.`,
  connectedElsewhere: (vaultName: string) =>
    `This application already has access to your Vault “${vaultName}”. To allow it here instead, disconnect it there first, in Devices.`,
} as const;

const applications = {
  title: "Applications",
  empty: "No applications have access to your Vault.",
  connected: (date: string) => `Connected ${date}`,
  disconnect: "Disconnect",
  pending: "Disconnecting…",
  disconnectConfirm: {
    title: (name: string) => `Disconnect ${name}?`,
    description: "This application will lose access to your Vault. Its devices will stop downloading your files.",
    cancel: "Cancel",
  },
} as const;

export const copy = {
  operationPermissions: {
    title: "Permissions for direct actions",
    explainer: "Choose which actions to allow. Existing reading permissions are kept. Applications still need your separate permission to use direct actions.",
    rollback: "The service may change its grant during consent. If this upgrade fails, Moat8 keeps its previous sign-in details, but cannot undo changes already made by the service. Reconnect if access stops working.",
    profile: "Permission profile", choose: "Choose a profile", continue: "Continue to service", save: "Save replacement key", updated: "Permissions updated.",
  },
  applications,
  oauthConsent,
  quotaSelection,
  billing,
  legal,
  shell,
  signIn,
  signInEmail,
  stepUp,
  vaultSwitched,
  vaults,
  sources,
  start,
  setupNotice,
  sourceNew,
  sourceConnect,
  databaseConnect,
  connectReturn,
  sourceDetail,
  databaseEdit,
  vaultKey,
  devices,
  deviceScope: {
    edit: "Edit sources and file filters", title: "Edit device access",
    lede: (name: string) => `Sources and file filters for ${name}`,
    removal: "On the next Sync, excluded tracked files are removed from this computer, including files you changed locally. Untracked files are left alone.",
    save: "Save", saving: "Saving…", cancel: "Cancel", done: "Back to Devices",
    saved: "Access saved. These settings will apply when this device next syncs; files have not been confirmed removed.",
    unavailable: "This device is unavailable for scope editing. Update and run its client, then refresh its information in Devices.",
  },
  deviceNew,
  connectApp,
  install,
  account,
  notFound,
  failure,
  loading,
  assistant,
  support,
} as const;
