import { expect, test, type Page } from "@playwright/test";

// The real game on the unstyled board in two browsers: same seq and data-state-hash
// everywhere, a reload keeps the seat, and a seat link moves the seat to another browser.

const hashOf = async (p: Page) => (await p.getByTestId("game").getAttribute("data-state-hash"))!;

/** Both pages live at the same seq, with the same public state hash. */
async function expectSame(a: Page, b: Page) {
  await expect(a.getByTestId("status")).toHaveText("live");
  await expect(b.getByTestId("status")).toHaveText("live");
  await expect(b.getByTestId("seq")).toHaveText((await a.getByTestId("seq").textContent())!);
  await expect(b.getByTestId("game")).toHaveAttribute("data-state-hash", await hashOf(a));
}

/** Clicks the first preferred command any page offers (waits for one), then waits for the seq to move. */
async function act(pages: Page[], prefer: string[]): Promise<string> {
  let hit: { p: Page; type: string } | null = null;
  await expect
    .poll(
      async () => {
        for (const type of prefer) for (const p of pages) if ((await p.getByTestId(`cmd-${type}`).count()) > 0) return (hit = { p, type }).type;
        return null;
      },
      { timeout: 15_000 },
    )
    .not.toBeNull();
  const { p, type } = hit!;
  const seq = (await p.getByTestId("seq").textContent())!;
  await p.getByTestId(`cmd-${type}`).first().click();
  await expect(p.getByTestId("seq")).not.toHaveText(seq);
  return type;
}

const ownedCount = async (p: Page) => (await p.getByTestId("players").locator("tbody tr td:nth-child(11)").allTextContents()).join(" ").trim().split(/\s+/).filter(Boolean).length;

/** The page whose player can roll now (waits for the pacing floor). */
async function roller(pages: Page[]): Promise<Page> {
  await expect
    .poll(async () => {
      for (const p of pages) if ((await p.getByTestId("cmd-Roll").count()) > 0) return true;
      return false;
    })
    .toBe(true);
  for (const p of pages) if ((await p.getByTestId("cmd-Roll").count()) > 0) return p;
  throw new Error("nobody can roll");
}

test("two browsers play the real game in sync, and a reload keeps the seat", async ({ browser }) => {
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
  for (const p of [a, b]) await expect(p.getByTestId("players").locator("tbody tr")).toHaveCount(2);
  await expectSame(a, b);

  // Lobby: the host cannot start until Ben is ready.
  await expect(a.getByTestId("cmd-HostStart")).toHaveCount(0);
  await b.getByTestId("cmd-SetReady").click();
  await a.getByTestId("cmd-HostStart").click();
  for (const p of [a, b]) await expect(p.getByTestId("phase")).toHaveText("awaitRoll");
  await expect(a.getByTestId("timer")).toHaveText(/^\d+$/);
  expect(Number(await a.getByTestId("timer").textContent())).toBeGreaterThan(0);
  await expect(a.getByTestId("board").locator("tbody tr")).toHaveCount(40);

  // The turn player rolls; both browsers see the same dice and state.
  const first = await roller([a, b]);
  await first.getByTestId("cmd-Roll").click();
  await expect(first.getByTestId("last-roll")).toBeVisible();
  await expectSame(a, b);
  await expect(a.getByTestId("last-roll")).toHaveText((await b.getByTestId("last-roll").textContent())!);

  // Play on: buy when possible and end turns, until a property is bought and a turn has ended after it.
  let bought = false;
  let endedAfterBuy = false;
  for (let i = 0; i < 60 && !endedAfterBuy; i++) {
    const did = await act([a, b], ["Buy", "PayCellFine", "ChooseShuttle", "EndTurn", "Roll"]);
    if (did === "Buy") bought = true;
    if (did === "EndTurn" && bought) endedAfterBuy = true;
  }
  expect(endedAfterBuy).toBe(true);
  expect(await ownedCount(a)).toBeGreaterThan(0);
  await expectSame(a, b);

  // Reload: same seat, same state.
  await b.reload();
  await expect(b.getByTestId("you")).toHaveText("Seat 1");
  await expectSame(a, b);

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
  await expectSame(c, b);

  await Promise.all([ctxA.close(), ctxB.close(), ctxC.close()]);
});

test("hot-seat debug board: two players on one screen", async ({ page }) => {
  await page.goto("/debug");
  await page.getByTestId("hotseat-names").fill("Ana, Ben");
  await page.getByTestId("hotseat-start").click();
  await expect(page.getByTestId("players").locator("tbody tr")).toHaveCount(2);
  await page.getByTestId("controls-1").getByTestId("cmd-SetReady").click();
  await page.getByTestId("controls-0").getByTestId("cmd-HostStart").click();
  await expect(page.getByTestId("phase")).toHaveText("awaitRoll");
  await expect(page.getByTestId("cmd-Roll")).toHaveCount(1, { timeout: 10_000 });
  const before = await hashOf(page);
  await page.getByTestId("cmd-Roll").click();
  await expect(page.getByTestId("last-roll")).toBeVisible();
  expect(await hashOf(page)).not.toBe(before);
  // Both players take turns on the one screen until someone has bought and ended a turn.
  let bought = false;
  let endedAfterBuy = false;
  for (let i = 0; i < 60 && !endedAfterBuy; i++) {
    const did = await act([page], ["Buy", "PayCellFine", "ChooseShuttle", "EndTurn", "Roll"]);
    if (did === "Buy") bought = true;
    if (did === "EndTurn" && bought) endedAfterBuy = true;
  }
  expect(endedAfterBuy).toBe(true);
  expect(await ownedCount(page)).toBeGreaterThan(0);

  // A reload offers the saved table, and it comes back as it was.
  const owned = await ownedCount(page);
  const seq = Number(await page.getByTestId("seq").textContent());
  await page.reload();
  await page.getByTestId("hotseat-resume").click();
  await expect(page.getByTestId("players").locator("tbody tr")).toHaveCount(2);
  // seq is the same, or one more if the restore shifted the deadlines (TimersRebased).
  const back = Number(await page.getByTestId("seq").textContent());
  expect(back - seq).toBeGreaterThanOrEqual(0);
  expect(back - seq).toBeLessThanOrEqual(1);
  expect(await ownedCount(page)).toBe(owned);
});
