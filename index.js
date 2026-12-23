const { chromium } = require("playwright");
const fs = require("fs");

const writeJsonSafely = (filePath, data) => {
  let history = [];
  if (fs.existsSync(filePath)) {
    const content = fs.readFileSync(filePath, "utf-8");
    try {
      history = JSON.parse(content);
      if (!Array.isArray(history)) history = [];
    } catch (e) {
      history = [];
    }
  }
  history.push({ at: new Date().toISOString(), data });
  fs.writeFileSync(filePath, JSON.stringify(history, null, 2));
};

const waitForResponseData = (page, urlFragment, outputPath, timeoutMs = 30000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      page.off("response", onResponse);
      reject(new Error(`Timeout waiting for response: ${urlFragment}`));
    }, timeoutMs);
    const onResponse = async (res) => {
      if (!res.url().includes(urlFragment)) return;
      try {
        const json = await res.json();
        clearTimeout(timer);
        page.off("response", onResponse);
        writeJsonSafely(outputPath, json);
        resolve(json);
      } catch (err) {
        clearTimeout(timer);
        page.off("response", onResponse);
        reject(err);
      }
    };
    page.on("response", onResponse);
  });

const setAllCCus = async (browser) => {
  const page = await browser.newPage();
  try {
    const responsePromise = waitForResponseData(page, "/get-game-ccus", "data.json");
    await page.goto("https://bloxd.io", { waitUntil: "load", timeout: 300000 });
    console.log("navigated all CCus");
    await responsePromise;
  } finally {
    await page.close().catch(() => {});
  }
};

// The custom games page no longer has the old CustomGamePagination
// element; pagination is plain ?page=N navigation. Capture every
// get-published-game-previews response while walking the pages and
// dedupe by schematicId (page 1 fires several shelf requests).
const CUSTOM_GAME_PAGES = 10;

const setPublishedGame = async (browser) => {
  const page = await browser.newPage();
  const byId = new Map();
  page.on("response", async (res) => {
    if (!res.url().includes("published-game-previews")) return;
    try {
      const json = await res.json();
      // get-published-game-previews returns { results: [...] };
      // get-top-published-game-previews returns shelves keyed by name.
      const lists = Array.isArray(json.results)
        ? [json.results]
        : Object.values(json).filter(Array.isArray);
      for (const list of lists) {
        for (const entry of list) {
          // Entries are { type, preview: {...} } now; older shape was flat.
          const game = entry.preview ?? entry;
          if (game.schematicId && !byId.has(game.schematicId)) {
            byId.set(game.schematicId, game);
          }
        }
      }
      console.log(
        `captured ${res.url().split("/").pop()} status=${res.status()}: ${byId.size} games, keys=${Object.keys(json)}, sample=${JSON.stringify(json).slice(0, 500)}`,
      );
    } catch {}
  });
  try {
    for (let pageNumber = 1; pageNumber <= CUSTOM_GAME_PAGES; pageNumber++) {
      const before = byId.size;
      await page.goto(`https://bloxd.io/custom-games?page=${pageNumber}`, {
        waitUntil: "load",
        timeout: 300000,
      });
      // Wait until this page's previews arrive (or give up on the page).
      const deadline = Date.now() + 30000;
      while (byId.size === before && Date.now() < deadline) {
        await page.waitForTimeout(500);
      }
      console.log(`custom games page ${pageNumber}: ${byId.size} games so far`);
      if (byId.size === before && pageNumber > 1) {
        console.log(`no new games on page ${pageNumber}, stopping`);
        break;
      }
    }
    if (byId.size === 0) throw new Error("no custom games captured");
    // custom_game_data.json grew to 87MB and GitHub rejects pushes of it,
    // so new snapshots go to one file per day under custom_game_data/.
    const day = new Date().toISOString().slice(0, 10);
    fs.mkdirSync("custom_game_data", { recursive: true });
    writeJsonSafely(`custom_game_data/${day}.json`, {
      results: [...byId.values()],
    });
  } finally {
    await page.close().catch(() => {});
  }
};

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const results = await Promise.allSettled([
      setAllCCus(browser),
      setPublishedGame(browser),
    ]);
    // One task failing must not block committing the other's data,
    // so only fail the run when both tasks failed.
    let failures = 0;
    for (const result of results) {
      if (result.status === "rejected") {
        failures++;
        console.log("task error:", result.reason?.message ?? result.reason);
      }
    }
    if (failures === results.length) process.exitCode = 1;
  } finally {
    await browser.close().catch(() => {});
  }
})();
