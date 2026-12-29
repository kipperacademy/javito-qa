// Run with Node and local Playwright Chromium + ffmpeg installed. ffprobe verifies decoded frames.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { inflateSync } from "node:zlib";

const exec = promisify(execFile);
const script = fileURLToPath(new URL("qa-goal.mjs", import.meta.url));
const requests = [];
const blocked = [];
const trap = createServer((request, response) => {
  blocked.push(request.url);
  response.end();
});
const preview = createServer((request, response) => {
  requests.push(`${request.method} ${request.url}`);
  const other = `http://127.0.0.1:${trap.address().port}`;
  if (request.url === "/skills") return response.writeHead(301, { location: "/skills/" }).end();
  if (request.url === "/empresas")
    return response.writeHead(302, { location: `${other}/offsite` }).end();
  if (request.url === "/ai-engineer") return response.writeHead(307, { location: "/admin" }).end();
  if (request.url === "/materiais-gratuitos") return response.writeHead(503).end();
  if (request.url === "/asset.png")
    return response.writeHead(302, { location: `${other}/asset` }).end();
  response.writeHead(200, { "content-type": "text/html;charset=utf-8" });
  response.end(`<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <style>body{margin:0}#mask{width:80px;height:24px}button,summary,a{display:block;padding:6px}#cover{position:relative}#cover::after{content:'';position:absolute;inset:0;background:green}</style>
    <div id="mask" data-private>private</div>
    <h1>${request.url === "/skills/" ? "Técnicas" : "Início"}</h1>
    <p hidden>Oculto</p><p style="opacity:0">Invisível</p><div id="cover"><span>Coberto</span></div>
    <div>Não é título</div><div>Frase longa</div><p id="later"></p>
    <button type="button" onclick="this.nextElementSibling.hidden=false"><span>Mostrar</span></button><a hidden href="/skills/">Avançar</a>
    <details><summary>Pergunta</summary><p>Resposta</p></details>
    <a href="${other}/offsite">Outra origem</a><a href="/admin">Outra rota</a>
    <a href="/skills" download>Arquivo</a><button data-purchase-cta="cta">Oferta</button>
    <form action="/skills"><button>Confirmar</button></form>
    <a href="/empresas">Redirecionar</a>
    <div style="height:120vh"></div><p>Rodapé</p>
    <img src="/asset.png"><img src="${other}/image">
    <script>
      console.error('private-marker');
      setTimeout(()=>document.querySelector('#later').textContent='Atrasado',250);
      fetch('/admin').catch(()=>{});
      fetch('/skills',{method:'POST'}).catch(()=>{});
      try { new Worker('/worker.js') } catch {}
      try { new WebSocket('ws://127.0.0.1:${trap.address().port}/socket') } catch {}
    </script></html>`);
});
trap.on("upgrade", (request, socket) => {
  blocked.push(request.url);
  socket.destroy();
});

function checkMask(png) {
  const data = [];
  for (let offset = 8; offset < png.length; ) {
    const size = png.readUInt32BE(offset);
    if (png.toString("ascii", offset + 4, offset + 8) === "IDAT")
      data.push(png.subarray(offset + 8, offset + 8 + size));
    offset += size + 12;
  }
  // First pixel in the first scanline is unchanged by PNG filtering.
  assert.deepEqual([...inflateSync(Buffer.concat(data)).subarray(1, 4)], [255, 0, 255]);
}

const step = (action, text) => ({ action, text });
async function run(device, route, steps, status, expected, count = expected.length + 1, fault) {
  const cwd = await mkdtemp(join(tmpdir(), "qa-goal-"));
  try {
    await writeFile(join(cwd, "goal.json"), JSON.stringify({ route, steps }));
    if (fault) await mkdir(join(cwd, fault));
    const { stdout, stderr } = await exec(
      process.execPath,
      [script, device, String(preview.address().port)],
      { cwd, timeout: 89000, maxBuffer: 1024 },
    );
    assert.equal(stderr, "");
    const report = JSON.parse(stdout);
    const captures = Array.from({ length: count }, (_, index) => index);
    assert.deepEqual(report, { status, steps: expected, captures, video: fault !== "goal.webm" });
    if (fault === "goal.webm") {
      console.log("Video write failure: inconclusive");
      return;
    }
    assert.deepEqual(
      (await readdir(cwd)).sort(),
      [
        "goal.json",
        "goal.webm",
        ...captures.map((index) => `goal-${index}.png`),
        ...(fault ? [fault] : []),
      ].sort(),
    );
    const [width, height] = device === "desktop" ? [1440, 900] : [390, 844];
    for (const index of captures) {
      const png = await readFile(join(cwd, `goal-${index}.png`));
      assert.equal(png.toString("hex", 0, 8), "89504e470d0a1a0a");
      assert.equal(png.readUInt32BE(16), width);
      assert.equal(png.readUInt32BE(20), height);
      if (index === 0) checkMask(png);
    }
    const probe = await exec(
      "ffprobe",
      [
        "-v",
        "error",
        "-count_frames",
        "-show_entries",
        "stream=codec_name,width,height,nb_read_frames:format=format_name,duration",
        "-of",
        "json",
        "goal.webm",
      ],
      { cwd, timeout: 10000 },
    );
    assert.equal(probe.stderr, "");
    const { streams, format } = JSON.parse(probe.stdout);
    assert.equal(streams.length, 1);
    const stream = streams[0];
    assert.match(format.format_name, /webm/);
    assert.match(stream.codec_name, /^vp[89]$/);
    assert.equal(stream.width, width);
    assert.equal(stream.height, height);
    assert.ok(Number(stream.nb_read_frames) >= Math.max(1, count));
    assert.ok(Number(format.duration) > count * 0.15);
    console.log(
      `${device} ${route}: ${status}, ${count} PNG, ${stream.codec_name} ${width}x${height} ${stream.nb_read_frames} frames ${format.duration}s`,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

try {
  for (const server of [trap, preview])
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await run(
    "desktop",
    "/",
    [
      step("heading", "Início"),
      step("click", "Mostrar"),
      step("click", "Avançar"),
      step("heading", "Técnicas"),
      step("click", "Pergunta"),
      step("visible", "Resposta"),
    ],
    "pass",
    Array(6).fill("pass"),
  );
  await run(
    "mobile",
    "/skills",
    [
      step("heading", "Técnicas"),
      step("absent", "Oculto"),
      step("absent", "Invisível"),
      step("absent", "Frase"),
      step("absent", "Coberto"),
      step("visible", "Rodapé"),
    ],
    "pass",
    Array(6).fill("pass"),
  );
  await run(
    "desktop",
    "/",
    [
      step("absent", "Atrasado"),
      step("heading", "Não é título"),
      step("visible", "Coberto"),
      step("visible", "private-marker"),
      step("visible", "Frase longa"),
      step("visible", "Frase"),
    ],
    "fail",
    ["fail", "fail", "fail", "fail", "pass", "fail"],
  );
  for (const text of ["Outra origem", "Outra rota", "Arquivo", "Oferta", "Confirmar", "Faltando"]) {
    await run("mobile", "/", [step("click", text), step("visible", "Frase longa")], "fail", [
      "fail",
    ]);
  }
  await run("desktop", "/", [step("click", "Redirecionar")], "inconclusive", [], 1);
  for (const route of ["/ai-engineer", "/materiais-gratuitos"])
    await run("desktop", route, [step("heading", "Faltando")], "inconclusive", [], 0);
  await run("mobile", "/", [step("visible", "Início")], "inconclusive", [], 1, "goal-1.png");
  await run("mobile", "/", [step("visible", "Faltando")], "inconclusive", ["fail"], 2, "goal.webm");
  assert.deepEqual(blocked, []);
  assert.ok(
    requests.every((request) =>
      [
        "GET /",
        "GET /skills",
        "GET /skills/",
        "GET /asset.png",
        "GET /empresas",
        "GET /ai-engineer",
        "GET /materiais-gratuitos",
      ].includes(request),
    ),
  );
  console.log("Loopback isolation verified");
} finally {
  preview.close();
  trap.close();
}
