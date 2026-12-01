import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { discordApiBase, discordRestOptions, readDiscordRestProxy } from "../src/discordRest.js";
// @ts-expect-error plain-JS Worker module without type declarations
import proxy from "../deploy/discord-proxy/index.js";

describe("readDiscordRestProxy", () => {
  it("talks to discord.com directly when no proxy is set", () => {
    const p = readDiscordRestProxy({});
    assert.equal(p, null);
    assert.equal(discordApiBase(p), "https://discord.com/api");
    assert.deepEqual(discordRestOptions(p), {});
  });

  it("normalises the URL and sends the secret header", () => {
    const p = readDiscordRestProxy({ DISCORD_REST_PROXY_URL: "https://p.example.dev/api/", DISCORD_REST_PROXY_SECRET: "s3" });
    assert.deepEqual(discordRestOptions(p), { api: "https://p.example.dev/api", headers: { "x-proxy-secret": "s3" } });
  });

  it("refuses a URL without a secret, or a non-https URL", () => {
    assert.throws(() => readDiscordRestProxy({ DISCORD_REST_PROXY_URL: "https://p.example.dev" }), /SECRET/);
    assert.throws(
      () => readDiscordRestProxy({ DISCORD_REST_PROXY_URL: "http://p.example.dev", DISCORD_REST_PROXY_SECRET: "x" }),
      /https/,
    );
  });
});

describe("discord-proxy Worker", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function capture() {
    const calls: { url: string; init: RequestInit }[] = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('{"ok":true}', { status: 429, headers: { "retry-after": "3", "x-ratelimit-scope": "user" } });
    }) as typeof fetch;
    return calls;
  }

  it("rejects requests without the right secret and paths outside /api", async () => {
    const calls = capture();
    const env = { PROXY_SECRET: "right" };
    assert.equal((await proxy.fetch(new Request("https://w.dev/api/v10/users/@me"), env)).status, 403);
    assert.equal(
      (await proxy.fetch(new Request("https://w.dev/api/v10/users/@me", { headers: { "x-proxy-secret": "wrong" } }), env)).status,
      403,
    );
    assert.equal((await proxy.fetch(new Request("https://w.dev/other", { headers: { "x-proxy-secret": "right" } }), env)).status, 404);
    assert.equal((await proxy.fetch(new Request("https://w.dev/api/x", { headers: { "x-proxy-secret": "" } }), {})).status, 403);
    assert.equal(calls.length, 0);
  });

  it("forwards to discord.com without the secret and passes the response through", async () => {
    const calls = capture();
    const res = await proxy.fetch(
      new Request("https://w.dev/api/v10/webhooks/1/tok/messages/@original?wait=true", {
        method: "PATCH",
        headers: { "x-proxy-secret": "right", authorization: "Bot t", "content-type": "application/json", "x-forwarded-for": "1.2.3.4" },
        body: '{"content":"hi"}',
      }),
      { PROXY_SECRET: "right" },
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://discord.com/api/v10/webhooks/1/tok/messages/@original?wait=true");
    assert.equal(calls[0].init.method, "PATCH");
    const sent = calls[0].init.headers as Headers;
    assert.equal(sent.get("authorization"), "Bot t");
    assert.equal(sent.get("x-proxy-secret"), null);
    assert.equal(sent.get("x-forwarded-for"), null);
    assert.equal(await new Response(calls[0].init.body).text(), '{"content":"hi"}');
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), "3");
    assert.equal(await res.text(), '{"ok":true}');
  });
});
