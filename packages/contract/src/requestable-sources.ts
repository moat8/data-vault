/**
 * **The Sources a person may ask for**: the Request
 * dialog's suggestions and the server's normalisation both read it. Where the Airweave fork has the
 * Source the slug **is** its `source_type`, so a request lines up with the catalog key if we ship it.
 * Entries the catalog already serves stay: typing one is still a data point, and the web hides them.
 */
export const REQUESTABLE_SOURCES: readonly {
  readonly slug: string;
  readonly name: string;
  /** A note the Request dialog shows when this entry is named — replaces the *already syncs* sentence. */
  readonly hint?: string;
  /** The `source_type` of a catalog Source that already syncs this — set only when true of what we ship. */
  readonly covered_by?: string;
}[] = [
  // From the Airweave fork (stubs, eval datasets and the two SharePoint variants left out) — some already in the catalog.
  { slug: "airtable", name: "Airtable" },
  { slug: "apollo", name: "Apollo" },
  { slug: "asana", name: "Asana" },
  { slug: "attio", name: "Attio" },
  { slug: "bitbucket", name: "Bitbucket" },
  { slug: "box", name: "Box" },
  { slug: "calcom", name: "Cal.com" },
  { slug: "clickup", name: "ClickUp" },
  { slug: "coda", name: "Coda" },
  { slug: "confluence", name: "Confluence" },
  { slug: "document360", name: "Document360" },
  { slug: "dropbox", name: "Dropbox" },
  { slug: "fireflies", name: "Fireflies" },
  { slug: "freshdesk", name: "Freshdesk" },
  { slug: "github", name: "GitHub" },
  { slug: "gitlab", name: "GitLab" },
  { slug: "gmail", name: "Gmail" },
  { slug: "google_calendar", name: "Google Calendar" },
  { slug: "google_docs", name: "Google Docs", covered_by: "google_drive" },
  { slug: "google_drive", name: "Google Drive" },
  { slug: "google_slides", name: "Google Slides" },
  { slug: "hubspot", name: "HubSpot" },
  { slug: "intercom", name: "Intercom" },
  { slug: "jira", name: "Jira" },
  { slug: "linear", name: "Linear" },
  { slug: "monday", name: "monday.com" },
  { slug: "notion", name: "Notion" },
  { slug: "onedrive", name: "OneDrive" },
  { slug: "onenote", name: "OneNote" },
  { slug: "outlook_calendar", name: "Outlook Calendar" },
  { slug: "outlook_mail", name: "Outlook Mail" },
  { slug: "pipedrive", name: "Pipedrive" },
  { slug: "powerpoint", name: "PowerPoint" },
  { slug: "salesforce", name: "Salesforce" },
  { slug: "servicenow", name: "ServiceNow" },
  { slug: "sharepoint", name: "SharePoint" },
  { slug: "shopify", name: "Shopify" },
  { slug: "slab", name: "Slab" },
  { slug: "slack", name: "Slack" },
  { slug: "slite", name: "Slite" },
  { slug: "stripe", name: "Stripe" },
  { slug: "teams", name: "Microsoft Teams" },
  { slug: "todoist", name: "Todoist" },
  { slug: "trello", name: "Trello" },
  { slug: "word", name: "Word" },
  { slug: "zendesk", name: "Zendesk" },
  { slug: "zoho_crm", name: "Zoho CRM" },
  { slug: "zoom", name: "Zoom" },
  // Built by us, not vendored from the fork — already in the catalog; kept so typing one still maps to its slug.
  { slug: "fathom", name: "Fathom" },
  { slug: "postgres", name: "PostgreSQL" },
  { slug: "telegram", name: "Telegram" },
  { slug: "tldv", name: "tl;dv" },
  // Neither ours nor the fork's.
  { slug: "bigquery", name: "BigQuery" },
  { slug: "clickhouse", name: "ClickHouse" },
  { slug: "discord", name: "Discord" },
  { slug: "excel", name: "Excel" },
  { slug: "figma", name: "Figma" },
  { slug: "gong", name: "Gong" },
  { slug: "google_sheets", name: "Google Sheets", covered_by: "google_drive" },
  { slug: "loom", name: "Loom" },
  { slug: "metabase", name: "Metabase" },
  { slug: "miro", name: "Miro" },
  { slug: "mongodb", name: "MongoDB" },
  { slug: "mysql", name: "MySQL" },
  { slug: "otter", name: "Otter.ai" },
  { slug: "redshift", name: "Redshift" },
  { slug: "snowflake", name: "Snowflake" },
  { slug: "whatsapp", name: "WhatsApp" },
];
