import type { QueryClient } from "@tanstack/react-query";
import { useQuery } from "@tanstack/react-query";
import { redirect } from "@tanstack/react-router";
import { sessionQueryOptions, signInMethodsQueryOptions } from "../session/session.js";

export const DEFAULT_SOURCE_CODE_URL = "https://github.com/moat8/data-vault";

/** The server's session response owns this switch; rebuilding a client never toggles it. */
export function useBillingEnabled(): boolean {
  const {data} = useQuery({...sessionQueryOptions(), enabled: false});
  return data !== undefined && data.billing_enabled !== false;
}

/** Whether the hosted help assistant & support desk is enabled on this deployment. */
export function useAssistantEnabled(): boolean {
  const {data} = useQuery({...sessionQueryOptions(), enabled: false});
  return data !== undefined && data.assistant_enabled !== false;
}

/** Whether this deployment publishes desktop installer downloads (`DESKTOP_RELEASES_REPO`). */
export function useDesktopDownloadsEnabled(): boolean {
  const {data} = useQuery({...sessionQueryOptions(), enabled: false});
  return data !== undefined && data.desktop_downloads_enabled !== false;
}

/** Public source repository URL for the AGPL §13 footer link; `null` hides it. */
export function useSourceCodeUrl(): string | null {
  const session = useQuery({...sessionQueryOptions(), enabled: false});
  const methods = useQuery({...signInMethodsQueryOptions(), enabled: false});
  if (session.data?.source_code_url !== undefined) return session.data.source_code_url;
  if (methods.data?.source_code_url !== undefined) return methods.data.source_code_url;
  return DEFAULT_SOURCE_CODE_URL;
}

export async function requireBilling({context}: {context: {queryClient: QueryClient}}) {
  const session = await context.queryClient.ensureQueryData(sessionQueryOptions());
  if (session.billing_enabled === false) throw redirect({to: "/", replace: true});
}
