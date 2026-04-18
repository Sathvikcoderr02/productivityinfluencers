const puppeteer = require("puppeteer-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");
const fs = require("fs");

puppeteer.use(StealthPlugin());

const FOLLOWER_MIN = 10_000;
const FOLLOWER_MAX = 100_000;
const OUTPUT_FILE = "results.json";

// Search queries used across all engines
const QUERIES = [
  "productivity influencers instagram",
  "best productivity instagram accounts to follow",
  "self improvement instagram creators",
  "time management instagram influencer",
  "morning routine productivity instagram creator",
  "deep work focus instagram account",
  "personal development micro influencer instagram",
];

const SKIP = new Set([
  "instagram","facebook","twitter","youtube","tiktok","linkedin","pinterest",
  "snapchat","reels","explore","p","accounts","stories","about","help",
  "legal","privacy","press","api","blog","jobs","shop","direct","ar","tv","_n",
]);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function randomDelay(min = 1500, max = 4000) {
  return sleep(Math.floor(Math.random() * (max - min) + min));
}

function extractHandles(html) {
  const handles = new Set();
  // instagram.com/username in any attribute or text
  for (const m of html.matchAll(/instagram\.com\/([A-Za-z0-9_.]{2,30})\/?(?:[?#"'\s<]|$)/g)) {
    const h = m[1].toLowerCase();
    if (!SKIP.has(h) && !/^\d+$/.test(h)) handles.add(h);
  }
  // @username mentions
  for (const m of html.matchAll(/@([A-Za-z0-9_.]{3,30})/g)) {
    const h = m[1].toLowerCase();
    if (!SKIP.has(h) && !/^\d+$/.test(h)) handles.add(h);
  }
  return [...handles];
}

async function makePage(browser) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 768 });
  await page.setUserAgent(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
  );
  await page.setExtraHTTPHeaders({ "Accept-Language": "en-US,en;q=0.9" });
  return page;
}

// Scrape an article page and return handles + outbound links
async function scrapeArticle(page, url) {
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20000 });
    await randomDelay(800, 1800);
    const html = await page.content();
    return extractHandles(html);
  } catch {
    return [];
  }
}

// ── Source 1: Bing  ───────────────────────────────────────────────────────────
// Bing serves real HTML to headless browsers and doesn't aggressively block.
async function discoverViaBing(browser) {
  const handles = new Set();
  const page = await makePage(browser);
  console.log("\n[Bing] Starting discovery...");

  for (const q of QUERIES) {
    try {
      const url = `https://www.bing.com/search?q=${encodeURIComponent(q)}&count=20`;
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
      await randomDelay(1200, 2500);

      // Extract handles directly from the SERP
      const serpHtml = await page.content();
      extractHandles(serpHtml).forEach((h) => handles.add(h));

      // Collect result links (non-Bing, non-Instagram) to follow
      const links = await page.$$eval("li.b_algo a[href]", (els) =>
        els
          .map((e) => e.href)
          .filter(
            (h) =>
              h.startsWith("http") &&
              !h.includes("bing.com") &&
              !h.includes("instagram.com") &&
              !h.includes("microsoft.com")
          )
          .slice(0, 5)
      ).catch(() => []);

      console.log(`  [Bing] "${q.slice(0, 40)}"  → ${links.length} articles to follow`);

      for (const link of links) {
        const found = await scrapeArticle(page, link);
        if (found.length) {
          console.log(`    [article] ${new URL(link).hostname}  → ${found.length} handles`);
          found.forEach((h) => handles.add(h));
        }
      }
    } catch (err) {
      console.warn(`  [Bing] Failed on "${q}": ${err.message}`);
    }
    await randomDelay(2000, 3500);
  }

  await page.close();
  return [...handles];
}

// ── Source 2: DuckDuckGo HTML  ────────────────────────────────────────────────
// DDG's plain-HTML endpoint has no JS and almost no bot detection.
// NOTE: DDG wraps result hrefs as /l/?uddg=ENCODED — we must decode them.
async function discoverViaDDG(browser) {
  const handles = new Set();
  const page = await makePage(browser);
  console.log("\n[DDG] Starting discovery...");

  for (const q of QUERIES.slice(0, 4)) { // fewer queries — DDG rate-limits aggressively
    try {
      const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
      await randomDelay(1500, 3000);

      // DDG wraps links: href="//duckduckgo.com/l/?uddg=ENCODED_URL"
      const articleLinks = await page.$$eval("a.result__a[href]", (els) =>
        els.map((e) => {
          const raw = e.getAttribute("href") || "";
          const m = raw.match(/uddg=([^&]+)/);
          return m ? decodeURIComponent(m[1]) : e.href;
        })
        .filter(
          (h) =>
            h.startsWith("http") &&
            !h.includes("duckduckgo.com") &&
            !h.includes("instagram.com")
        )
        .slice(0, 4)
      ).catch(() => []);

      // Also extract from the SERP itself (snippets sometimes contain @handles)
      const serpHtml = await page.content();
      extractHandles(serpHtml).forEach((h) => handles.add(h));

      console.log(`  [DDG] "${q.slice(0, 40)}"  → ${articleLinks.length} articles`);

      for (const link of articleLinks) {
        const found = await scrapeArticle(page, link);
        if (found.length) {
          console.log(`    [article] ${new URL(link).hostname}  → ${found.length} handles`);
          found.forEach((h) => handles.add(h));
        }
      }
    } catch (err) {
      console.warn(`  [DDG] Failed: ${err.message}`);
    }
    await randomDelay(3000, 5000);
  }

  await page.close();
  return [...handles];
}

// ── Source 3: Social Blade search  ────────────────────────────────────────────
// Social Blade's search returns Instagram usernames directly.
async function discoverViaSocialBladeSearch(browser) {
  const handles = new Set();
  const page = await makePage(browser);
  const keywords = ["productivity", "selfimprovement", "timemanagement", "morningroutine", "deepwork"];
  console.log("\n[SocialBlade Search] Starting discovery...");

  for (const kw of keywords) {
    try {
      const url = `https://socialblade.com/search/search?query=${kw}&type=instagram`;
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
      await randomDelay(2000, 4000);

      const html = await page.content();
      // Social Blade search results contain /instagram/user/USERNAME links
      for (const m of html.matchAll(/\/instagram\/user\/([A-Za-z0-9_.]{2,30})/g)) {
        const h = m[1].toLowerCase();
        if (!SKIP.has(h)) handles.add(h);
      }
      console.log(`  [SB search] "${kw}"  → ${handles.size} handles so far`);
    } catch (err) {
      console.warn(`  [SB search] Failed: ${err.message}`);
    }
    await randomDelay(2000, 4000);
  }

  await page.close();
  return [...handles];
}

// ── Follower count via Social Blade profile page  ─────────────────────────────
async function getFollowers(browser, username) {
  const page = await makePage(browser);
  try {
    const url = `https://socialblade.com/instagram/user/${username.toLowerCase()}`;
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await randomDelay(1500, 3000);

    const text = await page.evaluate(() => document.body.innerText);

    // Pattern 1: "Followers\n  12,345"
    for (const re of [/Followers\D{0,15}([\d,]+)/i, /([\d,]+)\s*Followers/i]) {
      const m = text.match(re);
      if (m) {
        const n = parseInt(m[1].replace(/,/g, ""), 10);
        if (n > 0) {
          const nameM = text.match(/([A-Z][a-zA-Z .]+)\s*[•|]\s*Instagram/);
          return { followers: n, fullName: nameM?.[1]?.trim() ?? null };
        }
      }
    }
    return { followers: null, fullName: null };
  } catch {
    return { followers: null, fullName: null };
  } finally {
    await page.close();
  }
}

// ── Main  ─────────────────────────────────────────────────────────────────────
async function main() {
  console.log("=== Instagram Productivity Influencer Scraper (Dynamic) ===");
  console.log(`Range: ${FOLLOWER_MIN.toLocaleString()} – ${FOLLOWER_MAX.toLocaleString()} followers`);

  const browser = await puppeteer.launch({
    headless: "new",
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-blink-features=AutomationControlled"],
  });

  // ── Phase 1: discover handles from three independent sources ────────────────
  console.log("\n═══ Phase 1: Handle Discovery ═══");
  const [bingHandles, ddgHandles, sbHandles] = await Promise.all([
    discoverViaBing(browser).catch(() => []),
    discoverViaDDG(browser).catch(() => []),
    discoverViaSocialBladeSearch(browser).catch(() => []),
  ]);

  const allHandles = [
    ...new Set([...bingHandles, ...ddgHandles, ...sbHandles]),
  ].filter((h) => !SKIP.has(h) && h.length >= 3 && !/^\d+$/.test(h));

  console.log(`\nBing: ${bingHandles.length} | DDG: ${ddgHandles.length} | SocialBlade: ${sbHandles.length}`);
  console.log(`Total unique handles to check: ${allHandles.length}`);

  if (allHandles.length === 0) {
    console.error("\nNo handles discovered. Possible causes:");
    console.error("  • All search engines blocked headless browser");
    console.error("  • No internet connectivity");
    console.error("Try: set headless: false to debug in a visible browser.");
    await browser.close();
    return;
  }

  // ── Phase 2: check each handle on Social Blade ──────────────────────────────
  console.log("\n═══ Phase 2: Follower Count Check (Social Blade) ═══");
  const results = [];

  for (let i = 0; i < allHandles.length; i++) {
    const handle = allHandles[i];
    process.stdout.write(`[${i + 1}/${allHandles.length}] @${handle.padEnd(28)}`);

    const { followers, fullName } = await getFollowers(browser, handle);

    if (followers === null) {
      console.log("  — no data");
      continue;
    }

    const inRange = followers >= FOLLOWER_MIN && followers <= FOLLOWER_MAX;
    console.log(
      `  ${followers.toLocaleString().padStart(9)} followers  ${inRange ? "✓" : "✗"}${fullName ? `  (${fullName})` : ""}`
    );

    if (inRange) {
      results.push({ username: handle, profileUrl: `https://www.instagram.com/${handle}/`, followers, fullName });
      fs.writeFileSync(OUTPUT_FILE, JSON.stringify(results, null, 2));
    }

    await randomDelay(1200, 2500);
  }

  await browser.close();

  // ── Summary ──────────────────────────────────────────────────────────────────
  console.log("\n═══════════════════════════════════════════════════════════");
  console.log(`DONE — ${results.length} influencer(s) in range`);
  console.log("═══════════════════════════════════════════════════════════");
  results
    .sort((a, b) => b.followers - a.followers)
    .forEach((r) =>
      console.log(`  @${r.username.padEnd(28)} ${r.followers.toLocaleString().padStart(9)} followers${r.fullName ? `  (${r.fullName})` : ""}`)
    );

  if (results.length > 0) console.log(`\nSaved → ${OUTPUT_FILE}`);
}

main().catch(console.error);
