// Trusted sandbox-side driver. The coordinator owns a fresh agent-browser session and VM.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const [, , endpoint, viewport, port = "4321"] = process.argv;
const origin = `http://127.0.0.1:${port}`;
const home = `${origin}/`;
const collector = `${origin}/__qa_posthog`;
const checkout = "https://app.kipperacademy.com.br/fazer-parte-do-clube";
const fixture = `${checkout}?oferta=${"f".repeat(64)}`;
const consent = "kipper:analytics-consent:v1";
const steps = [];
const captures = [];
const activations = [];
let original = null;
let invariant = "infrastructure";
const traffic = {
  allowed: false,
  outage: false,
  premature: false,
  unavailable: false,
  purchases: 0,
};
const network = { blocked: 0, collector: 0, failedCollector: 0, checkout: 0 };
let consoleErrors = 0;
let stoppedAt = "home";
let startup = "arguments";
let status = "inconclusive";
let browser;

class ScenarioFailure extends Error {}
function check(condition, code) {
  if (!condition) throw new ScenarioFailure(code);
}

// Use the preview's own consent gate and before_send hook. Never forward to a real SDK.
function installStub({ origin, collector, consent }) {
  if (navigator.serviceWorker) {
    Object.defineProperty(ServiceWorkerContainer.prototype, "register", {
      value: () => Promise.reject(new Error()),
    });
  }
  if (location.origin !== origin) return;
  let filter;
  const sdk = {
    init(_key, options) {
      filter = options.before_send;
      options.loaded(this);
    },
    opt_in_capturing() {},
    opt_out_capturing() {},
    reset() {},
    capture(event, properties = {}) {
      const accepted = localStorage.getItem(consent) === "accepted";
      const data = filter ? filter({ event, properties }) : { event, properties };
      if (!data) return;
      const { lp_click_id, cta_placement } = data.properties;
      void fetch(collector, {
        method: "POST",
        body: JSON.stringify({ accepted, event: data.event, lp_click_id, cta_placement }),
      }).catch(() => {});
    },
  };
  // A pointerdown is not consent. Keep conditional loaders observable until
  // the actual preview choice has been stored, even during the gesture.
  function arm(event) {
    if (event.isTrusted && event.target.closest?.('[data-consent-value="accepted"]')) {
      Object.defineProperty(window, "posthog", {
        configurable: true,
        get() {
          if (localStorage.getItem(consent) === "accepted") {
            // Revocation opts out but does not unload an already initialized SDK.
            Object.defineProperty(window, "posthog", { value: sdk, configurable: true });
            return sdk;
          }
          window.__qaPrematureSdkRead = true;
          return undefined;
        },
      });
    }
  }
  window.addEventListener("pointerdown", arm, true);
  window.addEventListener("click", arm, true);
}

async function intercept(context) {
  function block() {
    network.blocked++;
  }
  await context.routeWebSocket(/.*/, (socket) => {
    block();
    return socket.close();
  });
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = request.url();
    try {
      if (url === collector && request.method() === "POST") {
        network.collector++;
        const data = request.postDataJSON();
        if (!traffic.allowed || data.accepted !== true) traffic.premature = true;
        const purchase = data.event === "purchase_cta_clicked";
        const failed = traffic.outage && purchase;
        if (purchase) traffic.purchases++;
        if (failed) network.failedCollector++;
        await route.fulfill({ status: failed ? 503 : 200, body: "{}" });
        return;
      }
      if (request.method() === "GET") {
        if (url.startsWith(`${checkout}?`) && request.isNavigationRequest()) {
          network.checkout++;
          traffic.lastCheckout = url;
          await route.fulfill({
            contentType: "text/html",
            body: "<title>Checkout fixture</title>",
          });
          return;
        }
        if (url === "https://admin.kipperacademy.com.br/api/publico/manutencao") {
          await route.fulfill({
            headers: { "access-control-allow-origin": origin },
            json: { enabled: false, startsAt: null, endsAt: null },
          });
          return;
        }
        const asset = ["script", "stylesheet", "image", "font", "media", "manifest"].includes(
          request.resourceType(),
        );
        if (
          (url === home && request.isNavigationRequest()) ||
          (asset && url.startsWith(home) && !/posthog|analytics/i.test(url))
        ) {
          // A continued request could follow a redirect outside the route handler.
          const response = await route.fetch({ maxRedirects: 0, timeout: 8000 });
          try {
            if (response.status() < 300 || response.status() >= 400) {
              await route.fulfill({ response });
              return;
            }
          } finally {
            await response.dispose();
          }
        }
      }
      if (!traffic.allowed && /posthog/i.test(url)) traffic.premature = true;
      block();
    } catch {
      traffic.unavailable = true;
    }
    await route.abort().catch(() => {});
  });
}

async function run() {
  if (!/^ws:\/\/127\.0\.0\.1:\d{1,5}\/devtools\/browser\/[\da-f-]{36}$/.test(endpoint)) return;
  if (!/^\d{1,5}$/.test(port) || !["desktop", "mobile"].includes(viewport)) return;
  startup = "playwright";
  const { chromium } = await import("playwright");
  startup = "connect";
  browser = await chromium.connectOverCDP(endpoint, { timeout: 8000 });
  startup = "context";
  const [context] = browser.contexts();
  const [page] = context.pages();
  if (
    context.pages().length !== 1 ||
    page.url() !== "about:blank" ||
    context.serviceWorkers().length
  )
    return;
  context.setDefaultTimeout(5000);
  context.on("console", (message) => {
    if (message.type() === "error") consoleErrors++;
  });
  context.on("weberror", () => consoleErrors++);
  startup = "intercept";
  await intercept(context);
  await context.addInitScript(installStub, { origin, collector, consent });
  const mobile = viewport === "mobile";
  const size = mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 };
  startup = "emulation";
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.setBypassServiceWorker", { bypass: true });
  await cdp.send("Emulation.setDeviceMetricsOverride", { ...size, mobile, deviceScaleFactor: 1 });
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: mobile });
  await page.emulateMedia({ reducedMotion: "reduce" });

  const hero = "a.hero-cta";
  const intro = page.locator('#preco a[data-purchase-cta="landing_intro"]');
  const offer = page.locator('#oferta a[data-purchase-cta="landing_offer"]');
  const banner = page.locator("[data-consent-banner]");
  const dialog = page.locator("[data-consent-dialog]");
  const choice = () => page.evaluate((key) => localStorage.getItem(key), consent);
  const seen = new Set();
  let untracked = 0;
  async function originalLinks() {
    check((await page.locator("[data-purchase-cta]").count()) === 2, "original-target");
    const hrefs = await Promise.all([intro, offer].map((link) => link.getAttribute("href")));
    const target = hrefs.every((href) => href?.split(/[?#]/, 1)[0] === checkout);
    const fixtureOffer = hrefs.every((href) => href === fixture);
    original ??= { target: target ? "academy-checkout" : "other", fixtureOffer };
    check(target, "original-target");
    check(fixtureOffer, "fixture-offer");
    for (const link of [intro, offer]) {
      check((await link.getAttribute("target")) === "_blank", "original-target");
    }
  }
  async function reachable(link) {
    await link.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
    await link.click({ trial: true });
  }
  async function screenshot(name) {
    await page.screenshot({
      path: `${name}.png`,
      animations: "disabled",
      mask: [
        page.locator(
          'input,textarea,select,[contenteditable],iframe,[data-private],a[href^="mailto:"],a[href^="tel:"]',
        ),
        page.getByText(/\S+@\S+\.\S+|(?:\d[ .()-]*){10,}/),
      ],
    });
    captures.push(name);
  }
  function passed(next) {
    if (traffic.unavailable) throw new Error();
    check(!traffic.premature, "tracking-without-consent");
    check(network.blocked === 0, "blocked-request");
    check(traffic.purchases === seen.size, "collector");
    check(network.checkout === seen.size + untracked, "checkout");
    steps.push(stoppedAt);
    stoppedAt = next;
  }
  // Playwright's default CDP context can't enable locator.tap() after launch.
  async function pointer(link) {
    if (!mobile) return link.click();
    const { x, y, width, height } = await link.boundingBox();
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: x + width / 2, y: y + height / 2 }],
    });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  async function activate(link, keyboard = false) {
    await reachable(link);
    await originalLinks();
    const before = page.url();
    const start = Date.now();
    const index = network.checkout;
    const response = traffic.allowed
      ? page
          .waitForResponse(
            (response) =>
              response.url() === collector &&
              response.request().postDataJSON().event === "purchase_cta_clicked",
          )
          .catch(() => null)
      : null;
    const [tab] = await Promise.all([
      page.waitForEvent("popup"),
      keyboard ? link.press("Enter") : pointer(link),
    ]);
    await tab.waitForLoadState();
    const destination = tab.url();
    const url = new URL(destination);
    const ids = url.searchParams.getAll("lp_click_id");
    const times = url.searchParams.getAll("lp_click_at");
    const [id] = ids;
    const [at] = times;
    url.searchParams.delete("lp_click_id");
    url.searchParams.delete("lp_click_at");
    const destinationMatched =
      url.href === fixture &&
      traffic.lastCheckout === destination &&
      network.checkout === index + 1;
    const validId = ids.length === 1 && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
    const validTime =
      times.length === 1 && /^\d{13}$/.test(at) && Number(at) >= start && Number(at) <= Date.now();
    let attribution = "invalid";
    if (!ids.length && !times.length) attribution = "absent";
    if (validId && validTime) attribution = seen.has(id.toLowerCase()) ? "reused" : "valid";
    activations.push({
      step: stoppedAt,
      input: keyboard ? "keyboard" : "pointer",
      destinationMatched,
      attribution,
    });
    await tab.close();
    check(destinationMatched, "checkout");
    check(
      page.url() === before && page.url() === `${home}#preco` && context.pages().length === 1,
      "original-page",
    );
    await originalLinks();
    if (!traffic.allowed) {
      check(destination === fixture, "unexpected-attribution");
      // Observe delayed sends too; networkidle may already have fired before this click.
      await page.waitForTimeout(500);
      untracked++;
      return;
    }
    check(validId, "click-id");
    check(validTime, "click-time");
    check(attribution !== "reused", "duplicate-click-id");
    const capture = await response;
    check(capture?.status() === (traffic.outage ? 503 : 200), "collector");
    const event = capture.request().postDataJSON();
    check(
      event.lp_click_id === id &&
        event.cta_placement === (await link.getAttribute("data-purchase-cta")),
      "collector",
    );
    seen.add(id.toLowerCase());
  }

  startup = "navigate";
  if (!(await page.goto(home, { timeout: 15000 }).catch(() => null))?.ok()) return;
  startup = "inspect";
  check(page.url() === home && (await choice()) === null, "consent");
  check(await banner.isVisible(), "consent");
  check((await page.locator(hero).getAttribute("href")) === "#preco", "hero");
  check((await page.locator(hero).innerText()).trim() === "Começar Agora", "hero");
  await originalLinks();
  startup = "screenshot";
  await screenshot("home");
  passed("pricing");

  await reachable(page.locator(hero));
  await promisify(execFile)("agent-browser", ["click", hero], { timeout: 8000, maxBuffer: 16384 });
  await page.waitForURL(`${home}#preco`);
  const box = await page.locator("#preco").boundingBox();
  check(box && box.y < size.height && box.y + box.height > 0, "hero");
  await screenshot("price");
  const faq = page.locator("details").filter({ hasText: "Quanto custa o Clube Kipper Academy?" });
  await reachable(faq.locator("summary"));
  await faq.locator("summary").click();
  for (const price of [
    page.locator("#preco .club-intro-price"),
    page.locator("#oferta .club-price"),
    faq.locator("p"),
  ]) {
    check(await price.isVisible(), "fixture-price");
    const text = (await price.innerText()).replace(/\s+/g, " ");
    check(
      text.includes("R$ 1.057 à vista") &&
        /(?:^|\s)12 × R\$ 98,45 \(valor aproximado por parcela\)/.test(text),
      "fixture-price",
    );
    check(/Estimativa\. Total parcelado de R\$ 1\.181,37\b/.test(text), "fixture-price");
    check(text.match(/R\$/g)?.length === 3, "fixture-price");
  }
  await reachable(offer);
  await reachable(intro);
  passed("undecided");

  await activate(intro);
  check((await choice()) === null && network.collector === 0, "tracking-without-consent");
  passed("refused");

  await banner.locator('[data-consent-value="declined"]').click();
  check((await choice()) === "declined", "consent");
  if (!(await page.reload({ timeout: 15000 }).catch(() => null))?.ok()) return;
  check(
    (await choice()) === "declined" && !(await banner.isVisible()) && !(await dialog.isVisible()),
    "consent",
  );
  await activate(offer);
  check((await choice()) === "declined" && network.collector === 0, "tracking-without-consent");
  passed("accepted");

  await page.locator("footer [data-consent-open]").click();
  check(await dialog.isVisible(), "consent");
  traffic.allowed = true;
  await dialog.locator('[data-consent-value="accepted"]').click();
  check((await choice()) === "accepted", "consent");
  check(!(await page.evaluate(() => window.__qaPrematureSdkRead)), "tracking-without-consent");
  await activate(intro);
  await activate(offer, true);
  check((await choice()) === "accepted", "consent");
  passed("collector-failure");

  traffic.outage = true;
  await activate(intro);
  check(network.failedCollector === 1, "collector");
  passed("revoked");

  traffic.outage = false;
  await page.locator("footer [data-consent-open]").click();
  const captured = network.collector;
  traffic.allowed = false;
  await dialog.locator('[data-consent-value="declined"]').click();
  check((await choice()) === "declined", "consent");
  await activate(offer);
  check(
    (await choice()) === "declined" && network.collector === captured,
    "tracking-without-consent",
  );
  passed(null);
  invariant = null;
  status = "pass";
}

try {
  await run();
} catch (error) {
  if (
    error instanceof ScenarioFailure ||
    (error.name === "TimeoutError" && browser?.isConnected())
  ) {
    invariant = error instanceof ScenarioFailure ? error.message : "interaction";
    status = "fail";
  }
} finally {
  await browser?.close().catch(() => {});
  if (traffic.unavailable && stoppedAt !== null) {
    invariant = "interception";
    status = "inconclusive";
  } else if (traffic.premature && stoppedAt !== null) {
    invariant = "tracking-without-consent";
    status = "fail";
  }
  console.log(
    JSON.stringify({
      status,
      steps,
      stoppedAt,
      invariant,
      ...(stoppedAt === "home" && invariant === "infrastructure" ? { startup } : {}),
      captures,
      original,
      activations,
      network,
      consoleErrors,
    }),
  );
}
