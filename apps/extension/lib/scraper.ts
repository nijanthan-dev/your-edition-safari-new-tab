import { isPrivateAddress, type PageHtmlReport, type ScrapedPage } from "@homepage/agent-core";
import sanitizeHtml from "sanitize-html";
import { HAS_WEB_REQUEST } from "./platform";
import { TimeoutError, withTimeout } from "./timeout";

/** What entrypoints/scraper.content.ts returns from inside the page. */
type ScraperResult = { url: string; title: string; html: string };

/** Wait for a tab to finish loading. */
const LOAD_TIMEOUT_MS = 30_000;
/** One scrolling extraction by the content script. */
const EXTRACT_TIMEOUT_MS = 20_000;
/** A plain read of the DOM, used when the scrolling extraction doesn't finish. */
const SNAPSHOT_TIMEOUT_MS = 5000;
/** Extra extraction attempts after the first, with a doubling delay from RETRY_DELAY_MS. */
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 1000;
const CONCURRENT_TABS = 3;
const DEFAULT_LOAD_DELAY_MS = 8000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The address the extension's own API requests connect to. A private one means a
 * proxy (or similar) sits in the path, so the address a scraped page arrives from
 * says nothing about the page's host and is not reported.
 */
let apiAddress: string | undefined;
// This runs when the worker loads. Safari's webRequest can be missing, report no
// address or reject the listener: then no address is reported, and the worker still starts.
if (HAS_WEB_REQUEST) {
  try {
    browser.webRequest.onResponseStarted.addListener(
      (details) => {
        apiAddress = details.ip;
      },
      // tabId -1: the extension's own requests, so the model API of either provider.
      { urls: ["https://*/*"], tabId: -1 },
    );
  } catch (error) {
    console.warn("[scraper] webRequest listener rejected; no address check", error);
  }
}

/** Keep content and links; drop scripts, styles, attributes and empty wrappers. */
const cleanHtmlForLLM = (html: string) =>
  sanitizeHtml(html, {
    allowedTags: [
      ..."h1 h2 h3 h4 h5 h6 p a em strong b i blockquote code pre".split(" "),
      ..."ul ol li table thead tbody tr th td img figure figcaption div span br hr".split(" "),
    ],
    allowedAttributes: {
      a: ["href", "title"],
      img: ["src", "alt", "title", "width", "height"],
      td: ["colspan", "rowspan"],
      th: ["colspan", "rowspan"],
    },
    exclusiveFilter: (frame) => !frame.text.trim() && !/^(img|br|hr)$/.test(frame.tag),
  });

/** Windows the scraper has open, so their tabs aren't logged as your visits. */
const scraperWindows = new Set<number>();
export const isScraperTab = (tab: { windowId?: number }) =>
  tab.windowId !== undefined && scraperWindows.has(tab.windowId);

/** Run a page function in a tab with a time limit; the extracted page, or null when it is empty. */
async function extract(
  tabId: number,
  ms: number,
  script: { files: string[] } | { func: () => ScraperResult },
): Promise<ScraperResult | null> {
  const [injection] = await withTimeout(
    browser.scripting.executeScript({ target: { tabId }, ...script } as Parameters<typeof browser.scripting.executeScript>[0]),
    ms,
    `Extracting the page timed out after ${ms}ms`,
  );
  const result = injection?.result as ScraperResult | undefined;
  return result?.html?.trim() ? result : null;
}

async function scrapeUrl(
  url: string,
  windowId: number,
  loadDelay: number,
  addressOf: (tabId: number) => string | undefined,
): Promise<ScrapedPage | null> {
  let tabId: number | undefined;
  try {
    tabId = (await browser.tabs.create({ url, active: false, windowId })).id!;
    if (!(await waitForTabLoad(tabId, LOAD_TIMEOUT_MS))) {
      console.error(`Timeout waiting for ${url} to load`);
      return null;
    }
    await sleep(loadDelay); // dynamic content

    // The content script scrolls to trigger lazy content. A page can stall it
    // indefinitely (throttled timers, a busy main thread), so each try has a limit.
    let result: ScraperResult | null = null;
    for (let attempt = 0, delay = RETRY_DELAY_MS; attempt <= MAX_RETRIES && !result; attempt++, delay *= 2) {
      try {
        result = await extract(tabId, EXTRACT_TIMEOUT_MS, { files: ["/content-scripts/scraper.js"] });
        if (!result) throw new Error("Empty content extracted");
      } catch (error) {
        console.warn(`Attempt ${attempt + 1} failed for ${url}:`, error);
        // A page that timed out will time out again; don't spend the budget twice.
        if (error instanceof TimeoutError) break;
        if (attempt < MAX_RETRIES) await sleep(delay);
      }
    }

    // Fall back to the page as it stands, without the scroll pass, rather than
    // losing it: on a busy machine a background tab's timers can be throttled
    // far past the extraction budget.
    result ??= await extract(tabId, SNAPSHOT_TIMEOUT_MS, {
      func: () => ({ url: location.href, title: document.title, html: document.body?.innerHTML ?? "" }),
    }).catch(() => null);

    if (!result) {
      console.error(`Failed to extract content from ${url} after ${MAX_RETRIES} retries`);
      return null;
    }
    // The address of the document just extracted.
    return { url, finalUrl: result.url, ip: addressOf(tabId), title: result.title, html: cleanHtmlForLLM(result.html) };
  } catch (error) {
    console.error(`Failed to scrape ${url}:`, error);
    return null;
  } finally {
    // Close the tab, even if it already went away.
    if (tabId !== undefined) await browser.tabs.remove(tabId).catch(() => {});
  }
}

/**
 * Load each URL in the user's real (logged-in) browser and return sanitized HTML,
 * reporting failures rather than dropping them — the model needs to know which
 * of the pages it asked for didn't come back. Tabs open in a separate unfocused
 * window, so they don't flash in front of the user.
 */
export async function scrapeUrls(
  urls: string[],
  options: { loadDelay?: number; onProgress?: (detail: string) => void } = {},
): Promise<PageHtmlReport> {
  const loadDelay = options.loadDelay ?? DEFAULT_LOAD_DELAY_MS;
  const win = await browser.windows.create({ focused: false, state: "normal", width: 1200, height: 800 });
  if (win?.id === undefined) throw new Error("Could not open the scraper window");
  const windowId = win.id;
  scraperWindows.add(windowId);

  // Before any tab loads: the address each tab's document was served from, last response wins.
  // Keyed by tab and read only for the scraper's own tabs: a windowId filter matches nothing
  // here, since these events report no windowId.
  const addresses = new Map<number, string | undefined>();
  const recordAddress = (details: { tabId: number; ip?: string }) => {
    addresses.set(details.tabId, details.ip);
  };
  const direct = HAS_WEB_REQUEST && apiAddress !== undefined && !isPrivateAddress(apiAddress);
  if (direct) {
    browser.webRequest.onResponseStarted.addListener(recordAddress, {
      urls: ["http://*/*", "https://*/*"],
      types: ["main_frame"],
    });
  }

  try {
    // Keep up to CONCURRENT_TABS pages loading at once; a slow page holds up
    // only its own slot, not a whole batch.
    const results: (ScrapedPage | null)[] = new Array(urls.length).fill(null);
    let next = 0;
    let done = 0;
    const worker = async () => {
      while (next < urls.length) {
        const i = next++;
        results[i] = await scrapeUrl(urls[i], windowId, loadDelay, (tabId) => addresses.get(tabId));
        done++;
        options.onProgress?.(`Read page ${done} of ${urls.length}${results[i] ? "" : " (failed)"}`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENT_TABS, urls.length) }, worker));

    const report: PageHtmlReport = { pages: [], failed: [] };
    urls.forEach((url, i) => {
      const page = results[i];
      if (page) report.pages.push(page);
      else report.failed.push({ url, reason: "failed to load or extract within timeout" });
    });
    return report;
  } finally {
    if (direct) browser.webRequest.onResponseStarted.removeListener(recordAddress);
    // A window that failed to close stays in scraperWindows, so its tabs are still not logged.
    await browser.windows.remove(windowId).then(
      () => scraperWindows.delete(windowId),
      (error) => console.error("Failed to close scraper window:", error),
    );
  }
}

function waitForTabLoad(tabId: number, timeout: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const finish = (loaded: boolean) => {
      browser.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve(loaded);
    };
    const listener = (changedTabId: number, changeInfo: { status?: string }) => {
      if (changedTabId === tabId && changeInfo.status === "complete") finish(true);
    };
    const timer = setTimeout(() => finish(false), timeout);
    browser.tabs.onUpdated.addListener(listener);
    // The tab may have finished loading before the listener was attached.
    browser.tabs
      .get(tabId)
      .then((tab) => tab.status === "complete" && finish(true))
      .catch(() => {});
  });
}
