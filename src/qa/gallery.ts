import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Plan } from "./goal.ts";
import type { compareRuns } from "./regression.ts";

const htmlText = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// The gallery is static. Never copy VM-supplied paths, markup, links, or log output.
export async function gallery(
  dir: string,
  base: string,
  head: string,
  plan: Plan | null,
  regression: ReturnType<typeof compareRuns>,
) {
  const sections = [];
  for (const [side, sha] of [
    ["head", head],
    ["base", base],
  ] as const) {
    if (!/^[a-f0-9]{40}$/.test(sha)) throw Error("Invalid revision");
    const folder = `${side}-${sha}`;
    const files = new Set(await readdir(join(dir, folder)).catch(() => []));
    if (!files.size) continue;
    for (const device of ["desktop", "mobile"]) {
      const prefix = `${folder}/${device}-`;
      const frames = [
        "home",
        "price",
        "undecided",
        "refused",
        "accepted",
        "collector-failure",
        "revoked",
        "failure",
        ...Array.from({ length: 7 }, (_, i) => `goal-${i}`),
      ];
      const video = files.has(`${device}-goal.webm`)
        ? `<video controls preload="metadata" src="${prefix}goal.webm"></video>`
        : "";
      const images = frames
        .filter((name) => files.has(`${device}-${name}.png`))
        .map((name) => {
          const path = `${prefix + name}.png`;
          const step = name.startsWith("goal-")
            ? plan?.steps[Number(name.slice(5)) - 1]
            : undefined;
          const caption = step ? htmlText(`${step.action} · ${step.text}`) : "";
          return `<figure><figcaption>${name} ${caption}</figcaption><a href="${path}"><img loading="lazy" alt="${name}" src="${path}"></a></figure>`;
        });
      if (video || images.length)
        sections.push(
          `<h2>${side} · ${device} · ${sha.slice(0, 10)}</h2>${video}<section>${images.join("")}</section>`,
        );
    }
  }
  const rows = regression.rows
    .map(
      (r) =>
        `<tr><td>${r.device}<td>${r.area} · ${htmlText(r.step)}<td>${r.base}<td>${r.head}<td>${r.change}</tr>`,
    )
    .join("");
  const html = `<!doctype html><html lang="pt-BR"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'self' file:; media-src 'self' file:; base-uri 'none'; form-action 'none'">
<title>Sentinela · QA privado</title>
<style>body{font:16px system-ui;background:#131721;color:#fff;margin:3vw}section{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(360px,90vw),1fr));gap:16px}figure{margin:0}img,video{background:#080a0d;width:100%;max-height:66vh;object-fit:contain}td,th{padding:4px 14px;border-bottom:1px solid #405269;text-align:left}table{border-collapse:collapse}figcaption{padding:8px 0}</style>
<h1>QA privado · base → head</h1><p>${regression.status} · somente etapas observadas. Não compartilhe as gravações.</p>
<table><tr><th>Dispositivo<th>Etapa<th>Base<th>Head<th>Resultado</tr>${rows}</table>
${sections.join("")}`;
  await writeFile(join(dir, "index.html"), html, { mode: 0o600, flag: "wx" });
}
