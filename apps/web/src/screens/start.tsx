import { useBillingEnabled, useDesktopDownloadsEnabled, useSourceCodeUrl } from "../billing/enabled.js";
import { useEffect, useState } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  DashboardConnectionWire,
  DashboardConnectionsResponseWire,
  DashboardDevicesResponseWire,
} from "@moat8/contract";
import { PlanComparison } from "../billing/PlanComparison.js";
import { useCompletePlanChoice } from "../dashboard/plan-choice.js";
import { copy } from "../copy.js";
import { FAST_POLL_MS, pollIntervalMs } from "../dashboard/poll.js";
import { accountQueryOptions, connectionsQueryOptions, devicesQueryOptions } from "../dashboard/queries.js";
import { stateTone } from "../dashboard/connection-line.js";
import { type Arrival, arrival, hasCodeWaiting, neverSetUp, setupState, type SetupState, sourcesRead } from "../dashboard/setup.js";
import { useStepUp } from "../session/step-up.js";
import { Badge } from "../ui/Badge.js";
import { Card, CardGrid, Panel } from "../ui/Card.js";
import { ScreenFailure } from "../ui/Failure.js";
import { SourceIcon } from "../ui/icons.js";
import { PageHeader } from "../ui/PageHeader.js";
import { Skeleton } from "../ui/Skeleton.js";
import { cx } from "../ui/cx.js";
import { ClientInstall, cliCommand, useInstallChoice } from "./client-install.js";
import { ConnectReturnBanner } from "./connect-return.js";
import { MintedCodePanels, ScopeChoice, useSetupCodeMint } from "./setup-code.js";
import { StepUpFirst, useStepUpFirst } from "./step-up-first.js";
import styles from "./screens.module.css";

/**
 * **`/start` — first run, and it is a route like everything else**.
 *
 * The prototype's wizard took the Sources screen hostage and remembered where it had got to in React
 * state. Neither survives this app's rules and neither needed to:
 *
 * And here that is load-bearing rather than tidy — the second step *steps up*. and the address bar is the only thing the resume can rebuild from. A wizard living
 *   in a boolean on `/` could not have minted a code at all.
 * - **The Account remembers its plan choice.** Connections/computer progress remains derived from
 *   `setupState()` over the existing reads. A reload, another browser or a turned-off computer gets
 *   the current facts, with no generic completed flag or extra browser-storage key.
 * - **Nothing traps anybody for long.** A Vault that was never set up is sent here from `/`, so
 *   *I will finish this later* is hidden until something has been set up — before that, `/` would
 *   bounce straight back. What brings a person back is `SetupNotice`, which is
 *   true or absent rather than remembered.
 *
 * ## The order: a source, then the computer
 *
 * The reverse of the prototype's. The consequence worth naming here is that **the source step leaves the app**: the
 * catalog sends the browser to a provider and the callback lands on `/sources/:id`, never back here.
 * That is not a hole to patch with a return path this app has refused; it is what `SetupNotice`
 * exists for.
 *
 * ## Two setup steps follow plan choice; the download is inside the computer step
 *
 * The prototype's rail had *Install app* as a step of its own. Nothing can tell whether somebody
 * downloaded something, so such a step either stays lit forever or advances on a click — which is a
 * remembered position again. The download is therefore the first thing *inside* the step it belongs
 * to, above the code it is needed for, and both halves of that step complete together on the one
 * fact that can be checked: a computer has checked in.
 *
 * ## The finish waits for the files
 *
 * Past both steps the screen is not done talking. A linked computer has delivered nothing yet, so
 * the last panel says *Almost there* and what is true so far until a computer reports files on its
 * disk — `arrival()` in `dashboard/setup.ts` — and only then *You are set up*.
 */
export function StartScreen() {
  const billingEnabled = useBillingEnabled();
  const account = useQuery(accountQueryOptions());
  const complete = useCompletePlanChoice();
  const stepUp = useStepUp();
  const search = useSearch({strict:false}) as {readonly connect?: "ok" | "failed"};
  // Capture the explicit visit before the banner removes its one-shot query string.
  const [resuming] = useState(() => search.connect !== undefined || stepUp.isResuming("mint-setup-code"));
  return <>
    <PageHeader title={copy.start.title} lede={copy.start.lede}/>
    <ConnectReturnBanner expectedAccount={null} sourceType={null}/>
    {resuming || !billingEnabled ? <SetupSteps/> : account.isError ? <ScreenFailure error={account.error} onRetry={() => void account.refetch()}/> : !account.data ? <Skeleton rows={3}/> : account.data.plan_choice_completed_at === null ?
      <div className={styles.sections}>
        <StepRail step="plan"/>
        <PlanComparison onFree={async () => {await complete.mutateAsync();}} onContinue={async () => {await complete.mutateAsync();}}/>
      </div> : <SetupSteps/>}
  </>;
}

function SetupSteps() {
  /**
   * What this one polls is the devices read, and only while it is genuinely waiting
   * on an event — see `waitingForComputer`.
   */
  const queryClient = useQueryClient();
  /**
   * **The finish polls too, while the files are on their way**  — at the pace the server
   * serves (`poll_interval_seconds`, the Sources screen's own), never the fast one, and it stops on
   * the fact it waits for. Decided from the cache rather than from this render's variables because a
   * query computes its interval when it is created, before the values below exist.
   */
  const filesComing = () =>
    waitingForFiles(
      queryClient.getQueryData(connectionsQueryOptions().queryKey),
      queryClient.getQueryData(devicesQueryOptions().queryKey),
    );
  const connections = useQuery({
    ...connectionsQueryOptions(),
    refetchInterval: (query) => (filesComing() ? pollIntervalMs(query.state.data) : false),
  });
  const devices = useQuery({
    ...devicesQueryOptions(),
    /**
     * **The one poll on this screen, and it is bounded by a fact rather than by a timer.**
     *
     * A person standing on the second step has pasted a code into an app on another machine and is
     * waiting for it to arrive. The prototype was honest about not knowing — *"refresh to look
     * again"* — and that honesty is the stuffiness this rebuild was asked to remove.
     *
     * It runs only while a code is outstanding and no computer has arrived, so it stops on its own
     * in both directions: the Device checks in, or the code expires and leaves `setup_codes`.
     * `refetchIntervalInBackground` is `false` in `query-client.ts`, so a backgrounded tab polls
     * nothing. `GET /api/dashboard/devices` is a read, and an
     * open dashboard still writes no `last_pulse_at`.
     */
    refetchInterval: (query) => {
      if (waitingForComputer(query.state.data)) return FAST_POLL_MS;
      const served = queryClient.getQueryData(connectionsQueryOptions().queryKey)?.vault.poll_interval_seconds;
      return filesComing() && served !== undefined ? served * 1_000 : false;
    },
  });

  const search = useSearch({ strict: false }) as { readonly step?: "computer" | undefined };
  /**
   * **Back from Google in the middle of creating a code.** The resume path is a bare `/start` — a
   * stored path may not carry a query — so the position the person left from is recovered from the
   * intent instead. Read once, at mount: the second step's form claims the intent a moment later, and
   * the step must not snap back to one when it does.
   */
  const stepUp = useStepUp();
  const [resumingMint] = useState(() => stepUp.isResuming("mint-setup-code"));
  const navigate = useNavigate();
  useEffect(() => {
    if (resumingMint && search.step === undefined) void navigate({to:"/start",search:{step:"computer"},replace:true});
  }, [resumingMint, search.step, navigate]);

  const data = connections.data && devices.data ? { connections: connections.data, devices: devices.data } : null;

  const facts = data === null ? null : { connections: data.connections.connections, devices: data.devices.devices };
  const state: SetupState | null = facts === null ? null : setupState(facts);
  const step = state === null ? null : currentStep(state, search.step ?? (resumingMint ? "computer" : undefined));

  return (
    <>
      {data === null && (connections.isError || devices.isError) ? (
        <ScreenFailure
          error={connections.error ?? devices.error}
          onRetry={() => {
            void connections.refetch();
            void devices.refetch();
          }}
        />
      ) : null}

      {state === null || step === null || facts === null ? (
        connections.isError || devices.isError ? null : (
          <Panel>
            <Skeleton rows={3} />
          </Panel>
        )
      ) : (
        <div className={styles.sections}>
          <StepRail step={step} />

          {step === "done" && data !== null ? (
            <DoneStep
              arrival={arrival({ ...facts, vaultLine: data.connections.vault.line })}
              read={sourcesRead(facts.connections)}
            />
          ) : step === "computer" ? (
            <ComputerStep codeWaiting={hasCodeWaiting(data?.devices.setup_codes ?? [])} />
          ) : (
            <SourceStep connections={facts.connections} />
          )}

          {/* Not on a Vault that was never set up: `/` would send it straight back here
              (`sourcesRoute`'s `beforeLoad`). */}
          {state === "complete" || (facts !== null && neverSetUp(facts)) ? null : (
            <p className={styles.sectionFacts}>
              <Link to="/" className="link">
                {copy.start.skip}
              </Link>
            </p>
          )}
        </div>
      )}
    </>
  );
}

/**
 * **Which step is current**. Not `setupState()`'s job, and deliberately not merged into
 * it: *what is missing* is what `SetupNotice` asks and it still gets the same four answers, while
 * *which step am I on* is under-determined by the facts in exactly one case.
 *
 * | facts | step |
 * | --- | --- |
 * | no source | one — the param is not read |
 * | source, no live Device | one, **unless** `?step=computer` |
 * | source and a live Device | done — the param is not read |
 *
 * So the position is one optional param over a derived default. A bare `/start` is still the honest
 * answer to *where should this person be*, which is why every link to one keeps working — including
 * a connect return, which lands on step one because that is the step the person was working in.
 */
export function currentStep(state: SetupState, step: "computer" | undefined): "source" | "computer" | "done" {
  if (state === "complete") return "done";
  if (state === "needs-a-computer" && step === "computer") return "computer";
  return "source";
}

/** A code is out and nothing live has arrived to use it. The first of the two states this screen waits in. */
function waitingForComputer(data: DashboardDevicesResponseWire | undefined): boolean {
  if (data === undefined) return false;
  return data.setup_codes.length > 0 && data.devices.every((device) => device.revoked_at !== null);
}

/**
 * Both halves are there and no linked computer has reported files yet — the second state this screen
 * waits in. It ends on its own when the files arrive, and a turned-off computer ends it
 * too, since `setupState()` stops being `complete`.
 */
export function waitingForFiles(
  connections: DashboardConnectionsResponseWire | undefined,
  devices: DashboardDevicesResponseWire | undefined,
): boolean {
  if (connections === undefined || devices === undefined) return false;
  const facts = { connections: connections.connections, devices: devices.devices };
  return setupState(facts) === "complete" && arrival({ ...facts, vaultLine: connections.vault.line }) !== "arrived";
}

/**
 * The rail renders ordinals from each step's position; `copy.ts` contains only labels.
 *
 * **Both states are announced, and neither is announced by the drawing.** The mark is `aria-hidden`
 * — a check mark is decoration and an ordinal read aloud is noise — so *current* is `aria-current`
 * and *done* is a visually hidden word beside the label. `aria-current` alone was not enough and it
 * names the step you are on and says nothing at all about the ones behind it.
 */
function StepRail({ step }: { readonly step: "plan" | "source" | "computer" | "done" }) {
  const billingEnabled = useBillingEnabled();
  const sourceIndex = billingEnabled ? 1 : 0;
  const currentIndex = step === "done" ? sourceIndex + 2 : step === "computer" ? sourceIndex + 1 : step === "source" ? sourceIndex : 0;
  const labels = [...(billingEnabled ? [copy.start.stepPlan] : []), copy.start.stepSource, copy.start.stepComputer];

  return (
    <ol className={styles.rail}>
      {labels.map((label, index) => {
        const done = index < currentIndex;
        const current = index === currentIndex;
        /**
         * **Back is the rail**. On the computer step the source item links to `/start`
         * — the param drops out of the address and the derivation returns the source step, which is the
         * same mechanism as everything else here rather than a second one. It is a link only where
         * there is somewhere to go: a finished rail leads nowhere and plan choice is remembered.
         */
        const goesBack = done && step === "computer" && index === sourceIndex;

        return (
          <li
            key={label}
            className={cx(styles.railStep, done && styles.railDone, current && styles.railCurrent)}
            aria-current={current ? "step" : undefined}
          >
            <span className={styles.railMark} aria-hidden="true">
              {done ? "✓" : index + 1}
            </span>
            {goesBack ? (
              <Link to="/start" search={{}} className={styles.railLabel}>
                {label}
              </Link>
            ) : (
              <span className={styles.railLabel}>{label}</span>
            )}
            {done ? <span className={styles.visuallyHidden}>{copy.start.stepDone}</span> : null}
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Step one, in its two shapes.
 *
 * **Empty**, it is one sentence and one control, and that control is a `<Link>` to the catalog rather
 * than a picker of its own. The prototype put four favourite connectors here and back-filled a fourth
 * from the verified list so the grid never looked broken. That was a catalog of dozens; ours is a
 * handful of Sources whose names and blurbs come from the plugin, and a
 * second grid of them here would be `/sources/new` with a shorter list and a copy of its rules about
 * `available: false`.
 *
 * **With something on it**, it gains the list and a `Next`. The title and lede change with it: *Connect
 * your first source* is a lie the moment there is a second, and the lede's promise of being brought
 * back here has been kept by then. *What happens after that* drops out too — a paragraph about a step
 * a person can now simply take is filler beside the button that takes it.
 */
function SourceStep({ connections }: { readonly connections: readonly DashboardConnectionWire[] }) {
  if (connections.length === 0) {
    return (
      <Panel>
        <h2 className={styles.sectionTitle}>{copy.start.source.title}</h2>
        <p className={styles.sectionLine}>{copy.start.source.lede}</p>

        <div className={styles.sectionActions}>
          <Link to="/sources/new" className={styles.primaryAction}>
            {copy.start.source.action}
          </Link>
        </div>

        <h3 className={styles.stepNextTitle}>{copy.start.source.nextTitle}</h3>
        <p className={styles.sectionFacts}>{copy.start.source.nextItem}</p>
      </Panel>
    );
  }

  return (
    <Panel>
      {/* The title keeps its row and *Add another source* ends it — `PageHeader`'s arrangement, so
          the step reads as one block rather than a grid with loose controls stacked underneath. */}
      <div className={styles.stepHeader}>
        <div>
          <h2 className={cx(styles.sectionTitle, styles.stepHeaderTitle)}>{copy.start.source.listTitle}</h2>
          <p className={cx(styles.sectionLine, styles.stepHeaderLede)}>{copy.start.source.listLede}</p>
        </div>
        <Link to="/sources/new" className={styles.primaryAction}>
          {copy.start.source.addAnother}
        </Link>
      </div>

      <div className={styles.stepGrid}>
        <CardGrid>
          {connections.map((connection) => (
            <StepSourceCard key={connection.id} connection={connection} />
          ))}
        </CardGrid>
      </div>

      {/* `Next` is outlined and `Add another source` is the accent, and that is the ranking the step
          wants: connecting is what it is *for*, and a person who has one source is likelier to want
          a second than a person who has one is to want to stop. */}
      <div className={styles.stepFooter}>
        <Link to="/start" search={{ step: "computer" }} className={styles.headerAction}>
          {copy.start.source.next}
        </Link>
      </div>
    </Panel>
  );
}

/**
 * **A source on the wizard, and it is not the Sources card**.
 *
 * What it says is the name, the account it is reading as, and the one state word — which is the
 * whole of *did the thing I just did work*. What it deliberately drops is everything the Sources
 * screen carries about a **running** Vault: the read line, the file count, the coverage clause, the
 * progress bar, the `Reconnect` button. None of them has anything to say here — nothing is
 * collecting yet, by definition, because that is the step after this one — and a card that says
 * *Not read yet.* three times is a screen repeating itself.
 *
 * The name is **not** a link either. `/sources/:id` mid-wizard is a way out of the step with no way
 * back into it, and the repair it offers is the next screen's business.
 */
function StepSourceCard({ connection }: { readonly connection: DashboardConnectionWire }) {
  return (
    <Card>
      <div className={styles.cardTop}>
        <span className={styles.iconTile} aria-hidden="true">
          <SourceIcon className={styles.icon} />
        </span>
        <div className={styles.cardHeadings}>
          <span className={styles.cardName}>{connection.source_name}</span>
          {/* Absent when the Source names no account. Nothing takes its place. */}
          {connection.account_label === null ? null : (
            <p className={cx(styles.cardAccount, styles.truncate)}>{connection.account_label}</p>
          )}
        </div>
        <Badge tone={stateTone(connection.state, connection.tariff_paused)}>{copy.sources.stateWord(connection.state, connection.tariff_paused)}</Badge>
      </div>
    </Card>
  );
}

/**
 * Step two: the install, then the code, then the wait. One platform's instructions at a time, and
 * the same choice picks how the code is used once it is minted.
 *
 * `codeWaiting` is why the mint is not offered unconditionally. A person who minted on
 * `/devices/new` and arrived here has a live secret already; offering a second is not destructive —
 * the first stays valid — but handing somebody two codes to choose between, when one of them is in
 * their clipboard, is a screen that has stopped paying attention. They are sent to `/devices`, where
 * a code can be seen and cancelled.
 *
 * **Confirm first, then the code** — as on `/devices/new`: when the recent-authentication window has
 * already run out, *First, confirm it is you* stands where the code's form will be, and the form
 * appears once confirmed.
 */
function ComputerStep({ codeWaiting }: { readonly codeWaiting: boolean }) {
  const mint = useSetupCodeMint();
  const [choice, setChoice] = useInstallChoice();
  const first = useStepUpFirst();
  const desktopDownloads = useDesktopDownloadsEnabled();
  const sourceCodeUrl = useSourceCodeUrl();

  return (
    <>
      <Panel>
        <h2 className={styles.sectionTitle}>{copy.start.computer.title}</h2>
        <p className={styles.sectionLine}>{copy.start.computer.lede}</p>
        <ClientInstall choice={choice} onChange={setChoice} downloadsAvailable={desktopDownloads} sourceCodeUrl={sourceCodeUrl} />
      </Panel>

      {mint.minted === null ? (
        codeWaiting ? (
          <Panel role="status">
            <h2 className={styles.sectionTitle}>{copy.start.computer.waitingTitle}</h2>
            <p className={styles.sectionLine}>{copy.start.computer.waitingElsewhere}</p>
            <div className={styles.sectionActions}>
              <Link to="/devices" className="link">
                {copy.start.computer.seeCodes}
              </Link>
            </div>
          </Panel>
        ) : first.needed ? (
          <StepUpFirst intent="mint-setup-code" />
        ) : (
          <>
            {first.justConfirmed ? <Panel role="status">{copy.stepUp.firstConfirmed}</Panel> : null}
            <Panel>
              <h2 className={styles.sectionTitle}>{copy.start.computer.codeTitle}</h2>
              {/*
 * Show-once is stated above the choice, never as a
 *                   caption under the code.
 */}
              <p className={styles.sectionLine}>{copy.deviceNew.showOnce}</p>
              <p className={styles.sectionFacts}>{copy.deviceNew.lostIt}</p>
            </Panel>
            {mint.resumed ? <Panel>{copy.stepUp.resumed}</Panel> : null}
            <ScopeChoice pending={mint.pending} failure={mint.failure} onCreate={mint.create} />
          </>
        )
      ) : (
        <>
          <MintedCodePanels minted={mint.minted} method={choice.method} />
          <Panel role="status">
            <h2 className={styles.sectionTitle}>{copy.start.computer.waitingTitle}</h2>
            <p className={styles.sectionLine}>{copy.start.computer.waiting}</p>
          </Panel>
        </>
      )}
    </>
  );
}

/**
 * **The finish, and it says *set up* only once files are on a computer**.
 *
 * Every line is a fact the server served rather than a record of what the person clicked. Before the
 * files arrive the panel lists what is already true and then the **one** thing it is waiting for —
 * never the steps after it, which would be sentences about things that have not started. Once they
 * arrive it is three ticks: a source, a computer, files on it. *Moat8 is running* is not one of the
 * three, because a laptop closed after its files arrived is still set up.
 *
 * `not-running` is the one wait a person can end, so it is the one that says how: the desktop app,
 * or the command line's background service under this server's own command name — the same advice
 * the code panel gives, because a lone `enroll` checks in once and stops [`setup-code.tsx`].
 *
 * The prototype also said where the files were landing, from a local path its API served. Ours does
 * not know one. so
 * that tick is absent rather than guessed.
 */
function DoneStep({ arrival: now, read: everRead }: { readonly arrival: Arrival; readonly read: boolean }) {
  const done = copy.start.done;
  const arrived = now === "arrived";
  const running = now !== "not-running";
  const read = now === "on-the-way";

  return (
    <Panel role={arrived ? undefined : "status"}>
      <h2 className={styles.sectionTitle}>{arrived ? done.title : done.waitingTitle}</h2>
      <p className={styles.sectionLine}>{arrived ? done.lede : done.waitingLede}</p>

      <ul className={styles.doneChecks}>
        <li className={styles.doneCheck}>{done.sourceCheck}</li>
        <li className={styles.doneCheck}>{done.computerCheck}</li>
        {arrived ? (
          <li className={styles.doneCheck}>{done.filesCheck}</li>
        ) : !running ? (
          <>
            <li className={styles.doneWaiting}>{done.notRunning}</li>
            {/* The first read after connect needs no computer, so this can already be true. */}
            {everRead ? <li className={styles.doneCheck}>{done.readCheck}</li> : null}
          </>
        ) : (
          <>
            <li className={styles.doneCheck}>{done.runningCheck}</li>
            {read ? (
              <>
                <li className={styles.doneCheck}>{done.readCheck}</li>
                <li className={styles.doneWaiting}>{done.filesComing}</li>
              </>
            ) : (
              <li className={styles.doneWaiting}>{done.reading}</li>
            )}
          </>
        )}
      </ul>

      {running ? null : (
        <>
          <p className={styles.sectionFacts}>{done.startIt}</p>
          <p className={styles.command}>{`${cliCommand()} install`}</p>
        </>
      )}

      <div className={styles.sectionActions}>
        <Link to="/" className={styles.primaryAction}>
          {copy.start.done.action}
        </Link>
        <Link to="/devices/new" className={styles.headerAction}>
          {copy.start.done.anotherComputer}
        </Link>
      </div>
    </Panel>
  );
}
