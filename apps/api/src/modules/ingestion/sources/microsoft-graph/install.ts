import type { SourceInstallGuideWire } from "@moat8/contract";

/** Mail and Calendar use the shared Microsoft app; only their post-connect selection differs. */
export function outlookInstallGuide(kind: "mail" | "calendar"): SourceInstallGuideWire {
  const mail = kind === "mail";
  const content = mail ? "mailbox" : "calendars";
  const picks = mail ? "mail folders" : "calendars";
  return {
    heading: mail ? "Connect your Outlook mailbox" : "Connect your Outlook calendars",
    lede: `Use a personal Microsoft account or a work or school account with the ${content} you want to save. You do not need to register an app or enter a client secret.`,
    app_url: null,
    steps: [
      { text: "Choose **Continue** below and sign in to the Microsoft account you want Moat8 to read.", link: null, warning: null, note: null, copyable: null },
      { text: "Review the requested access and accept it to return to Moat8.", link: null, warning: null, note: null, copyable: null },
      { text: `Under **What to collect**, keep **Everything in this account** or choose **Only what I pick**, select the ${picks} you want to save and choose **Save**.`, link: null, warning: null, note: mail ? { text: "Expand a folder to see its subfolders. This connects the Microsoft mailbox, not other email accounts merely added to the Outlook app.", copyable: null } : null, copyable: null },
    ],
    missing_grants_repair: "Reconnect with the same Microsoft account and approve the requested access.",
    credential_label: "Microsoft account",
    credential_hint: "Sign in to Microsoft when prompted.",
    read_only_note: `Only reads the Microsoft account's ${content}. Nothing in Outlook is changed.`,
  };
}
