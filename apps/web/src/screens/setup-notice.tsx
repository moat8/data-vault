import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { copy } from "../copy.js";
import { connectionsQueryOptions, devicesQueryOptions } from "../dashboard/queries.js";
import { setupIsHalfDone, setupState } from "../dashboard/setup.js";
import { Panel } from "../ui/Card.js";
import styles from "./screens.module.css";

/**
 * **The one line that says setup is half done, and where to finish it**.
 *
 * Mounted on `/` and on `/sources/:id`, which are the two screens the connect flow can land on — and
 * that is the whole reason it exists. Connecting a Source leaves the app for a provider and comes
 * back to a **fixed** address, so the person who has just done the
 * first half of setup arrives on a screen that knows nothing about `/start`. Without this, the
 * second half is something they would have to go looking for.
 *
 * ## It speaks only when exactly one half is missing
 *
 * `setupIsHalfDone` is the gate. On an untouched Vault it says nothing: the empty Sources screen is
 * already the invitation, and a notice beside it would be two links saying one thing — the same
 * mistake the prototype recorded when its setup notice repeated the page's own primary button. On a
 * finished Vault it says nothing either, because there is nothing to finish.
 *
 * ## Two reads, and neither of them polls
 *
 * `refetchInterval: false` on both observers. This is a fact that changes when the *person* does something. and a second request stream
 * behind a one-line notice is exactly the demand signal §6 says an open dashboard must not be. On
 * `/` the connections observer is the polled one's cache, so this costs one extra call there
 * (`devices`) and two on `/sources/:id`.
 *
 * **A failed read renders nothing**, deliberately. There is no error surface here. the notice is an
 * invitation, and an invitation that cannot be loaded is not a thing that has gone wrong for
 * somebody.
 */
export function SetupNotice() {
  const connections = useQuery({ ...connectionsQueryOptions(), refetchInterval: false });
  const devices = useQuery({ ...devicesQueryOptions(), refetchInterval: false });

  if (connections.data === undefined || devices.data === undefined) return null;

  const state = setupState({
    connections: connections.data.connections,
    devices: devices.data.devices,
  });

  if (!setupIsHalfDone(state)) return null;

  const needsComputer = state === "needs-a-computer";

  return (
    // `role="status"`, like the connect-return banner beside it: worth announcing, not worth
    // interrupting for. Nothing here has failed and nothing is urgent.
    <Panel role="status">
      <p className={styles.sectionLine}>
        {needsComputer ? copy.setupNotice.needsComputer : copy.setupNotice.needsSource}
      </p>
      <div className={styles.sectionActions}>
        {/*
            * One destination for both arms.
            *             A bare `/start` derives step one, which is right for *connect a source* and a lie for
            * add your computer* — that arm's condition (`needs-a-computer`: a source, no live Device)
            *             is the step-two condition exactly, so the param can never send anybody to the wrong
            *             half.
            */}
        <Link to="/start" search={needsComputer ? { step: "computer" } : {}} className="link">
          {needsComputer ? copy.setupNotice.needsComputerAction : copy.setupNotice.needsSourceAction}
        </Link>
      </div>
    </Panel>
  );
}
