import { expect, test } from "@playwright/test";

test("two players in one room see the same messages in the same order", async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  const b = await (await browser.newContext()).newPage();

  await a.goto("/");
  await a.getByTestId("nickname").fill("Ana");
  await a.getByTestId("create").click();
  const code = (await a.getByTestId("room-code").textContent())!.trim();
  expect(code).toMatch(/^[A-Z2-9]{6}$/);
  await expect(a.getByTestId("status")).toHaveText("live");

  await b.goto("/");
  await b.getByTestId("nickname").fill("Ben");
  await b.getByTestId("code-input").fill(code);
  await b.getByTestId("join").click();
  await expect(b.getByTestId("status")).toHaveText("live");

  for (const [page, text] of [[a, "hello from Ana"], [b, "hi Ana"], [a, "ready?"]] as const) {
    await page.getByTestId("message").fill(text);
    await page.getByTestId("send").click();
  }

  const expected = ["#1 Ana: hello from Ana", "#2 Ben: hi Ana", "#3 Ana: ready?"];
  await expect(a.getByTestId("log").locator("li")).toHaveText(expected);
  await expect(b.getByTestId("log").locator("li")).toHaveText(expected);
});
