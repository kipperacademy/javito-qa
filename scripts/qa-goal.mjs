// Standalone trusted driver. Inputs and all pixels stay in the private per-device directory.
import { writeSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";

const [, , device, port = "4321"] = process.argv;
const origin = `http://127.0.0.1:${port}`;
const routes = [
  "/",
  "/empresas",
  "/cursos-de-programacao",
  "/materiais-gratuitos",
  "/skills",
  "/ai-engineer",
];
const maintenance = "https://admin.kipperacademy.com.br/api/publico/manutencao";
const steps = [];
const captures = [];
let video = false;
let unavailable = false;
let browser;

function report(status) {
  writeSync(1, `${JSON.stringify({ status, steps, captures, video })}\n`);
}
// Cover stalled browser shutdown and video finalization as well as individual actions.
const deadline = setTimeout(() => {
  report("inconclusive");
  process.exit(0);
}, 84000);
process.umask(0o077);

function local(url) {
  return url.origin === origin && !url.username && !url.password;
}
function approved(url) {
  return (
    local(url) &&
    !url.search &&
    routes.some((path) => url.pathname === path || (path !== "/" && url.pathname === `${path}/`))
  );
}

async function intercept(context, page) {
  await context.routeWebSocket(/.*/, (socket) => socket.close().catch(() => {}));
  await context.route("**/*", async (route) => {
    const request = route.request();
    const navigation = request.isNavigationRequest();
    try {
      if (request.method() === "GET") {
        if (!navigation && request.url() === maintenance) {
          await route.fulfill({
            headers: { "access-control-allow-origin": origin },
            json: { enabled: false, startsAt: null, endsAt: null },
          });
          return;
        }
        let url = new URL(request.url());
        const asset = ["script", "stylesheet", "image", "font", "media", "manifest"].includes(
          request.resourceType(),
        );
        const allowed = navigation
          ? approved(url) && request.frame() === page.mainFrame()
          : asset && local(url);
        if (allowed) {
          // Never continue a redirect: Chromium can follow it without a second route callback.
          for (let hop = 0; hop < 4; hop++) {
            const response = await route.fetch({ url: url.href, maxRedirects: 0, timeout: 6000 });
            try {
              const headers = response.headers();
              if (response.status() >= 300 && response.status() < 400) {
                if (!navigation || !headers.location) break;
                url = new URL(headers.location, url);
                if (!approved(url)) break;
                continue;
              }
              if (navigation) {
                if (!response.ok() || !/^text\/html\b/i.test(headers["content-type"])) break;
                // Block blob workers too, which would bypass request interception.
                const csp =
                  "worker-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'";
                headers["content-security-policy"] = [headers["content-security-policy"], csp]
                  .filter(Boolean)
                  .join(", ");
              }
              if (response.status() >= 500) unavailable = true;
              await route.fulfill({ response, headers });
              return;
            } finally {
              await response.dispose();
            }
          }
        }
      }
      if (navigation) unavailable = true;
    } catch {
      unavailable = true;
    }
    await route.abort().catch(() => {});
  });
}

// Only inspect a fixed set of native controls. The requested label is never a selector.
function safeControl(node, label) {
  const control = node.closest("button,summary,a[href]");
  if (!control) return null;
  if (
    control.closest(
      'form,[formaction],[data-purchase-cta],[data-checkout],[download],[aria-disabled="true"],:disabled',
    ) ||
    control.querySelector("button,summary,a[href],input,select,textarea")
  )
    return false;
  if (control.textContent.trim().replace(/\s+/g, " ") !== label.trim().replace(/\s+/g, " "))
    return false;
  const purpose = [
    label,
    control.id,
    control.className,
    control.getAttribute("aria-label"),
    control.getAttribute("title"),
    control.getAttribute("href"),
  ].join(" ");
  if (
    /checkout|purchase|comprar|compra\b|pagar|pagamento|assinar|fazer-parte-do-clube|buy\b|payment|download|baixar|submit|enviar/i.test(
      purpose,
    )
  )
    return false;
  if (control.tagName === "BUTTON") {
    return !control.form && (!control.hasAttribute("type") || control.type === "button");
  }
  if (control.tagName === "SUMMARY") return control.parentElement?.tagName === "DETAILS";
  if (control.tagName !== "A") return false;
  const target = control.target || document.querySelector("base[target]")?.target;
  if ((target && target !== "_self") || control.hasAttribute("ping")) return false;
  return control.href;
}

async function observe(page, { action, text }) {
  if (action === "absent") await page.waitForTimeout(400);
  const matches =
    action === "heading"
      ? page.getByRole("heading", { name: text, exact: true })
      : page.getByText(text, { exact: true });
  for (const element of await matches.filter({ visible: true }).elementHandles()) {
    await element.evaluate((node) =>
      node.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }),
    );
    const visible = await element.evaluate((node) => {
      if (!node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      const { x, y, width, height } = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    });
    if (!visible) continue;
    if (action === "click") {
      const target = await element.evaluate(safeControl, text);
      if (target === null) continue;
      if (target !== true && !(typeof target === "string" && approved(new URL(target))))
        return false;
      await element.click();
      await page.waitForLoadState("load");
      await page.waitForTimeout(500);
    }
    return action !== "absent";
  }
  return action === "absent";
}

async function capture(page) {
  if (unavailable || !approved(new URL(page.url()))) throw Error();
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
  const index = captures.length;
  await writeFile(`goal-${index}.png`, png, { mode: 0o600, flag: "wx" });
  captures.push(index);
  // Keep the observed state on screen across multiple recorded frames.
  await page.waitForTimeout(200);
  if (unavailable) throw Error();
}

async function run() {
  if (
    !["desktop", "mobile"].includes(device) ||
    !/^[1-9]\d{0,4}$/.test(port) ||
    Number(port) > 65535
  )
    return;
  const goal = JSON.parse(await readFile("goal.json", "utf8"));
  if (
    !routes.includes(goal.route) ||
    !Array.isArray(goal.steps) ||
    goal.steps.length < 1 ||
    goal.steps.length > 6 ||
    goal.steps.some(
      ({ action, text }) =>
        !["heading", "visible", "absent", "click"].includes(action) ||
        typeof text !== "string" ||
        !text.trim() ||
        [...text].length > 160,
    )
  )
    return;
  const { chromium } = await import("playwright");
  browser = await chromium.launch({
    executablePath: process.env.AGENT_BROWSER_EXECUTABLE_PATH,
    timeout: 10000,
    args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  const mobile = device === "mobile";
  const viewport = mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 };
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
    acceptDownloads: false,
    recordVideo: { dir: ".", size: viewport },
  });
  context.setDefaultTimeout(4000);
  context.setDefaultNavigationTimeout(10000);
  const page = await context.newPage();
  const recording = page.video();
  context.on("page", (popup) => {
    unavailable = true;
    void popup.close().catch(() => {});
  });
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame() && !approved(new URL(frame.url()))) unavailable = true;
  });
  page.on("download", (download) => {
    unavailable = true;
    void download.cancel().catch(() => {});
  });
  await intercept(context, page);
  try {
    const response = await page.goto(origin + goal.route);
    if (!response?.ok()) return;
    await page.waitForTimeout(500);
    await capture(page);
    for (const step of goal.steps) {
      const passed = await observe(page, step);
      await capture(page);
      steps.push(passed ? "pass" : "fail");
      if (!passed && step.action === "click") break;
    }
  } finally {
    await context.close();
    await recording.saveAs("goal.webm");
    await recording.delete();
    const data = await readFile("goal.webm");
    video =
      data.readUInt32BE(0) === 0x1a45dfa3 &&
      data.includes("webm") &&
      data.includes(Buffer.from("1f43b675", "hex"));
  }
  if (unavailable || !video || captures.length !== steps.length + 1) return;
  if (steps.includes("fail")) return "fail";
  if (steps.length === goal.steps.length) return "pass";
}

let status;
try {
  status = await run();
} catch {
  // Never expose browser errors, page content, or goal labels.
} finally {
  await browser?.close().catch(() => {
    status = undefined;
  });
  clearTimeout(deadline);
  report(status ?? "inconclusive");
}
