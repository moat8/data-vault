import { Link } from "@tanstack/react-router";
import { copy } from "../copy.js";
import { PageHeader } from "../ui/PageHeader.js";
import styles from "./screens.module.css";

/**
 * A pathname this app does not have.
 *
 * **This is the SPA's 404, and it answers only for the SPA's path space.** A miss under an API
 * prefix never reaches here: the router in front sends `/api/dashboard/nope` to `apps/api`, which
 * answers with the `{error, message, details}` envelope.
 * Serving this page in place of a missing endpoint is the one-line mistake in every naive SPA
 * config, and the table exists to make it impossible rather than unlikely.
 */
export function NotFoundScreen() {
  return (
    <div className={styles.centered}>
      <PageHeader title={copy.notFound.title} lede={copy.notFound.lede} />
      <Link to="/" className="link">
        {copy.notFound.home}
      </Link>
    </div>
  );
}
