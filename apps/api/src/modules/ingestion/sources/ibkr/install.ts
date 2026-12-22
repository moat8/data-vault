import type { SourceInstallGuideWire } from "@moat8/contract";

/**
 * **How a person gets a Flex token and a Query ID**  — in IBKR's own labels, so the
 * banned-word scan does not apply (`sourceInstallGuideSchema`). Block B owns this file and checks every
 * label against the research before the live pass.
 */
export const IBKR_INSTALL: SourceInstallGuideWire = {
  heading: "Get a Flex token and a Query ID",
  lede:
    "Interactive Brokers gives statements to other apps through its Flex Web Service. You switch it on once in " +
    "Client Portal, create one Activity Flex Query for one account, and paste the token and the Query ID here. " +
    "Statements are read at most twice a day: Interactive Brokers updates them once a day, after the close.",
  app_url: "https://www.interactivebrokers.com/sso/Login",
  steps: [
    {
      text: "Sign in to **Client Portal** and open **Performance & Reports** → **Flex Queries**.",
      link: "Client Portal",
      warning: null,
      note: null,
      copyable: null,
    },
    {
      text:
        "Open **Flex Web Service Configuration**, switch the service on and generate a token. Choose a validity " +
        "of **1 year** and leave **Valid For IP Address** empty.",
      link: null,
      warning: {
        title: "A new token stops the old one",
        body:
          "Generating a token switches off the previous one for every app that uses it. Do not paste a wrong token " +
          "many times in a row: after repeated failures Interactive Brokers blocks the service for a while.",
      },
      note: null,
      copyable: null,
    },
    {
      text:
        "Create an **Activity Flex Query** for one account with all eight sections: **Account Information**, " +
        "**Cash Report**, **Net Asset Value (NAV)**, **Open Positions** (Summary), **Trades** (Executions), " +
        "**Cash Transactions** (Detail), **Transfers** and **Corporate Actions** — each with all its fields. Keep a " +
        "section even if it stays empty: a query that lacks one is refused. Format **XML**; keep the default date and " +
        "time format.",
      link: null,
      warning: null,
      note: null,
      copyable: null,
    },
    {
      text: "Save the query and copy its **Query ID** from the **Info** icon next to it.",
      link: null,
      warning: null,
      note: null,
      copyable: null,
    },
  ],
  missing_grants_repair:
    "Open the query in **Flex Queries**, add what is missing — a section, a field or a level of detail — and save " +
    "it; the Query ID stays the same. Then add Interactive Brokers again.",
  credential_label: "Flex token",
  credential_hint: "From Flex Web Service Configuration in Client Portal, valid for one year.",
  read_only_note: "Only reads statements. Nothing in Interactive Brokers is changed.",
};
