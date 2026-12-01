// Forwards the bot's Discord REST requests (https://<worker>/api/...) to https://discord.com/api/...
//
// Discord's Cloudflare blocks an IP for about an hour ("error code: 1015") after 10,000 invalid
// requests from it in 10 minutes. Render's free services share outbound IPs with other tenants,
// so the bot has been blocked for traffic it did not send (Virginia in November 2026, Ohio on
// 2026-12-01). Sending REST calls from this Worker takes Render's IP out of the path. The gateway
// websocket still connects directly; it is not affected by these blocks.
//
// Only requests carrying the shared secret in x-proxy-secret are forwarded, so this is not an
// open proxy. Set it with `wrangler secret put PROXY_SECRET`, and give the bot the same value as
// DISCORD_REST_PROXY_SECRET.

const DISCORD_ORIGIN = "https://discord.com";
export const SECRET_HEADER = "x-proxy-secret";

// Headers that describe the hop to this Worker rather than the bot's request.
const HOP_HEADERS = [
  SECRET_HEADER,
  "host",
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "cf-worker",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-real-ip",
];

async function sameSecret(given, expected) {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(given)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return new Response("Not found", { status: 404 });
    if (!env.PROXY_SECRET || !(await sameSecret(request.headers.get(SECRET_HEADER) ?? "", env.PROXY_SECRET))) {
      return new Response("discord-proxy: missing or wrong x-proxy-secret", { status: 403 });
    }

    const headers = new Headers(request.headers);
    for (const name of HOP_HEADERS) headers.delete(name);
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const upstream = await fetch(`${DISCORD_ORIGIN}${url.pathname}${url.search}`, {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      redirect: "manual",
    });
    // Pass status, rate-limit headers and body through untouched: @discordjs/rest reads them.
    return new Response(upstream.body, upstream);
  },
};
