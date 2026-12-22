import type { SourceInstallGuideWire } from "@moat8/contract";

/**
 * **The connect guide**. The merchant builds
 * their own app in the Dev Dashboard of their own store and hands us three values; after a disconnect the
 * app is theirs to delete.
 *
 * Served rather than typed into `apps/web`, as every guide is.
 */
export const SHOPIFY_INSTALL: SourceInstallGuideWire = {
  heading: "Create an app for your store",
  lede:
    "Shopify lets you give read access to your own store through an app you create in the Dev Dashboard. It takes " +
    "about five minutes. Moat8 only reads orders, customers and products, and changes nothing in your store.",
  app_url: "https://dev.shopify.com/dashboard",
  steps: [
    {
      text: "In your Shopify admin open **Settings** → **Apps** → **Develop apps**, then **Build apps in Dev Dashboard**.",
      link: null,
      warning: null,
      note: null,
      copyable: null,
    },
    {
      text: "Choose **Create app**, name it, and create a version with these access scopes, then **Release** it.",
      link: "Dev Dashboard",
      warning: null,
      note: { text: "If it asks for an App URL, use Shopify's default page.", copyable: "https://shopify.dev/apps/default-app-home" },
      copyable: "read_orders,read_customers,read_products",
    },
    {
      text: "Choose **Install app** and install it on your store.",
      link: null,
      warning: null,
      note: null,
      copyable: null,
    },
    {
      text: "Open the app's **Settings** and copy the **Client ID** and the **Client secret**. Your store's address is in **Settings** → **Domains** and ends in myshopify.com.",
      link: null,
      warning: null,
      note: null,
      copyable: null,
    },
    {
      text: "Paste the store address, Client ID and Client secret into Moat8 to connect. If you later disconnect Moat8, delete this app yourself in the Dev Dashboard.",
      link: null,
      warning: null,
      note: null,
      copyable: null,
    },
  ],
  missing_grants_repair:
    "In the Dev Dashboard, open the app, create a new version with **read_orders**, **read_customers** and " +
    "**read_products**, **Release** it, and approve the update in your store's admin.",
  credential_label: "Client secret",
  credential_hint: "From the app's Settings in the Dev Dashboard, next to the Client ID.",
  read_only_note: "Only reads orders, customers and products. Nothing in your store is changed.",
};
