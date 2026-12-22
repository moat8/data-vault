import { Link } from "@tanstack/react-router";
import { copy } from "../copy.js";
import { Panel } from "../ui/Card.js";
import { PageHeader } from "../ui/PageHeader.js";
import { useDesktopDownloadsEnabled, useSourceCodeUrl } from "../billing/enabled.js";
import { ClientInstall, useInstallChoice } from "./client-install.js";
import { MintedCodePanels, ScopeChoice, useSetupCodeMint } from "./setup-code.js";
import { StepUpFirst, useStepUpFirst } from "./step-up-first.js";
import styles from "./screens.module.css";

/**
 * **`/devices/new` — confirm it is you, what it can read, then the code, shown once**.
 *
 * The order is deliberate and it is the whole design of this screen:
 *
 * 1. **The step-up, before the form** when the window has already run out: *First, confirm it is
 *    you* stands where the form will be, and the form appears once confirmed — so nothing is typed
 *    into a form that is about to be refused.
 * 2. **Show-once is stated first**, above the choice — not as a caption under the code. A person who
 *    learns about show-once at the moment they needed to have read it has been told too late.
 * 3. **The choice**, before anything is minted. If the window closes while it is being typed, the
 *    refusal's dialog confirms without leaving the page (Google in a window of its own, or a link by
 *    email), so the choice is still there when the person presses *Create the code* again.
 * 4. **The code**, once, with the command to paste already carrying it.
 *
 * A **route, not a modal**.
 *
 * **Install first, above all of it**, with the platform switch; the same choice decides how the code
 * is shown once minted, so switching after the mint re-renders the code for the other platform.
 *
 * **Nothing is replayed across the step-up.** With the dialog's two doors nothing needs to be: the
 * screen never leaves. Only the full-page fallback (a blocked pop-up, a server that names no doors)
 * still navigates, and there the choice — and the platform — is in memory and memory is gone after a
 * full-page navigation, so the screen comes back at its default and says so in one line. Restoring
 * the choice would mean carrying state across the redirect. and re-running the mint automatically would hand out a credential the person did not ask
 * for twice.
 *
 * ## The mint itself is shared with `/start` and this screen is unchanged by that
 *
 * `screens/setup-code.tsx` holds the hook, the choice and the two code panels. What
 * stayed here is the composition.
 */
export function DeviceNewScreen() {
  const mint = useSetupCodeMint();
  const [choice, setChoice] = useInstallChoice();
  const first = useStepUpFirst();
  const desktopDownloads = useDesktopDownloadsEnabled();
  const sourceCodeUrl = useSourceCodeUrl();

  return (
    <>
      <PageHeader title={copy.deviceNew.title} lede={copy.deviceNew.lede} />

      <div className={styles.sections}>
        <Panel>
          <h2 className={styles.sectionTitle}>{copy.devices.installTitle}</h2>
          <p className={styles.sectionLine}>{copy.devices.installLede}</p>
          <ClientInstall choice={choice} onChange={setChoice} downloadsAvailable={desktopDownloads} sourceCodeUrl={sourceCodeUrl} />
        </Panel>

        {mint.minted === null && first.needed ? (
          <StepUpFirst intent="mint-setup-code" />
        ) : mint.minted === null ? (
          <>
            {first.justConfirmed ? <Panel role="status">{copy.stepUp.firstConfirmed}</Panel> : null}
            <Panel>
              <p className={styles.sectionLine}>{copy.deviceNew.showOnce}</p>
              <p className={styles.sectionFacts}>{copy.deviceNew.lostIt}</p>
            </Panel>
            {mint.resumed ? <Panel>{copy.stepUp.resumed}</Panel> : null}
            <ScopeChoice pending={mint.pending} failure={mint.failure} onCreate={mint.create} />
          </>
        ) : (
          <>
            <MintedCodePanels minted={mint.minted} method={choice.method} />

            <Panel>
              <p className={styles.sectionLine}>{copy.deviceNew.lostIt}</p>
              <div className={styles.sectionActions}>
                <Link to="/devices" className="link">
                  {copy.deviceNew.done}
                </Link>
              </div>
            </Panel>
          </>
        )}
      </div>
    </>
  );
}
