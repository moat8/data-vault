import { Fragment } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSourceCodeUrl } from "../billing/enabled.js";
import { copy } from "../copy.js";
import { sessionQueryOptions, signInMethodsQueryOptions } from "../session/session.js";
import { supportEmail } from "../support/api.js";
import { cx } from "../ui/cx.js";
import styles from "./LegalLinks.module.css";

/**
 * **The landing's legal pages, from inside the app**. They are
 * static pages of the same origin on both Flavors, outside the `/app` base path, so a plain anchor
 * leaves the router and the edge serves them. `/privacy` is the policy's address;
 * the older `/privacy-policy` only redirects to it.
 */
export const LEGAL_PATHS = {
  terms: "/terms",
  refunds: "/refunds",
  privacy: "/privacy",
  subprocessors: "/subprocessors",
  pricing: "/pricing",
} as const;

/** Under every screen: hosted legal pages when billing is on, plus the AGPL §13 source link. */
export function LegalFooter({ className }: { readonly className?: string }) {
  const session = useQuery({ ...sessionQueryOptions(), enabled: false });
  const methods = useQuery({ ...signInMethodsQueryOptions(), enabled: false });
  const hostedLinks = (session.data?.billing_enabled ?? methods.data?.billing_enabled) !== false;
  const email = supportEmail();
  const sourceCodeUrl = useSourceCodeUrl();

  if (!hostedLinks && !email && !sourceCodeUrl) return null;

  return (
    <footer className={cx(styles.footer, className)}>
      <nav aria-label={copy.legal.navLabel} className={styles.links}>
        {hostedLinks ? (
          <>
            <a href={LEGAL_PATHS.terms} target="_blank" rel="noopener noreferrer">{copy.legal.terms}</a>
            <a href={LEGAL_PATHS.refunds} target="_blank" rel="noopener noreferrer">{copy.legal.refunds}</a>
            <a href={LEGAL_PATHS.privacy} target="_blank" rel="noopener noreferrer">{copy.legal.privacy}</a>
            <a href={LEGAL_PATHS.subprocessors} target="_blank" rel="noopener noreferrer">{copy.legal.subprocessors}</a>
            <a href={LEGAL_PATHS.pricing} target="_blank" rel="noopener noreferrer">{copy.legal.pricing}</a>
          </>
        ) : null}
        {sourceCodeUrl ? (
          <a href={sourceCodeUrl} target="_blank" rel="noopener noreferrer">{copy.legal.sourceCode}</a>
        ) : null}
        {email ? <a href={`mailto:${email}`}>{email}</a> : null}
      </nav>
    </footer>
  );
}

/**
 * **Said before checkout opens** — Paddle's seller handbook: *make sure the buyer accepts their terms
 * & conditions and refund policy before they make a purchase*. The documents open in a new tab, so
 * the purchase stays where it is.
 */
export function PurchaseTerms({ className }: { readonly className?: string }) {
  const link = (href: string, label: string) => (
    <a className="link" href={href} target="_blank" rel="noopener noreferrer" aria-label={copy.billing.newTab(label)}>
      {label}
    </a>
  );
  const parts = copy.legal.agreement(link(LEGAL_PATHS.terms, copy.legal.terms), link(LEGAL_PATHS.refunds, copy.legal.refunds));
  return (
    <p className={cx(styles.purchase, className)}>
      {parts.map((part, index) => <Fragment key={index}>{part}</Fragment>)}
    </p>
  );
}
