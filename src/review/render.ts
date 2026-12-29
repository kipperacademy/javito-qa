import { compareRuns } from "../qa/regression.ts";
import type { browser } from "./browser.ts";
import type { show } from "./run.ts";
import { describeUsage, type Meter, reviewUsage } from "./usage.ts";

export type Format = "terminal" | "actions" | "markdown" | "json";

type Report = Awaited<ReturnType<typeof show>> & { reused?: boolean };
type Scope = Report["scope"];
type Transfer = { files: number; bytes: number; lock: string };
type Output = {
  status: string;
  requestId?: string;
  refs?: { base: string; head: string };
  replay?: string;
  next?: string;
  scopes?: Scope[];
  reports?: Report[];
  comparison?: { id: string; partialCoverage: boolean; recovery?: string }[];
  qa?: {
    id?: string;
    target?: string;
    base?: string;
    head?: string;
    file?: string;
    gallery?: string;
    diffGoal?: string;
    regression?: ReturnType<typeof browser>["regression"];
    attempts?: string[];
    ledger?: Meter[];
    reused?: boolean;
    cleanup?: boolean;
    status?: string;
    notRun?: string[];
    transfer?: { head: Transfer; base?: Transfer };
    next?: string;
  };
};

// Only the renderer adds line breaks, Markdown structure and checklist markers.
function plain(line: string, markdown: boolean) {
  const text = line.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "�");
  return markdown
    ? text.replace(/[&<>\\`*_~[\]|@#$]|:(?=\/\/)|(?<=www)\./gi, (c) => `&#${c.charCodeAt(0)};`)
    : text;
}

type Write = (text: string, prefix?: string) => void;

function cleanup(confirmed: boolean) {
  return confirmed ? "limpeza confirmada" : "limpeza NÃO confirmada";
}

type Browser = ReturnType<typeof browser>;
const verdicts = {
  met: "atingido",
  partial: "parcialmente atingido",
  unmet: "não atingido",
  inconclusive: "inconclusivo",
};
const results = {
  pass: "passou",
  fail: "falhou",
  inconclusive: "inconclusivo",
  unknown: "sem resultado",
};
const stages: Record<string, string> = {
  home: "Início",
  pricing: "Preço",
  undecided: "Sem consentimento",
  refused: "Recusa",
  accepted: "Aceite",
  "collector-failure": "Falha do coletor",
  revoked: "Revogação",
  vitest: "Vitest",
  artifact: "Artefatos",
  budget: "Tamanho do site",
  playwright: "Playwright",
};

type Matrix = NonNullable<Browser["regression"]>;
type Row = Matrix["rows"][number];
const changes = {
  stable: "Estável",
  suspected: "Possível regressão",
  existing: "Já falhava",
  improved: "Melhorou",
  inconclusive: "Inconclusivo",
};

function regression(comparison: Matrix | undefined, write: Write, qa?: Browser) {
  if (!comparison && !qa) return;
  const missingBase = qa && !qa.base && !qa.infrastructure.base;
  // Older saved reviews have step histories but no comparison matrix.
  const matrix =
    comparison ??
    compareRuns(
      { results: qa?.base?.results, checks: qa?.infrastructure.base?.checks },
      { results: qa?.head?.results, checks: qa?.infrastructure.head?.checks },
      { route: "/", steps: [] },
      qa?.infrastructure.cleanup === true,
    );
  if (missingBase) write("Regressões: não avaliadas. A base não foi testada.");
  else if (matrix.suspected) write(`Possíveis regressões: ${matrix.suspected}.`);
  else
    write(
      matrix.incomplete
        ? "Regressões: comparação inconclusiva."
        : "Regressões: nenhuma observada nas etapas comparadas.",
    );

  const table = [["Etapa", "Dispositivo", "Base", "Atual", "Resultado"]];
  // Keep a step's two devices adjacent. Combine them only if both transitions agree.
  const groups = new Map<string, Row[]>();
  for (const row of matrix.rows) {
    const key = `${row.area}:${row.step}`;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    const [a, b] = group;
    const both = a && b && a.base === b.base && a.head === b.head && a.change === b.change;
    for (const row of both ? [a] : group) {
      table.push([
        name(row),
        both ? "desktop + mobile" : row.device === "repository" ? "projeto" : row.device,
        row.base === "unknown" ? "—" : results[row.base],
        row.head === "unknown" ? "—" : results[row.head],
        missingBase ? "Sem base" : changes[row.change],
      ]);
    }
  }
  function name(row: Row) {
    return row.area === "journey" ? `Extra ${row.step}` : (stages[row.step] ?? row.step);
  }
  const widths =
    table[0]?.map((_, i) => Math.max(...table.map((row) => row[i]?.length ?? 0))) ?? [];
  const lines = table.map(
    (row) => `| ${row.map((cell, i) => plain(cell, true).padEnd(widths[i] ?? 0)).join(" | ")} |`,
  );
  lines.splice(1, 0, `|${widths.map((n) => "-".repeat(n + 2)).join("|")}|`);
  // Only trusted table delimiters bypass the per-line escaping in write().
  write("", lines.join("\n"));
  for (const [i, step] of qa?.targeted?.plan?.steps.entries() ?? []) {
    const action = {
      heading: "Título",
      visible: "Texto visível",
      absent: "Texto ausente",
      click: "Clique",
    };
    write(`Extra ${i + 1} · ${action[step.action]}: ${step.text}`);
  }
}

function observations(qa: Browser, write: Write) {
  const { head, infrastructure: info, targeted } = qa;
  if (!info.cleanup)
    write("Atenção: limpeza NÃO confirmada. Confira os recursos na Vercel antes de repetir.");
  const stop = info.stoppedAt ?? info.head?.stoppedAt;
  if (stop) write(`QA interrompido em: ${stop}.`);
  if (info.base?.stoppedAt) write(`Teste da base interrompido em: ${info.base.stoppedAt}.`);
  regression(qa.regression, write, qa);
  for (const r of head?.results ?? []) {
    if ("invariant" in r && r.invariant)
      write(`Falha em ${r.device}: ${r.stoppedAt} · ${r.invariant}.`);
  }
  if (targeted && !targeted.plan?.steps.length)
    write(
      targeted.plan ? "Teste extra: sem roteiro aplicável." : "Teste extra: falha no planejamento.",
    );
  else if (targeted && !targeted.head) write("Teste extra: não executado.");
}

function gaps(scope: Scope, qa: Output["qa"], write: Write) {
  const c = scope.coverage;
  const reasons: string[] = [];
  const untested =
    qa?.notRun ??
    (scope.mode === "browser"
      ? c.flows?.filter((f) => !["F01", "F02", "F03"].includes(f.id)).map((f) => f.id)
      : []);
  if (scope.mode === "browser" && untested?.length)
    reasons.push(
      untested.length <= 3
        ? `fluxos não testados: ${untested.join(", ")}`
        : `${untested.length} fluxos não testados`,
    );
  if (c.excludedFiles) reasons.push(`arquivos excluídos: ${c.excludedFiles}`);
  if (c.omittedFiles) reasons.push(`arquivos omitidos: ${c.omittedFiles}`);
  if (c.unmapped) reasons.push(`arquivos sem mapeamento: ${c.unmapped}`);
  if (c.unqueriedPaths) reasons.push(`arquivos sem consulta: ${c.unqueriedPaths}`);
  if (c.queries && !c.citations?.length) reasons.push("sem referências no índice");
  const count = c.flows?.filter((f) => f.gaps).length;
  if (count) reasons.push(`fluxos com referências ausentes: ${count}`);
  if (reasons.length) write(`Limites: ${reasons.join(" · ")}.`);
}

function finalReview(
  data: Output,
  format: Format,
  write: Write,
  usage: ReturnType<typeof reviewUsage>,
) {
  const md = format === "markdown";
  const actions = format === "actions";
  const reports = data.reports ?? [];
  const first = reports[0];
  if (!first) return;
  const qa = data.qa ?? first.scope.qa;
  const title =
    data.status === "partial"
      ? "Cobertura parcial"
      : data.status === "reviewed"
        ? "Revisão concluída"
        : data.status === "cancelled"
          ? "Revisão cancelada"
          : "Revisão incompleta";
  write(
    `${title} · ${first.scope.base.slice(0, 7)} → ${first.scope.head.slice(0, 7)}`,
    md ? "# " : "",
  );
  for (const report of reports) {
    const { scope, assessment, findings } = report;
    if (reports.length > 1) write(`Modo: ${scope.mode}`, md ? "## " : "");
    if (assessment) write(`Objetivo: ${verdicts[assessment.verdict]}. ${assessment.reason}`);
    else if (scope.diffGoal) write("Objetivo: não avaliado.");
    if (report.status === "reviewed") {
      const high = findings.filter((f) => f.severity === "high").length;
      write(
        findings.length
          ? `Problemas verificados: ${findings.length} · Alta: ${high} · Média: ${findings.length - high}`
          : "Nenhum achado verificado.",
      );
    } else if (report.status === "unreviewable")
      write("Sem linhas elegíveis. Nenhuma revisão executada.");
    else if (report.status === "failed") {
      write(`Falha na inferência: ${report.failure ?? "resposta inválida"}.`);
      const recovery = data.comparison?.find((row) => row.id === report.id)?.recovery;
      if (recovery) write(recovery);
    } else
      write(
        report.status === "cancelled"
          ? "Inferência cancelada."
          : "Inferência pendente ou interrompida.",
      );
    if (usage && report === first && reports.length === 1)
      for (const line of describeUsage(usage)) write(line);
    if (typeof scope.coverage.browser === "object") observations(scope.coverage.browser, write);
    else write("QA não executado.");
    for (const finding of findings) {
      const severity = finding.severity === "high" ? "Alta" : "Média";
      write(
        `${severity} · ${finding.path}:${finding.line} (${finding.side})`,
        actions ? "- [ ] " : md ? "### " : "\n",
      );
      if (actions) write(finding.remedy, "      ");
      else {
        write(`Impacto: ${finding.impact}`);
        write(`Correção: ${finding.remedy}`);
        if (md) {
          write(`Gatilho: ${finding.trigger}`);
          write(`Evidência: ${finding.evidence}`);
        }
      }
    }
    if (md && assessment)
      for (const hit of assessment.evidence)
        write(`Evidência: ${hit.path}:${hit.line} (${hit.side})`);
    gaps(scope, qa, write);
    if (report.status !== "reviewed" && report.status !== "unreviewable")
      write("Confira as tentativas e cobranças antes de repetir com --live --rerun.");
    write(
      `Detalhes${report.reused ? " (execução reutilizada)" : ""}: sentinela review show ${report.id} --format json`,
    );
  }
  if (usage && reports.length > 1) for (const line of describeUsage(usage)) write(line);
  if (qa?.gallery) write(`Galeria privada: ${qa.gallery}`);
  else if (qa?.file) write(`Evidências: ${qa.file}`);
}

function coverage(scope: Scope, qa: Output["qa"], preflight: boolean, write: Write) {
  const c = scope.coverage;
  const citations = c.citations ?? [];
  write(
    `Cobertura: ${c.changedLines} linhas elegíveis · ${c.excludedFiles} arquivos excluídos · ${c.omittedFiles} omitidos`,
  );
  if (preflight && c.includedPaths?.length) write(`Arquivos: ${c.includedPaths.join(", ")}`);
  if (scope.mode !== "diff") {
    write(
      `Contexto: ${c.queries} consultas · ${citations.length} citações · ${c.unqueriedPaths} caminhos sem consulta · ${c.unmapped} sem mapeamento`,
    );
    if (preflight) {
      for (const hit of citations)
        write(`Citação: ${hit.path}:${hit.start}-${hit.end} (${hit.side})`);
    }
    if (c.scenario)
      write(
        `Cenário: ${c.scenario === "legacy-entry" ? "legacy-entry · menu Preço → #preco → /entrar · atribuição de sessão" : "club-offer · Começar Agora → #preco → oferta"}`,
      );
    if (c.inactive?.length) write(`Fluxos ausentes nesta versão: ${c.inactive.join(", ")}`);
    const flows = c.flows?.map((flow) =>
      flow.gaps ? `${flow.id} (${flow.gaps} lacunas)` : flow.id,
    );
    write(`Fluxos selecionados: ${flows?.join(", ") || "nenhum"}`);
    if (c.broadenedBy?.length) write(`Escopo ampliado por: ${c.broadenedBy.join(", ")}`);
    if (c.registryMatchesHead === false)
      write("Confira o mapeamento de fluxos: o registro não corresponde ao head.");
  }
  const evidence = typeof c.browser === "object" ? c.browser : undefined;
  if (evidence) observations(evidence, write);
  else if (!qa?.status) write("QA não executado");
  if (scope.mode === "browser" && !qa?.notRun?.length) {
    const supported: string[] = evidence?.flows ?? ["F01", "F02", "F03"];
    const unsupported = c.flows?.filter(({ id }) => !supported.includes(id));
    if (unsupported?.length)
      write(`Fluxos não executados no QA: ${unsupported.map(({ id }) => id).join(", ")}`);
  }
}

export function render(output: unknown, format: Format): string {
  const data = output as Output;
  const preflight = data.status.startsWith("preflight");
  const usage = preflight
    ? undefined
    : reviewUsage(data.reports ?? [], data.qa ?? data.reports?.[0]?.scope.qa);
  if (format === "json") return JSON.stringify(usage ? { ...data, usage } : data, null, 2);
  const md = format === "markdown";
  const actions = format === "actions";
  const lines: string[] = [];
  const write = (text: string, prefix = "") => {
    lines.push(prefix + plain(text, md || actions));
  };
  const { status, refs, reports } = data;
  if (reports?.length && !preflight) {
    finalReview(data, format, write, usage);
    return lines.join(md ? "\n\n" : "\n");
  }
  const scopes = reports?.length ? reports.map((report) => report.scope) : (data.scopes ?? []);
  const first = scopes[0];
  const qa: Output["qa"] = data.qa ?? first?.qa;
  const pins = first ?? qa;
  const browserEvidence = scopes.some((scope) => typeof scope.coverage.browser === "object");
  const requestId = data.requestId ?? first?.requestId;
  if (md) write("Revisão privada", "# ");
  if (preflight) write("Prévia (preflight) · revisão não executada");
  else if (status === "partial") write("Cobertura parcial");
  else if (status === "cancelled") write("Revisão cancelada");
  else if (status === "reviewed") write("Revisão concluída");
  else write("Revisão incompleta");
  if (requestId) write(`Solicitação: ${requestId}`);
  if (refs) write(`Referências: ${refs.base} → ${refs.head}`);
  if (pins?.target && pins.base && pins.head) {
    write(`Alvo: ${pins.target}`);
    write(`Merge base: ${pins.base}`);
    write(`Head: ${pins.head}`);
  }
  const goal = first?.diffGoal ?? qa?.diffGoal;
  if (goal) write(`Objetivo da diff: ${goal}`);
  if (data.replay) write(`Repetição com SHAs fixos: ${data.replay}`);
  if (preflight && first?.coverage.changedLines) {
    write(
      "Com --live: envio de código ao AI Gateway sujeito a cobrança. Contatos no diff não serão ocultados.",
    );
    if (scopes.some((scope) => scope.mode === "browser") && !browserEvidence && !qa?.file)
      write(
        "Com --allow-sandbox: planejamento extra via AI Gateway e Vercel Sandbox no head e na base equivalente, sujeitos a cobrança. PNG por etapa e vídeo privado do roteiro extra quando aplicável.",
      );
  }
  if (qa) {
    if (!preflight && !reports?.length) write("Somente QA · sem relatório de inferência.");
    if (usage) for (const line of describeUsage(usage)) write(line);
    if (qa.id) write(`Execução de QA: ${qa.id}${qa.reused ? " · reutilizada" : ""}`);
    if (qa.gallery) write(`Galeria privada (regressão, PNGs e vídeos disponíveis): ${qa.gallery}`);
    if (qa.file) write(`Evidência de QA: ${qa.file}`);
    if (!browserEvidence && !preflight) regression(qa.regression, write);
    if (qa.status && !browserEvidence)
      write(qa.status === "not run" ? "QA não executado" : `Estado do QA: ${qa.status}`);
    if (qa.cleanup !== undefined && !browserEvidence) write(`QA: ${cleanup(qa.cleanup)}`);
    if (qa.attempts?.length) write(`Tentativas de QA: ${qa.attempts.join(", ")}`);
    if (!actions) for (const row of qa.ledger ?? []) write(`${row.stage}: ${row.elapsed_ms} ms`);
    if (qa.notRun?.length) write(`Fluxos não executados no QA: ${qa.notRun.join(", ")}`);
    for (const side of ["head", "base"] as const) {
      const transfer = preflight && qa.transfer?.[side];
      if (transfer)
        write(
          `Transferência (${side === "head" ? "head" : "base equivalente"}): ${transfer.files} arquivos · ${transfer.bytes} bytes · lock ${transfer.lock}`,
        );
    }
    if (preflight && qa.transfer && !qa.transfer.base) write("Replay na base indisponível.");
    if (qa.next && qa.next !== data.next) write(`Próximo passo do QA: ${qa.next}`);
  }
  for (const scope of scopes) {
    write(`Modo: ${scope.mode}`, md ? "## " : "");
    coverage(scope, qa, preflight, write);
  }
  if (data.next) write(`Próximo passo: ${data.next}`);
  return lines.join(md ? "\n\n" : "\n");
}
