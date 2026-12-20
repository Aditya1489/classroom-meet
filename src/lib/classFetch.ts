import { isOpenDemoClass } from "../engine/demoAccess";

/**
 * fetch for a call about one class.
 *
 * A demo class lives only on the media server: the backend has no record of it and refuses every call
 * about it. While a demo class is open in this tab, nothing about it is sent. The caller gets a
 * "no such class" answer instead, and takes the not-available path it already has for a refusal.
 * Every other class is sent exactly as before.
 */
export function fetchForClass(
  roomCode: string,
  url: string,
  init?: RequestInit,
  doFetch: (url: string, init?: RequestInit) => Promise<Response> = (u, i) => fetch(u, i)
): Promise<Response> {
  if (isOpenDemoClass(roomCode)) {
    return Promise.resolve(
      new Response(JSON.stringify({ error: "A demo class is not kept on the backend", code: "DEMO_CLASS" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      })
    );
  }
  return doFetch(url, init);
}
