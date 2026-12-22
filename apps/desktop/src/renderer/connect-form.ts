/**
 * The Connect dialog's one submit-time rule, pulled out of the component so it can be tested
 * without a DOM. Returns the error string to show, or `null` when the form may be submitted.
 *
 * Only the Setup code is required: the name is optional (one is generated) and the folder is
 * optional too (the Vault defaults to `<defaultVaultRoot>/<name>`). A *chosen* folder's own
 * emptiness is validated separately, the moment it is picked.
 */
export function validateConnect(input: { setupCode: string }): string | null {
  if (!input.setupCode.trim()) return "A Setup code is required.";
  return null;
}
