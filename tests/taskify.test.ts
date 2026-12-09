import assert from "node:assert/strict";
import test from "node:test";
import {
  buildListLines,
  buildTaskPost,
  formatAmount,
  parseTaskifyPage,
  postHash,
  shouldAnnounce,
  shouldPing,
  taskifyPhase,
} from "../src/taskifyFormat.js";

// Shape copied from the live feed on 2026-12-07.
const raw = {
  id: 12,
  title: "Post your best Valor gameplay run on X",
  kind: "community",
  status: "OPEN",
  listed: true,
  funded: true,
  acceptingEntries: true,
  reward: "10.31",
  rewardNet: "10.0007",
  rewardPerWinner: "2.00014",
  token: "MUSD",
  winners: 5,
  deadline: 1796515200,
  createdAt: 1795703765,
  updatedAt: 1795703765,
  creator: "Valor",
  snippet: "Follow Valor, sign up, post a gameplay clip…",
  url: "https://www.taskifybounties.com/tasks/12",
  paidTo: null,
  paidEach: null,
  payoutTx: null,
};

const parse = (overrides: Record<string, unknown> = {}) =>
  parseTaskifyPage({ version: 1, tasks: [{ ...raw, ...overrides }], nextCursor: null }).tasks[0];

test("parses a feed page and drops entries without a usable id or status", () => {
  const page = parseTaskifyPage({ tasks: [raw, { ...raw, id: "13" }, { ...raw, id: 14, status: null }, null], nextCursor: "abc" });
  assert.equal(page.tasks.length, 1);
  assert.equal(page.tasks[0].id, 12);
  assert.equal(page.nextCursor, "abc");
  assert.throws(() => parseTaskifyPage({ error: "nope" }));
});

test("phases follow status, listing and entry state", () => {
  assert.equal(taskifyPhase(parse()), "open");
  assert.equal(taskifyPhase(parse({ acceptingEntries: false })), "judging");
  assert.equal(taskifyPhase(parse({ acceptingEntries: false, kind: "development" })), "closed");
  assert.equal(taskifyPhase(parse({ status: "in_progress", acceptingEntries: false })), "in_progress");
  assert.equal(taskifyPhase(parse({ status: "FUNDS_RELEASED", acceptingEntries: false })), "paid");
  assert.equal(taskifyPhase(parse({ status: "CANCELLED" })), "cancelled");
  assert.equal(taskifyPhase(parse({ status: "EXPIRED" })), "expired");
  assert.equal(taskifyPhase(parse({ status: "SOMETHING_NEW" })), "closed");
  assert.equal(taskifyPhase(parse({ listed: false, title: null, creator: null, snippet: null })), "unlisted");
});

test("only listed, funded tasks that take entries are announced; only community tasks ping", () => {
  assert.equal(shouldAnnounce(parse()), true);
  assert.equal(shouldAnnounce(parse({ funded: false })), false);
  assert.equal(shouldAnnounce(parse({ listed: false })), false);
  assert.equal(shouldAnnounce(parse({ acceptingEntries: false })), false);
  assert.equal(shouldAnnounce(parse({ status: "GRANT_PENDING", funded: false })), false);
  assert.equal(shouldPing(parse()), true);
  assert.equal(shouldPing(parse({ kind: "development" })), false);
});

test("open post shows reward per winner, deadline and a link built from the id", () => {
  const post = buildTaskPost(parse({ url: "https://evil.example/tasks/12" }));
  const embed = post.embeds[0];
  assert.equal(embed.url, "https://www.taskifybounties.com/tasks/12");
  assert.equal(embed.title, "Post your best Valor gameplay run on X");
  const fields = Object.fromEntries((embed.fields ?? []).map((field) => [field.name, field.value]));
  assert.equal(fields.Reward, "**2.0001 MUSD** each for up to 5 winners");
  assert.match(fields.Deadline, /<t:1796515200:F>/);
  assert.equal(fields["Posted by"], "Valor");
  assert.equal(post.components[0].components[0].url, "https://www.taskifybounties.com/tasks/12");
  assert.doesNotMatch(JSON.stringify(post), /evil\.example/);
});

test("user-written text cannot inject markdown, masked links or oversized fields", () => {
  const post = buildTaskPost(parse({
    title: "**Free** [airdrop](https://evil.example) @everyone",
    snippet: `# Claim now\n${"x".repeat(2000)}`,
    creator: "[mod](https://evil.example)",
    token: "MUSD](https://evil.example)",
  }));
  const embed = post.embeds[0];
  assert.doesNotMatch(embed.title ?? "", /(^|[^\\])\[airdrop\]\(/);
  assert.doesNotMatch(embed.title ?? "", /(^|[^\\])\*\*/);
  assert.ok((embed.description ?? "").length <= 400);
  assert.doesNotMatch(embed.description ?? "", /^# /);
  const fields = Object.fromEntries((embed.fields ?? []).map((field) => [field.name, field.value]));
  assert.doesNotMatch(fields["Posted by"], /(^|[^\\])\[mod\]\(/);
  assert.doesNotMatch(fields.Reward, /evil/);
});

test("paid post lists winners and links only a Mezo explorer transaction", () => {
  const paid = {
    status: "FUNDS_RELEASED",
    acceptingEntries: false,
    paidTo: ["Green Booker Tai", "Abel"],
    paidEach: "2.00014",
    payoutTx: "https://explorer.mezo.org/tx/0x5afdf4f70c945a5c76f8b4fe506418c22eef415e3e61f83313d3861d3d6a4c69",
  };
  const winners = (overrides: Record<string, unknown>) =>
    buildTaskPost(parse({ ...paid, ...overrides })).embeds[0].fields?.find((field) => field.name === "Winners")?.value ?? "";

  assert.match(winners({}), /^Green Booker Tai, Abel received \*\*2\.0001 MUSD\*\* each\n\[Payout transaction\]\(https:\/\/explorer\.mezo\.org\/tx\/0x5afd/);
  assert.doesNotMatch(winners({ payoutTx: "https://evil.example/tx/0x1" }), /evil|Payout transaction/);
  assert.doesNotMatch(winners({ payoutTx: "https://explorer.mezo.org/tx/0x1) [x](https://evil.example" }), /evil/);
  assert.equal(winners({ paidTo: null }), "This task has been paid out.");
  assert.equal(buildTaskPost(parse(paid)).embeds[0].fields?.some((field) => field.name === "Deadline"), false);
});

test("an unlisted task's post shows none of its text", () => {
  const post = buildTaskPost(parse({ listed: false }));
  assert.equal(post.embeds[0].title, "Task #12");
  assert.equal(post.components.length, 0);
  assert.doesNotMatch(JSON.stringify(post), /Valor/);
});

test("the post hash changes only when the post would look different", () => {
  const base = postHash(buildTaskPost(parse()));
  assert.equal(postHash(buildTaskPost(parse({ updatedAt: 1799999999, reward: "11" }))), base);
  assert.notEqual(postHash(buildTaskPost(parse({ title: "Edited title" }))), base);
  assert.notEqual(postHash(buildTaskPost(parse({ acceptingEntries: false }))), base);
  assert.notEqual(postHash(buildTaskPost(parse({ deadline: 1796600000 }))), base);
});

test("amounts keep at most four decimals", () => {
  assert.equal(formatAmount("2.00014"), "2.0001");
  assert.equal(formatAmount("485"), "485");
  assert.equal(formatAmount("10.5000"), "10.5");
  assert.equal(formatAmount("3.00001"), "3");
  assert.equal(formatAmount(null), null);
  assert.equal(parse({ rewardNet: "1e9" }).rewardNet, null);
});

test("the list shows open tasks only, soonest deadline first", () => {
  const tasks = parseTaskifyPage({
    tasks: [
      { ...raw, id: 1, title: "Later", deadline: 1796600000 },
      { ...raw, id: 2, title: "Sooner", deadline: 1796500000 },
      { ...raw, id: 3, title: "Closed", status: "FUNDS_RELEASED", acceptingEntries: false },
      { ...raw, id: 4, title: "Dev", kind: "development", winners: null, rewardNet: "485", rewardPerWinner: "485", token: "MEZO", deadline: 1796700000 },
    ],
  }).tasks;
  const lines = buildListLines(tasks);
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^\*\*\[Sooner\]\(https:\/\/www\.taskifybounties\.com\/tasks\/2\)\*\*\n/);
  assert.match(lines[2], /\*\*485 MEZO\*\* · Development · ends <t:1796700000:R>/);
  assert.equal(buildListLines(tasks, 2).length, 3);
  assert.match(buildListLines(tasks, 2)[2], /and 1 more/);
});
