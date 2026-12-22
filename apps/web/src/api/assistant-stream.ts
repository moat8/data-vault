import { ASSISTANT_PATH } from "@moat8/contract";
import { ApiFailure, NetworkFailure, failureFrom } from "./api-failure.js";
import { CSRF_HEADER, readCsrfToken } from "./csrf.js";
import { publishSessionEnded } from "./session-ended.js";

/**
 * **The third wire-edge file: the help assistant's one streaming write**.
 *
 * `mutate` cannot carry it, because its answer is a `text/event-stream` read token by token rather
 * than one JSON body parsed by a schema. So it gets its own door, and the door is held to
 * `mutate`'s rules so it is not a way around them:
 *
 * - it sends the CSRF echo, even though the assistant does not check it.
 *
 * One exported function, which can only be given a body — the path is fixed here.
 */
export async function postAssistantMessage(body: unknown): Promise<Response> {
  const token = readCsrfToken();
  if (token === null) {
    publishSessionEnded();
    throw new ApiFailure({ status: 401, error: "unauthorized" });
  }

  let response: Response;
  try {
    response = await fetch(`${ASSISTANT_PATH}/chat`, {
      method: "POST",
      headers: { accept: "text/event-stream", "content-type": "application/json", [CSRF_HEADER]: token },
      body: JSON.stringify(body),
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
    });
  } catch (cause) {
    throw new NetworkFailure(cause);
  }

  if (!response.ok) {
    const failure = await failureFrom(response);
    if (failure.status === 401) publishSessionEnded();
    throw failure;
  }
  return response;
}
