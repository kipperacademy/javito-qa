// Synthetic positive and negative controls for the browser driver. No landing imports or assets.
import { createServer } from "node:http";

export function fixture(fault = "none") {
  const legacy = fault.startsWith("legacy");
  const price = legacy
    ? `R$ 1.057 à vista ou ${fault === "legacy-price" ? 112 : 12} × R$ 98 no cartão`
    : `${fault === "price" ? 112 : 12} × R$ 98,45 (valor aproximado por parcela) no cartão. R$ 1.057 à vista. Estimativa. Total parcelado de R$ 1.181,37.`;
  const target = legacy
    ? "https://app.kipperacademy.com.br/entrar"
    : `https://app.kipperacademy.com.br/fazer-parte-do-clube?oferta=${"f".repeat(64)}`;
  const navigation = legacy
    ? `<header><nav class="desktop-nav"><a href="/#preco">Preço</a></nav><details class="mobile-nav"><summary>Menu</summary><nav><a href="/#preco">Preço</a></nav></details></header>`
    : '<a class="hero-cta" href="#preco">Começar Agora</a>';
  const body = `<!DOCTYPE html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Javito · Synthetic QA</title><style>
  *{box-sizing:border-box} body{margin:0;background:#f5f6fa;color:#19343c;font:18px/1.5 system-ui}main{max-width:920px;margin:auto;padding:24px}h1{font-size:clamp(32px,6vw,60px);line-height:1.08;max-width:14em}
  header{font-weight:bold;color:#046669}section{padding:24px 0}article{background:white;border-radius:12px;padding:20px;margin-bottom:20px}button,a{font:inherit;display:inline-block;background:#00585d;color:white;text-decoration:none;border:0;border-radius:6px;padding:10px 14px;margin:6px 0;cursor:pointer}dialog{border-radius:12px;border:0}p{max-width:32em}
  .mobile-nav {display:none}@media(max-width:600px){.desktop-nav{display:none}.mobile-nav{display:block}}
  </style><main><header>JAVITO SENTINELA · SYNTHETIC FIXTURE</header>
  <section style="min-height:85vh"><h1>Tome decisões técnicas com confiança</h1><p>Local browser control · no enrollment or payment.</p>${navigation}</section>
  <section id="preco" tabindex="-1"><h2>Preço · synthetic</h2><article><div class="club-intro-price">${price}</div><a target="_blank" rel="noopener" href="${target}" data-purchase-cta="landing_intro">Começar Agora</a></article></section>
  <section id="oferta"><article><div class="club-price">${price}</div><a target="_blank" rel="noopener" href="${target}" data-purchase-cta="landing_offer">Quero entrar na Academy</a></article></section>
  <details><summary>Quanto custa o Clube Kipper Academy?</summary><p>${price}${legacy ? ", total de R$ 1.176." : ""}</p></details><footer><a href="#preferencias" data-consent-open>Preferências de dados</a></footer>
  <dialog data-consent-dialog><button data-consent-value="declined">Recusar analytics</button> <button data-consent-value="accepted">Aceitar analytics</button></dialog>
  <aside data-consent-banner hidden><a data-consent-open href="#preferencias">Saiba mais</a> <button data-consent-value="declined">Recusar analytics</button> <button data-consent-value="accepted">Aceitar analytics</button></aside></main>
  <script>
  const key='kipper:analytics-consent:v1', banner=document.querySelector('aside'), dialog=document.querySelector('dialog');
  const accepted=()=>localStorage.getItem(key)==='accepted';
  banner.hidden=!!localStorage.getItem(key);
  for(const open of document.querySelectorAll('[data-consent-open]'))open.onclick=e=>{e.preventDefault();banner.hidden=true;dialog.showModal()};
  for(const button of document.querySelectorAll('button'))button.onclick=()=>{
    localStorage.setItem(key,button.dataset.consentValue);banner.hidden=true;dialog.close();
    if(accepted())window.posthog?.init('fixture',{api_host:'https://us.i.posthog.com', loaded:sdk=>{sdk.opt_in_capturing();sdk.capture('$pageview',{})}});
    else window.posthog?.opt_out_capturing();
  };
  ${fault === "early" ? "fetch('https://us.i.posthog.com/e/',{mode:'no-cors'})" : ""}
  ${fault === "loader" ? "if(!window.posthog){const script=document.createElement('script');script.src='https://us-assets.i.posthog.com/static/loader.js';document.head.append(script)}" : ""}
  ${fault === "gesture" ? `dialog.querySelector('[data-consent-value="accepted"]').onpointerdown=()=>{if(!window.posthog)fetch('https://us.i.posthog.com/e/',{mode:'no-cors'})};` : ""}
  ${fault === "premature" ? `dialog.querySelector('[data-consent-value="accepted"]').onpointerdown=()=>window.posthog?.capture('$pageview',{});` : ""}
  let session;
  for(const a of document.querySelectorAll('[data-purchase-cta]'))a.onclick=()=>{
    if(!accepted()){
      ${fault === "revoked" ? "window.posthog?.capture('$pageview', {});" : ""}
      return;
    }
    const url=new URL(a.href), {id, at}=session ?? {id:${fault === "reuse" ? "'f5168af3-faab-473e-a2ae-4664f67acc92'" : "crypto.randomUUID()"}, at:Date.now()};
    ${legacy ? "session={id,at};" : ""}
    window.posthog?.capture('purchase_cta_clicked',{id, lp_click_id:id, createdAt:at, cta_placement:a.dataset.purchaseCta});
    url.searchParams.set('lp_click_id',id);url.searchParams.set('lp_click_at',at);const before=a.href;a.href=url.href;${fault === "legacy-revoked" ? "" : "setTimeout(()=>a.href=before,0);"}
  };
  </script></html>`;
  return createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(body);
  });
}

if (import.meta.main) fixture().listen(4321, "127.0.0.1");
