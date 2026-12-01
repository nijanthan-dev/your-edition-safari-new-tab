/**
 * Injected on demand by lib/scraper.ts (never auto-registered). Scrolls the page
 * to trigger lazy-loaded content, then returns its URL, title and body HTML.
 */
export default defineContentScript({
  registration: "runtime",
  async main() {
    // Scrolling only nudges lazy content into view, so it gets a fixed budget.
    // Timers in a background tab are heavily throttled, and on a long page an
    // unbounded walk can take minutes.
    const SCROLL_BUDGET_MS = 5000;
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    const deadline = Date.now() + SCROLL_BUDGET_MS;
    const scrollHeight = document.documentElement.scrollHeight;
    // A tab that has never been shown can report a zero-height viewport, and a
    // zero step would never advance. Each step is 80% of the viewport.
    const step = (window.innerHeight || 800) * 0.8;
    for (let y = 0; y < scrollHeight && Date.now() < deadline; y += step) {
      window.scrollTo(0, y);
      await wait(500);
    }
    window.scrollTo(0, scrollHeight);
    await wait(500);
    window.scrollTo(0, 0);
    await wait(200);

    // executeScript resolves with this value.
    return { url: location.href, title: document.title, html: document.body.innerHTML };
  },
});
