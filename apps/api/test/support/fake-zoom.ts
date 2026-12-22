import { createServer } from "node:http";
import { listenOnEphemeralPort } from "./ephemeral-server.js";

/**
 * Synthetic Zoom in the shapes the live probe of 2026-11-10 saw: a dated recordings listing that echoes
 * `from`, and a `download_url` that answers `302` to a signed URL serving the file as octet-stream.
 * Not evidence of a live grant.
 */
export const ZOOM_TEST_USER = { id: "zUsr4kQ9bT2x", email: "amelia@example.test", created_at: "2026-10-01T08:00:00Z" };
export const ZOOM_TEST_ACCESS_TOKEN = "synthetic-zoom-access";
const ZOOM_TEST_VTT = "WEBVTT\n\n1\n00:00:01.240 --> 00:00:04.100\nAmelia Hart: Добрый день, начинаем.\n";


export async function startFakeZoom() {
  const calls: { readonly url: URL }[] = [];
  let meetings: readonly unknown[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://localhost");
    calls.push({ url });
    const json = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.headers.authorization !== `Bearer ${ZOOM_TEST_ACCESS_TOKEN}`) return json(401, { code: 124, message: "Invalid access token." });
    if (url.pathname === "/v2/users/me") return json(200, ZOOM_TEST_USER);
    if (url.pathname === "/v2/users/me/recordings") {
      const from = url.searchParams.get("from")!;
      const to = url.searchParams.get("to")!;
      const inside = meetings.filter((meeting) => {
        const day = String((meeting as { start_time: string }).start_time).slice(0, 10);
        return from <= day && day <= to;
      });
      return json(200, { from, to, page_size: 300, total_records: inside.length, next_page_token: "", meetings: inside });
    }
    if (url.pathname.startsWith("/rec/download/")) {
      response.writeHead(302, { location: `/signed/${url.pathname.slice("/rec/download/".length)}.vtt?Signature=synthetic` });
      return response.end();
    }
    if (url.pathname.startsWith("/signed/")) {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      return response.end(ZOOM_TEST_VTT);
    }
    return json(404, { code: 3301, message: "There is no recording for this session" });
  });
  const { url: origin } = await listenOnEphemeralPort(server, "fake Zoom");
  return {
    origin, calls,
    setMeetings: (next: readonly unknown[]) => { meetings = next; },
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); },
  };
}
