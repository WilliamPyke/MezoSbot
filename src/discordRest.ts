/**
 * Where the bot sends Discord REST requests.
 *
 * With DISCORD_REST_PROXY_URL set, REST calls go through the Cloudflare Worker in
 * deploy/discord-proxy instead of straight to discord.com, so a Cloudflare block on
 * the host's shared IP ("error code: 1015") does not stop replies. The gateway
 * websocket is unaffected and still connects directly.
 */
import type { RESTOptions } from "discord.js";

export const DISCORD_API = "https://discord.com/api";
export const PROXY_SECRET_HEADER = "x-proxy-secret";

export type DiscordRestProxy = { url: string; secret: string } | null;

/** Reads the proxy settings; a URL without a secret is a configuration error, not a silent fallback. */
export function readDiscordRestProxy(env: NodeJS.ProcessEnv = process.env): DiscordRestProxy {
  const url = (env.DISCORD_REST_PROXY_URL ?? "").trim().replace(/\/+$/, "").replace(/\/api$/, "");
  const secret = (env.DISCORD_REST_PROXY_SECRET ?? "").trim();
  if (!url) return null;
  if (!/^https:\/\//.test(url)) throw new Error("DISCORD_REST_PROXY_URL must be an https:// URL");
  if (!secret) throw new Error("DISCORD_REST_PROXY_URL is set but DISCORD_REST_PROXY_SECRET is not");
  return { url, secret };
}

/** The API base, e.g. https://discord.com/api or https://<worker>/api. */
export function discordApiBase(proxy: DiscordRestProxy): string {
  return proxy ? `${proxy.url}/api` : DISCORD_API;
}

/** Headers to add to every Discord REST request. */
export function discordRestHeaders(proxy: DiscordRestProxy): Record<string, string> {
  return proxy ? { [PROXY_SECRET_HEADER]: proxy.secret } : {};
}

/** Options for discord.js's REST client (Client's `rest` option, or `new REST(...)`). */
export function discordRestOptions(proxy: DiscordRestProxy): Partial<RESTOptions> {
  return proxy ? { api: discordApiBase(proxy), headers: discordRestHeaders(proxy) } : {};
}
