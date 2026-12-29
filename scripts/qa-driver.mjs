// Trusted sandbox-side driver. The coordinator owns a fresh agent-browser session and VM.
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { promisify } from "node:util";

const [, , endpoint, viewport, port = "4321", scenario = "club-offer"] = process.argv;
const legacy = scenario === "legacy-entry";
const origin = `http://127.0.0.1:${port}`;
const home = `${origin}/`;
const collector = `${origin}/__qa_posthog`;
const checkout = legacy
  ? "https://app.kipperacademy.com.br/entrar"
  : "https://app.kipperacademy.com.br/fazer-parte-do-clube";
const fixture = legacy ? checkout : `${checkout}?oferta=${"f".repeat(64)}`;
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
let captureFailure;
let failureCapture;
let interaction;

class ScenarioFailure extends Error {
  constructor(code, operation) {
    super(code);
    this.operation = operation;
  }
}
// Only a timed-out scenario action is a product observation. CDP, emulation
// and screenshot timeouts are infrastructure failures, not failed clicks.
async function interact(operation, action) {
  try {
    return await action;
  } catch (error) {
    if (error?.name === "TimeoutError" && browser.isConnected())
      throw new ScenarioFailure("interaction", operation);
    throw error;
  }
}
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
        if ((url === checkout || url.startsWith(`${checkout}?`)) && request.isNavigationRequest()) {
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
  if (!legacy && scenario !== "club-offer") return;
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

  const hero = legacy
    ? mobile
      ? '.mobile-nav nav a[href="/#preco"]'
      : '.desktop-nav a[href="/#preco"]'
    : "a.hero-cta";
  const intro = page.locator('#preco a[data-purchase-cta="landing_intro"]');
  const offer = page.locator('#oferta a[data-purchase-cta="landing_offer"]');
  const placement = (link) => (link === intro ? "intro" : "offer");
  const banner = page.locator("[data-consent-banner]");
  const dialog = page.locator("[data-consent-dialog]");
  const choice = () => page.evaluate((key) => localStorage.getItem(key), consent);
  const seen = new Map();
  let tracked = 0;
  let untracked = 0;
  async function originalLinks(observed) {
    check((await page.locator("[data-purchase-cta]").count()) === 2, "original-target");
    const hrefs = await Promise.all(
      [intro, offer].map((link) => interact(`${placement(link)}-link`, link.getAttribute("href"))),
    );
    const target = hrefs.every((href) => href?.split(/[?#]/, 1)[0] === checkout);
    // A legacy page may keep a previously observed session on the DOM
    // link. Still check the actual popup after revocation, without rewriting it.
    const fixtureOffer = hrefs.every(
      (href) =>
        href === fixture ||
        (legacy &&
          href &&
          (href === observed ||
            [...seen.values()].some((session) => session.destination === href))),
    );
    original ??= { target: target ? "academy-checkout" : "other", fixtureOffer };
    check(target, "original-target");
    check(fixtureOffer, "fixture-offer");
    for (const link of [intro, offer]) {
      const target = await interact(`${placement(link)}-link`, link.getAttribute("target"));
      check(target === "_blank", "original-target");
    }
  }
  async function reachable(link) {
    await link.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
    await link.click({ trial: true });
  }
  async function screenshot(name) {
    const url = page.url();
    if (url !== home && url !== `${home}#preco`) throw new Error();
    const png = await page.screenshot({
      type: "png",
      animations: "disabled",
      mask: [
        page.locator(
          'input,textarea,select,[contenteditable],iframe,[data-private],a[href^="mailto:"],a[href^="tel:"]',
        ),
        page.getByText(/\S+@\S+\.\S+|(?:\d[ .()-]*){10,}/),
      ],
    });
    if (page.url() !== url) throw new Error();
    await writeFile(`${name}.png`, png, { flag: "wx", mode: 0o600 });
    return name;
  }
  async function passed(next) {
    // Home and price have earlier capture points. For the consent journey,
    // check for late network events before crediting the step and its image.
    const capture =
      stoppedAt === "home" || stoppedAt === "pricing" ? null : await screenshot(stoppedAt);
    if (traffic.unavailable) throw new Error();
    check(!traffic.premature, "tracking-without-consent");
    check(network.blocked === 0, "blocked-request");
    check(traffic.purchases === tracked, "collector");
    check(network.checkout === tracked + untracked, "checkout");
    if (capture) captures.push(capture);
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
    const name = placement(link);
    await interact(`${name}-reachability`, reachable(link));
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
    // Arm the popup listener first, but diagnose the action first. Both waits
    // share a timeout and a blocked click cannot have opened a popup.
    const popup = page.waitForEvent("popup");
    popup.catch(() => {});
    await interact(`${name}-activation`, keyboard ? link.press("Enter") : pointer(link));
    const tab = await interact(`${name}-popup`, popup);
    await interact(`${name}-popup`, tab.waitForLoadState());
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
    const previous = validId && seen.get(id.toLowerCase());
    const validTime =
      times.length === 1 &&
      /^\d{13}$/.test(at) &&
      (legacy && previous ? previous.at === at : Number(at) >= start && Number(at) <= Date.now());
    let attribution = "invalid";
    if (!ids.length && !times.length) attribution = "absent";
    if (validId && validTime) attribution = !legacy && previous ? "reused" : "valid";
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
    await originalLinks(validId && validTime ? destination : undefined);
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
        event.cta_placement ===
          (await interact(`${name}-link`, link.getAttribute("data-purchase-cta"))),
      "collector",
    );
    seen.set(id.toLowerCase(), { at, destination });
    tracked++;
  }

  startup = "navigate";
  if (!(await page.goto(home, { timeout: 15000 }).catch(() => null))?.ok()) return;
  startup = "inspect";
  // Best effort, only on the original preview page after a successful load.
  // Never use a diagnostic screenshot to credit a scenario checkpoint.
  captureFailure = async () => {
    failureCapture = await screenshot("failure");
  };
  check(page.url() === home && (await choice()) === null, "consent");
  check(await banner.isVisible(), "consent");
  if (legacy && mobile)
    await interact("mobile-menu", page.locator(".mobile-nav > summary").click());
  const cta = page.locator(hero);
  check(
    (await interact("hero-link", cta.getAttribute("href"))) === (legacy ? "/#preco" : "#preco"),
    "hero",
  );
  check(
    (await interact("hero-link", cta.innerText())).trim() === (legacy ? "Preço" : "Começar Agora"),
    "hero",
  );
  await originalLinks();
  startup = "screenshot";
  captures.push(await screenshot("home"));
  await passed("pricing");

  await interact("hero-reachability", reachable(cta));
  await promisify(execFile)("agent-browser", ["click", hero], { timeout: 8000, maxBuffer: 16384 });
  await interact("hero-navigation", page.waitForURL(`${home}#preco`));
  const box = await interact("pricing-section", page.locator("#preco").boundingBox());
  check(box && box.y < size.height && box.y + box.height > 0, "hero");
  captures.push(await screenshot("price"));
  const faq = page.locator("details").filter({ hasText: "Quanto custa o Clube Kipper Academy?" });
  await interact("faq", reachable(faq.locator("summary")));
  await interact("faq", faq.locator("summary").click());
  for (const [name, price] of [
    ["intro-price", page.locator("#preco .club-intro-price")],
    ["offer-price", page.locator("#oferta .club-price")],
    ["faq-price", faq.locator("p")],
  ]) {
    check(await price.isVisible(), "fixture-price");
    const text = (await interact(name, price.innerText())).replace(/\s+/g, " ");
    if (legacy) {
      const total = name === "faq-price";
      check(
        text.includes("R$ 1.057 à vista") &&
          /(?:^|\s)12 × R\$ 98(?=\s|$)/.test(text) &&
          (!total || /total de R\$ 1\.176(?=\.(?:\s|$)|\s|$)/i.test(text)) &&
          text.match(/R\$/g)?.length === (total ? 3 : 2),
        "fixture-price",
      );
      continue;
    }
    check(
      text.includes("R$ 1.057 à vista") &&
        /(?:^|\s)12 × R\$ 98,45 \(valor aproximado por parcela\)/.test(text),
      "fixture-price",
    );
    check(/Estimativa\. Total parcelado de R\$ 1\.181,37\b/.test(text), "fixture-price");
    check(text.match(/R\$/g)?.length === 3, "fixture-price");
  }
  await interact("offer-reachability", reachable(offer));
  await interact("intro-reachability", reachable(intro));
  await passed("undecided");

  await activate(intro);
  check((await choice()) === null && network.collector === 0, "tracking-without-consent");
  await passed("refused");

  await interact("decline-consent", banner.locator('[data-consent-value="declined"]').click());
  check((await choice()) === "declined", "consent");
  if (!(await page.reload({ timeout: 15000 }).catch(() => null))?.ok()) return;
  check(
    (await choice()) === "declined" && !(await banner.isVisible()) && !(await dialog.isVisible()),
    "consent",
  );
  await activate(offer);
  check((await choice()) === "declined" && network.collector === 0, "tracking-without-consent");
  await passed("accepted");

  await interact("open-consent", page.locator("footer [data-consent-open]").click());
  check(await dialog.isVisible(), "consent");
  traffic.allowed = true;
  await interact("accept-consent", dialog.locator('[data-consent-value="accepted"]').click());
  check((await choice()) === "accepted", "consent");
  check(!(await page.evaluate(() => window.__qaPrematureSdkRead)), "tracking-without-consent");
  await activate(intro);
  await activate(offer, true);
  check((await choice()) === "accepted", "consent");
  await passed("collector-failure");

  traffic.outage = true;
  await activate(intro);
  check(network.failedCollector === 1, "collector");
  await passed("revoked");

  traffic.outage = false;
  await interact("open-consent", page.locator("footer [data-consent-open]").click());
  const captured = network.collector;
  traffic.allowed = false;
  await interact("revoke-consent", dialog.locator('[data-consent-value="declined"]').click());
  check((await choice()) === "declined", "consent");
  await activate(offer);
  check(
    (await choice()) === "declined" && network.collector === captured,
    "tracking-without-consent",
  );
  await passed(null);
  invariant = null;
  status = "pass";
}

try {
  await run();
} catch (error) {
  if (error instanceof ScenarioFailure) {
    invariant = error.message;
    interaction = error.operation;
    status = "fail";
  }
} finally {
  if (status === "fail" || (traffic.premature && stoppedAt !== null))
    await captureFailure?.().catch(() => {});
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
      ...(invariant === "interaction" ? { interaction } : {}),
      ...(status === "fail" && failureCapture ? { failureCapture } : {}),
      captures,
      original,
      activations,
      network,
      consoleErrors,
    }),
  );
}
