import { sourceInstructionsPreamble, type SourceInstructions } from "../../../vault/instructions.js";

export const shopifyInstructions: SourceInstructions = {
  directory: "shopify",
  render: () => `# Shopify

${sourceInstructionsPreamble}
Paths relative to each \`<Connection-name>__<shop-id>\` directory listed in the Vault index:
- \`orders/YYYY/MM/YYYY-MM-DD Order <number>__order-<id>.md\`: UTC order-created date.
- \`customers/<name>__customer-<id>.md\`
- \`products/<title>__product-<id>.md\`
Kind-prefixed ids disambiguate names. An order's \`customer-<id>\` is an identity, not a guaranteed local path. Orders embed line items/refunds/fulfillments; products embed variants; customers embed addresses. \`More ... are not shown\` means a nested list was truncated. Read money with its currency.
Order Shopify admin links and product storefront URLs appear when available. There is no common YAML header. Source dates are business dates, not Sync completion. Selections, permissions, order history access and provider limits bound the export; do not assume the whole shop or media bytes are present.
`,
};
