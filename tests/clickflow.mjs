// Click flow from HANDOFF.md against a running app (`make up`), at desktop and phone width.
// PLAYWRIGHT_PATH points at Playwright if it is not installed here; SHOTS=<dir> saves screenshots.
// It empties every bin, so do not point it at data you want to keep.
import assert from "node:assert/strict";

const { chromium } = await import(process.env.PLAYWRIGHT_PATH ?? "playwright");
const base = process.env.BASE_URL ?? "http://localhost:8001";
const shots = process.env.SHOTS;
const browser = await chromium.launch();

for (const [width, height] of [[1280, 800], [390, 844]]) {
  const page = await browser.newPage({ viewport: { width, height } });
  const problems = [];
  page.on("pageerror", (e) => problems.push(e.message));
  // The missing user (404) and the sixth shard (409) are provoked on purpose.
  page.on("console", (m) => { if (m.type() === "error" && !/status of (404|409)/.test(m.text())) problems.push(m.text()); });
  page.on("request", (r) => { if (!r.url().startsWith(base) && !r.url().startsWith("data:")) problems.push(`outside request ${r.url()}`); });

  const click = (name) => page.getByRole("button", { name, exact: true }).click();
  const see = (selector, text) => page.locator(selector).filter({ hasText: text }).first().waitFor({ timeout: 60000 });
  const bins = () => page.locator(".bin");
  const ready = () => page.locator("#btnPostOne:enabled").waitFor({ timeout: 60000 });
  const shot = async (name) => { if (shots) await page.screenshot({ path: `${shots}/${name}-${width}.png`, fullPage: true }); };
  const layout = async (state) => {
    const bad = await page.evaluate(() => {
      const out = [];
      if (document.documentElement.scrollWidth > innerWidth) out.push("horizontal scroll");
      for (const node of document.querySelectorAll("body *")) {
        if (!node.checkVisibility()) continue;
        const ownText = [...node.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim());
        const scale = node.ownerSVGElement ? node.ownerSVGElement.getBoundingClientRect().width / 400 : 1;
        if (ownText && parseFloat(getComputedStyle(node).fontSize) * scale < 13.9) out.push(`small text: ${node.textContent.trim().slice(0, 30)}`);
        if (node.matches("button, input") && node.getBoundingClientRect().height < 44) out.push(`short control: ${node.id}`);
      }
      return out;
    });
    assert.deepEqual(bad, [], `${width}px ${state}`);
  };
  const emptyAll = async () => {
    await ready();
    await click("Empty all bins");
    await click("Yes, empty them");
    await see("#factRows", /^0$/);
    await ready();
  };
  const post10k = async () => {
    await click("Post 10,000 users");
    await see("#receipt", "Bulk post finished");
    await ready();
  };
  const openBin = async (summary) => {
    await click("Open one more bin");
    await see("#movedLine", summary);
    await see("#movedCheck", "Verified: yes");
    await ready();
  };

  // 1. load
  await page.goto(base);
  await see("#conn", "LIVE");
  await emptyAll();
  if ((await page.locator("#btnByModulo").getAttribute("aria-pressed")) !== "true") await click("Modulo");
  await ready();
  await page.reload();
  await see("#conn", "LIVE");
  await see("#slip", "Nothing sorted yet.");
  assert.equal(await bins().count(), 3);
  await layout("loaded");

  // 2-3. one user, then 10,000
  await click("Post one user");
  await see("#slip", "1 % 3 = 1 → shard 2");
  await see('.bin[data-shard="2"] .bin-count', /^1users$/);
  await post10k();
  await see("#factRows", "10,001");
  await layout("filled");
  await shot("filled");

  // 4. search, with Enter and with the button
  await page.getByLabel("User ID").fill("7");
  await page.getByLabel("User ID").press("Enter");
  await see("#receipt", "User #7");
  await page.getByLabel("User ID").fill("99999999");
  await click("Find user");
  await see("#receipt", "User not found");

  // 5. fan-out reads
  await click("Show 10 users");
  await see("#receipt", "First 10 users");
  await click("Tally every bin");
  await see("#receipt", "10,001 users");

  // 6. add a shard under modulo
  await openBin("Moved 7,500 of 10,001 rows (75.0%)");
  assert.equal(await bins().count(), 4);
  await layout("re-sorted");
  await emptyAll();
  await post10k();
  await openBin("Moved 7,499 of 10,000 rows (75.0%)");
  await shot("modulo-moved");

  // 7. ring: switching moves rows, adding a shard moves about a quarter
  await click("Hash ring");
  await see("#movedCheck", "Verified: yes");
  await see("#factRule", "hash ring");
  await emptyAll();
  await click("Post one user");
  await see("#dialKey", "0x755aeb3e");
  await emptyAll();
  await post10k();
  await openBin("Moved 2,496 of 10,000 rows (25.0%)");
  await page.getByLabel("User ID").fill("9");
  await click("Find user");
  await see("#dialKey", "shard-4#10");
  await layout("ring");
  await shot("ring-moved");

  // 8. a sixth shard is refused
  await click("Open one more bin");
  await see("#movedLine", "of 10,000 rows");
  await see(".bin h3", "Shard 5");
  await ready();
  await click("Open one more bin");
  await see("#daybook", "ERROR Already at the maximum of 5 shards");
  await see("#receipt", "Already at the maximum of 5 shards");
  await layout("five shards");
  await shot("five-bins");

  // confirm closes with Escape and gives focus back
  await click("Empty all bins");
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => document.activeElement.id), "btnEmpty");

  // leave the lab as `make up` started it
  await emptyAll();
  await click("Modulo");
  await see("#factRule", "modulo");
  await ready();
  await shot("page");
  assert.deepEqual(problems, []);
  await page.close();
  console.log(`click flow passed at ${width}x${height}`);
}
await browser.close();
