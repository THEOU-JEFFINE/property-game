import { expect, test, type Page } from "@playwright/test";

// Stage 1 toy game in two browsers: same counter and same data-state-hash everywhere,
// a reload keeps the seat, and a seat link moves the seat to another browser.

const hashOf = async (p: Page) => (await p.getByTestId("game").getAttribute("data-state-hash"))!;

/** Both pages at the same seq, with the same public state hash and counter. */
async function expectSame(a: Page, b: Page, counter?: number) {
  await expect(a.getByTestId("status")).toHaveText("live");
  await expect(b.getByTestId("status")).toHaveText("live");
  await expect(b.getByTestId("seq")).toHaveText((await a.getByTestId("seq").textContent())!);
  await expect(b.getByTestId("game")).toHaveAttribute("data-state-hash", await hashOf(a));
  const value = (await a.getByTestId("counter").textContent())!;
  await expect(b.getByTestId("counter")).toHaveText(value);
  if (counter !== undefined) expect(Number(value)).toBe(counter);
  return Number(value);
}

test("two browsers play the toy game in sync, and a reload keeps the seat", async ({ browser }) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const a = await ctxA.newPage();
  const b = await ctxB.newPage();

  await a.goto("/");
  await a.getByTestId("nickname").fill("Ana");
  await a.getByTestId("create").click();
  await expect(a.getByTestId("status")).toHaveText("live");
  const code = (await a.getByTestId("room-code").textContent())!.trim();
  expect(code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
  await expect(a.getByTestId("you")).toHaveText("Seat 0 (host)");
  await expect(a).toHaveURL(new RegExp(`/\\?room=${code}$`));

  await b.goto("/");
  await b.getByTestId("nickname").fill("Ben");
  await b.getByTestId("code-input").fill(code);
  await b.getByTestId("join").click();
  await expect(b.getByTestId("you")).toHaveText("Seat 1");
  for (const p of [a, b]) await expect(p.getByTestId("seats").locator("li")).toHaveCount(2);
  await expectSame(a, b, 0);

  // Start, then seat 0 rolls and ends the turn; seat 1 rolls.
  await expect(b.getByTestId("start")).toBeDisabled();
  await a.getByTestId("start").click();
  for (const p of [a, b]) await expect(p.getByTestId("phase")).toHaveText("playing");
  await expect(a.getByTestId("timer")).toHaveText(/^\d+$/);
  const left = Number(await a.getByTestId("timer").textContent());
  expect(left).toBeGreaterThan(0);
  expect(left).toBeLessThanOrEqual(30);

  await a.getByTestId("roll").click();
  await expect(a.getByTestId("last-roll")).toBeVisible();
  const afterA = await expectSame(a, b);
  expect(afterA).toBeGreaterThanOrEqual(2);
  await a.getByTestId("end-turn").click();
  for (const p of [a, b]) await expect(p.getByTestId("active-seat")).toHaveText("1");
  await expect(a.getByTestId("roll")).toBeDisabled();
  await b.getByTestId("roll").click();
  await expect(b.getByTestId("roll")).toBeDisabled();
  const afterB = await expectSame(a, b);
  expect(afterB).toBeGreaterThan(afterA);

  // A private card: only its owner sees the value; the public hash still matches.
  await b.getByTestId("draw").click();
  await expect(b.getByTestId("hand")).toHaveText(/my cards \d/);
  await expect(a.getByTestId("seat-1")).toContainText("cards 1");
  await expect(a.getByTestId("hand")).toHaveCount(0);
  await expectSame(a, b, afterB);

  // Reload: same seat, same state.
  await b.reload();
  await expect(b.getByTestId("you")).toHaveText("Seat 1");
  await expect(b.getByTestId("hand")).toHaveText(/my cards \d/);
  await expectSame(a, b, afterB);

  // The seat link opens seat 0 in a fresh browser; the old tab is superseded and stays down.
  const link = (await a.getByTestId("recovery-link").textContent())!;
  expect(link).toContain(`/r/${code}#k=`);
  const ctxC = await browser.newContext();
  const c = await ctxC.newPage();
  await c.goto(link);
  await expect(c).toHaveURL(new RegExp(`/\\?room=${code}$`));
  await expect(c.getByTestId("you")).toHaveText("Seat 0 (host)");
  await expect(a.getByTestId("status")).toHaveText("superseded");
  await expect(a.getByTestId("play-here")).toBeVisible();
  await expectSame(c, b, afterB);

  await Promise.all([ctxA.close(), ctxB.close(), ctxC.close()]);
});
