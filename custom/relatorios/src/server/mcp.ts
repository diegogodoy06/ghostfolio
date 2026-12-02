/**
 * Servidor MCP "carteira": ferramentas e prompts sobre a carteira, para o Claude Desktop / Code.
 *
 * Roda dentro do container dos relatórios (que já tem o token do Ghostfolio e a simulação salva),
 * por stdio (mcp-stdio.ts, `docker exec -i ghostfolio-relatorios node mcp.js`) ou por HTTPS em
 * /mcp (main.ts). Salva a simulação (salvar_simulacao). No Ghostfolio, só registra atividades em contas
 * manuais (fora da B3) pelas ferramentas ghostfolio_* (mcp-ativ.ts). Escreve nas metas do ano
 * (plano.json) e, pelas ferramentas fin_* (mcp-fin.ts), opera as finanças pessoais no Firefly III:
 * lançamentos, importação de extratos, regras de categoria, previstos e metas por categoria.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Report } from "../shared";
import { COACH_ROLE, TASKS, buildContext, buildPrompt } from "../context";
import { AREAS, LIFE_KINDS, type MonthTotals, type PlanFile, type PlanItem, evaluate, isAchieved, isLife, planMarkdown } from "../plan";
import { monthlyTotals, overview, readConfig, tokenOf } from "./financas";
import { type Goal, goalsMarkdown } from "../goals";
import { type PeriodId, gainBetween, indexSeries, periodStart, ret, stats } from "../web/calc";
import { type Quote, type SimulationParams, defaultParams, simulate } from "../sim-engine";
import { buildReport, login } from "./report";
import { loadOverrides } from "./categories";
import { quote } from "./quote";
import { ownerDir } from "./users";
import { registerFinanceTools } from "./mcp-fin";
import { registerHealthTools } from "./mcp-saude";
import { registerActivityTools } from "./mcp-ativ";

const BASE_URL = (process.env.GHOSTFOLIO_URL ?? "http://ghostfolio:3333").replace(/\/$/, "");
const TOKEN = process.env.GHOSTFOLIO_ACCESS_TOKEN ?? "";
const OVERRIDES = path.join(process.env.EXTRATOS_DIR ?? "/extratos", "categorias.json");

let cached: { at: number; report: Report } | null = null;
async function getReport(): Promise<Report> {
  if (cached && Date.now() - cached.at < 5 * 60_000) return cached.report;
  loadOverrides(OVERRIDES);
  const report = await buildReport(await login(BASE_URL, TOKEN), [], "carteira");
  if (report.ghostfolioRestricted) throw new Error("A Vista do Apresentador está ligada no Ghostfolio e a API esconde os valores. Desligue em Minha conta.");
  cached = { at: Date.now(), report };
  return report;
}

// O MCP fala pelo usuário da sincronização (GHOSTFOLIO_ACCESS_TOKEN).
async function savedSimulation(r: Report): Promise<SimulationParams | null> {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(await ownerDir(), "simulacao.json"), "utf8")) as SimulationParams;
    return s?.version === 1 ? { ...defaultParams(positionsOf(r)), ...s, buys: s.buys ?? [], autoAllocate: s.autoAllocate ?? true } : null;
  } catch {
    return null;
  }
}

async function savedGoals(): Promise<Goal[]> {
  try {
    return (JSON.parse(fs.readFileSync(path.join(await ownerDir(), "metas.json"), "utf8")) as { goals?: Goal[] }).goals ?? [];
  } catch {
    return [];
  }
}

// ---------- metas do ano (plano.json do dono) ----------

const spMonth = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" }).slice(0, 7);
const spDay = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
const shiftM = (ym: string, n: number) => {
  const [y, m] = ym.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};
const defaultPlanYear = () => Number(spMonth().slice(0, 4)) + (Number(spMonth().slice(5)) >= 10 ? 1 : 0);

async function planFile(): Promise<{ file: string; plan: PlanFile }> {
  const file = path.join(await ownerDir(), "plano.json");
  try {
    const plan = JSON.parse(fs.readFileSync(file, "utf8")) as PlanFile;
    return { file, plan: { version: 1, years: plan.years ?? {}, notes: plan.notes } };
  } catch {
    return { file, plan: { version: 1, years: {} } };
  }
}
function writePlan(file: string, plan: PlanFile) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...plan, updatedAt: new Date().toISOString() }, null, 2));
  fs.renameSync(tmp, file);
}
async function financeToken() {
  return tokenOf(readConfig(await ownerDir()));
}

async function evaluateYear(plan: PlanFile, year: number) {
  const items = plan.years[String(year)] ?? [];
  const today = spMonth();
  const ty = Number(today.slice(0, 4));
  let fin = items.some((it) => !isLife(it.kind)) ? await financeToken() : null;
  let months: MonthTotals[] = [];
  let trailing: MonthTotals[] = [];
  if (fin) {
    try {
      [months, trailing] = await Promise.all([
        year <= ty ? monthlyTotals(fin, `${year}-01`, year < ty ? `${year}-12` : today) : Promise.resolve([]),
        monthlyTotals(fin, shiftM(today, -12), shiftM(today, -1)),
      ]);
    } catch {
      fin = null; // Firefly fora do ar: as metas financeiras aparecem sem dados
    }
  }
  const needReport = items.some((it) => it.kind === "aporte" || it.kind === "reserva");
  const r = needReport ? await getReport() : null;
  const ctx = {
    year,
    today,
    months,
    trailing,
    financeConnected: !!fin,
    invested: r?.daily.map((d) => ({ date: d.date, invested: d.invested })) ?? [],
    reserve: r?.reserve ?? { value: 0, tagged: false },
    fmt: brl,
  };
  return { items, evals: items.map((it) => evaluate(it, ctx)) };
}

async function planText(year: number, ids: boolean) {
  const { plan } = await planFile();
  const { items, evals } = await evaluateYear(plan, year);
  const lines = planMarkdown(year, items, evals, { ids, note: plan.notes?.[String(year)] });
  const others = Object.keys(plan.years)
    .map(Number)
    .filter((y) => y !== year && (plan.years[String(y)]?.length ?? 0) > 0)
    .sort((a, b) => b - a);
  if (others.length) {
    lines.push("## Outros anos");
    for (const y of others) {
      const e = await evaluateYear(plan, y);
      lines.push(`- ${y}: ${e.evals.filter(isAchieved).length} de ${e.items.length} cumpridas`);
    }
  }
  return lines;
}

const positionsOf = (r: Report) =>
  r.categories.flatMap((c) => c.positions.map((p) => ({ ticker: p.ticker, category: p.category, value: p.value, price: p.price, quantity: p.quantity })));

async function quotesFor(tickers: string[], r: Report) {
  const own = new Set(positionsOf(r).map((p) => p.ticker));
  const out: Record<string, Quote> = {};
  for (const t of [...new Set(tickers)].filter((x) => !own.has(x))) {
    const q = await quote(t);
    if (q.price) out[t] = { price: q.price, category: q.category ?? "Outros", name: q.name };
  }
  return out;
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const brl = (n: number) => n.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const pct = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? "—" : `${(n * 100).toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%`);

const STATUS: Record<string, string> = { comprar: "comprar", vender: "vender", acima: "acima da meta, sem compra", "na-meta": "sem compra neste aporte", "sem-meta": "sem meta" };

export function createMcpServer() {
const server = new McpServer({ name: "carteira", version: "1.0.0" });

server.registerTool(
  "resumo_carteira",
  {
    title: "Resumo da carteira",
    description:
      "Visão completa da carteira do usuário (Brasil): patrimônio, desempenho por período contra CDI/Ibovespa/IFIX/IPCA/dólar, risco, alocação por categoria e subcategoria, todas as posições, proventos de 12 meses, metas e a simulação salva. Use primeiro para qualquer análise.",
    inputSchema: {
      ocultar_valores: z.boolean().optional().describe("Só percentuais, sem valores em R$ nem quantidades"),
      incluir_posicoes: z.boolean().optional().describe("Incluir a tabela de posições (padrão: sim)"),
    },
  },
  async ({ ocultar_valores, incluir_posicoes }) => {
    const r = await getReport();
    const params = await savedSimulation(r);
    const quotes = params ? await quotesFor([...(params.buys ?? []).map((b) => b.ticker), ...Object.values(params.assetPlans).flatMap((p) => p.extra ?? [])], r) : {};
    return text(buildContext(r, { hideValues: ocultar_valores, positions: incluir_posicoes, goals: await savedGoals(), simulation: params ? { params, quotes } : null }));
  },
);

server.registerTool(
  "posicoes",
  {
    title: "Posições",
    description: "Lista as posições com quantidade, preço médio, preço, valor, peso, retorno e proventos. Filtre por categoria (Ações, FIIs, ETFs, BDRs, Exterior, Tesouro Direto, Renda Fixa, Cripto) ou por ticker.",
    inputSchema: { categoria: z.string().optional(), ticker: z.string().optional() },
  },
  async ({ categoria, ticker }) => {
    const r = await getReport();
    const rows = r.categories
      .filter((c) => !categoria || c.name.toLowerCase() === categoria.toLowerCase())
      .flatMap((c) => c.positions.filter((p) => !ticker || p.ticker === ticker.toUpperCase()));
    if (!rows.length) return text("Nenhuma posição encontrada para esse filtro.");
    return text(
      [
        "| Ativo | Categoria | Tipo/setor | Qtde | Preço médio | Preço | Valor | % carteira | Retorno | Proventos total | Proventos 12m |",
        "|---|---|---|---|---|---|---|---|---|---|---|",
        ...rows.map((p) => `| ${p.ticker} | ${p.category} | ${p.subcategory} | ${p.quantity.toLocaleString("pt-BR", { maximumFractionDigits: 4 })} | ${brl(p.avgPrice)} | ${brl(p.price)} | ${brl(p.value)} | ${pct(p.weight)} | ${pct(p.gainPct)} | ${brl(p.income)} | ${brl(p.income12m)} |`),
      ].join("\n"),
    );
  },
);

server.registerTool(
  "proventos",
  {
    title: "Proventos",
    description: "Proventos recebidos e estimados (dividendos, JCP, rendimentos de FII, amortizações), opcionalmente filtrados por ativo e por número de meses.",
    inputSchema: { meses: z.number().int().min(1).max(240).optional().describe("Padrão: 12"), ativo: z.string().optional() },
  },
  async ({ meses, ativo }) => {
    const r = await getReport();
    const since = new Date(Date.now() - (meses ?? 12) * 30.44 * 86_400_000).toISOString().slice(0, 10);
    const items = r.incomes.filter((i) => i.date >= since && (!ativo || i.ticker === ativo.toUpperCase()));
    const total = items.reduce((s, i) => s + i.value, 0);
    const byMonth = new Map<string, number>();
    for (const i of items) byMonth.set(i.date.slice(0, 7), (byMonth.get(i.date.slice(0, 7)) ?? 0) + i.value);
    return text(
      [
        `Total: ${brl(total)} em ${items.length} lançamentos (desde ${since}).`,
        `Por mês: ${[...byMonth.entries()].sort().map(([k, v]) => `${k} ${brl(v)}`).join(", ")}`,
        "",
        "| Data | Ativo | Categoria | Tipo | Valor | Situação |",
        "|---|---|---|---|---|---|",
        ...items.slice(-150).reverse().map((i) => `| ${i.date} | ${i.ticker} | ${i.category} | ${i.type} | ${brl(i.value)} | ${i.estimated ? "estimado" : "recebido"} |`),
      ].join("\n"),
    );
  },
);

server.registerTool(
  "desempenho",
  {
    title: "Desempenho",
    description: "Rentabilidade da carteira (por cota, com proventos) num período, contra CDI, Ibovespa, IFIX, IPCA, IPCA+6% e dólar, com ganho em R$ e estatísticas de risco.",
    inputSchema: { periodo: z.enum(["1M", "MTD", "6M", "YTD", "12M", "24M", "MAX"]).describe("1M, MTD (no mês), 6M, YTD (no ano), 12M, 24M ou MAX (desde o início)") },
  },
  async ({ periodo }) => {
    const r = await getReport();
    const end = r.daily.at(-1)!.date;
    const from = periodStart(periodo as PeriodId, r.firstDate, end);
    const c = ret(indexSeries(r), from, end);
    const b = (k: string) => ret(r.benchmarks[k]?.points ?? [], from, end);
    const st = stats(r, from, end);
    const cdi = b("cdi");
    return text(
      [
        `Período ${from} → ${end}`,
        `- Carteira: ${pct(c)} (${c != null && cdi ? pct(c / cdi) : "—"} do CDI) · ganho ${brl(gainBetween(r.daily, from, end))}`,
        `- CDI ${pct(cdi)} · Ibovespa ${pct(b("ibov"))} · IFIX ${pct(b("ifix"))} · IPCA ${pct(b("ipca"))} · IPCA+6% ${pct(b("ipca6"))} · Dólar ${pct(b("usd"))}`,
        `- Volatilidade anual ${pct(st.volatility)} · maior queda ${pct(st.maxDrawdown)} · Sharpe ${st.sharpe?.toFixed(2) ?? "—"} · melhor mês ${st.best ? `${st.best.key} ${pct(st.best.ret)}` : "—"} · pior mês ${st.worst ? `${st.worst.key} ${pct(st.worst.ret)}` : "—"}`,
      ].join("\n"),
    );
  },
);

server.registerTool(
  "simular_aporte",
  {
    title: "Simular aporte / rebalanceamento",
    description:
      "Calcula o que comprar (e vender, se pedido) para aproximar a carteira das metas por categoria, dado um aporte e vendas opcionais. Usa as metas salvas se não forem informadas. Não salva nada. Metas em % (ex.: {\"Ações\": 30, \"FIIs\": 40}).",
    inputSchema: {
      aporte: z.number().min(0).describe("Valor novo em R$"),
      metas: z.record(z.string(), z.number().min(0)).optional(),
      vender: z.array(z.object({ ticker: z.string(), modo: z.enum(["tudo", "quantidade", "valor"]), valor: z.number().optional() })).optional(),
      rebalancear_vendendo: z.boolean().optional().describe("Vender o que estiver acima da meta"),
    },
  },
  async ({ aporte, metas, vender, rebalancear_vendendo }) => {
    const r = await getReport();
    const positions = positionsOf(r);
    const base = await savedSimulation(r) ?? defaultParams(positions);
    const params: SimulationParams = {
      ...base,
      targets: metas ?? base.targets,
      contribution: aporte,
      buys: [],
      sales: (vender ?? []).map((v) => ({ ticker: v.ticker.toUpperCase(), mode: v.modo === "tudo" ? "all" : v.modo === "quantidade" ? "qty" : "value", amount: v.valor })),
      allowSells: !!rebalancear_vendendo,
      autoAllocate: true,
    };
    const res = simulate(positions, params, await quotesFor(Object.values(params.assetPlans).flatMap((p) => p.extra ?? []), r));
    const lines = [`Para investir: ${brl(res.available + res.fromRebalanceSells)} · patrimônio depois ${brl(res.totalAfter)} · sobra ${brl(res.leftover)}`, ""];
    for (const c of res.categories) {
      lines.push(`**${c.name}** — meta ${pct(c.target)}, hoje ${pct(res.totalBefore ? c.current / res.totalBefore : 0)} → depois ${pct(res.totalAfter ? c.final / res.totalAfter : 0)}${c.buy > 0.5 ? ` · comprar ${brl(c.buy)}` : ""}${c.sell > 0.5 ? ` · vender ${brl(c.sell)}` : ""}${c.buy <= 0.5 && c.sell <= 0.5 ? ` · ${STATUS[c.status]}` : ""}`);
      for (const a of c.assets.filter((x) => x.buy > 0.5 || x.sell > 0.5)) {
        const q = a.quantity == null ? "" : ` (${Math.abs(a.quantity).toLocaleString("pt-BR", { maximumFractionDigits: a.whole ? 0 : 4 })} cotas)`;
        lines.push(`  - ${a.ticker}: ${a.sell > 0.5 ? `vender ${brl(a.sell)}` : `comprar ${brl(a.buy)}`}${q}`);
      }
    }
    return text(lines.join("\n"));
  },
);

server.registerTool(
  "salvar_simulacao",
  {
    title: "Salvar simulação",
    description:
      "Salva a simulação da aba Carteira → Simulação dos relatórios (a mesma que aparece no Resumo), com o resultado já calculado. " +
      "Só os campos informados mudam; os outros ficam como estão. 'vender' e 'compras' substituem as listas inteiras (lista vazia limpa). " +
      "Compras são boletas por valor em R$ ou por quantidade; ticker novo (fora da carteira) é cotado automaticamente. " +
      "Confirme com o usuário o que vai ser salvo antes de chamar.",
    inputSchema: {
      aporte: z.number().min(0).optional().describe("Valor novo em R$"),
      metas: z.record(z.string(), z.number().min(0)).optional().describe("Metas por categoria em %"),
      vender: z.array(z.object({ ticker: z.string(), modo: z.enum(["tudo", "quantidade", "valor"]), valor: z.number().optional() })).optional(),
      compras: z.array(z.object({ ticker: z.string(), modo: z.enum(["valor", "quantidade"]), valor: z.number().positive() })).optional(),
      distribuir_sobra: z.boolean().optional().describe("Distribuir automaticamente o dinheiro que sobrar das boletas (padrão: o que estiver salvo)"),
      rebalancear_vendendo: z.boolean().optional().describe("Vender o que estiver acima da meta"),
    },
  },
  async ({ aporte, metas, vender, compras, distribuir_sobra, rebalancear_vendendo }) => {
    const r = await getReport();
    const positions = positionsOf(r);
    const base = (await savedSimulation(r)) ?? defaultParams(positions);
    const params: SimulationParams = {
      ...base,
      version: 1,
      ...(metas ? { targets: metas } : {}),
      ...(aporte !== undefined ? { contribution: aporte } : {}),
      ...(vender ? { sales: vender.map((v) => ({ ticker: v.ticker.toUpperCase(), mode: v.modo === "tudo" ? ("all" as const) : v.modo === "quantidade" ? ("qty" as const) : ("value" as const), amount: v.valor })) } : {}),
      ...(compras ? { buys: compras.map((c) => ({ ticker: c.ticker.toUpperCase(), mode: c.modo === "quantidade" ? ("qty" as const) : ("value" as const), amount: c.valor })) } : {}),
      ...(distribuir_sobra !== undefined ? { autoAllocate: distribuir_sobra } : {}),
      ...(rebalancear_vendendo !== undefined ? { allowSells: rebalancear_vendendo } : {}),
    };
    const quotes = await quotesFor([...(params.buys ?? []).map((b) => b.ticker), ...Object.values(params.assetPlans).flatMap((p) => p.extra ?? [])], r);
    const missing = (params.buys ?? []).filter((b) => !positions.some((p) => p.ticker === b.ticker) && !quotes[b.ticker]).map((b) => b.ticker);
    if (missing.length) return text(`Não salvei: sem cotação para ${missing.join(", ")}. Confira o ticker.`);
    const file = path.join(await ownerDir(), "simulacao.json");
    const { updatedAt: _old, ...clean } = params;
    void _old;
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...clean, updatedAt: new Date().toISOString() }, null, 2));
    fs.renameSync(tmp, file);
    const res = simulate(positions, params, quotes);
    const lines = [
      `Simulação salva. Aporte ${brl(params.contribution)} · vendas: ${params.sales.map((x) => `${x.ticker} (${x.mode === "all" ? "tudo" : x.mode === "qty" ? `${x.amount} cotas` : brl(x.amount ?? 0)})`).join(", ") || "nenhuma"} · boletas: ${(params.buys ?? []).map((b) => `${b.ticker} ${b.mode === "qty" ? `${b.amount} cotas` : brl(b.amount)}`).join(", ") || "nenhuma"}`,
      `Para investir: ${brl(res.available + res.fromRebalanceSells)} · patrimônio depois ${brl(res.totalAfter)} · sobra ${brl(res.leftover)}`,
      "",
    ];
    for (const c of res.categories) {
      lines.push(`**${c.name}** — meta ${pct(c.target)}, hoje ${pct(res.totalBefore ? c.current / res.totalBefore : 0)} → depois ${pct(res.totalAfter ? c.final / res.totalAfter : 0)}${c.buy > 0.5 ? ` · comprar ${brl(c.buy)}` : ""}${c.sell > 0.5 ? ` · vender ${brl(c.sell)}` : ""}${c.buy <= 0.5 && c.sell <= 0.5 ? ` · ${STATUS[c.status]}` : ""}`);
      for (const a of c.assets.filter((x) => x.buy > 0.5 || x.sell > 0.5)) {
        const q = a.quantity == null ? "" : ` (${Math.abs(a.quantity).toLocaleString("pt-BR", { maximumFractionDigits: a.whole ? 0 : 4 })} cotas)`;
        lines.push(`  - ${a.ticker}: ${a.sell > 0.5 ? `vender ${brl(a.sell)}` : `comprar ${brl(a.buy)}`}${q}`);
      }
    }
    return text(lines.join("\n"));
  },
);

server.registerTool(
  "metas",
  {
    title: "Metas de patrimônio",
    description: "Metas do usuário (chegar a um patrimônio até uma data), com progresso, se está no ritmo, aporte mensal necessário e quando atinge com o aporte atual.",
    inputSchema: { ocultar_valores: z.boolean().optional() },
  },
  async ({ ocultar_valores }) => {
    const lines = goalsMarkdown(await getReport(), await savedGoals(), ocultar_valores);
    return text(lines.length ? lines.join("\n") : "Nenhuma meta cadastrada. Elas são criadas na aba Metas dos relatórios (porta 3334).");
  },
);

server.registerTool(
  "metas_do_ano",
  {
    title: "Metas do ano",
    description:
      "Plano do ano do usuário: metas de vida de todas as áreas (saúde, carreira, estudos, viagens…; marcadas por ele) e metas financeiras avaliadas automaticamente (gastos, poupança, aportes, reserva), com status, progresso, id de cada meta e o placar dos outros anos. Use antes de atualizar ou criar metas.",
    inputSchema: { ano: z.number().int().min(2000).max(2100).optional().describe("Padrão: o ano do plano atual (a partir de outubro, o ano seguinte).") },
  },
  async ({ ano }) => text((await planText(ano ?? defaultPlanYear(), true)).join("\n")),
);

server.registerTool(
  "atualizar_meta_do_ano",
  {
    title: "Atualizar meta do ano",
    description:
      "Registra progresso numa meta de vida (pegue o id em metas_do_ano). Ações: concluir/reabrir (tipo 'fazer uma vez'), somar (contagem; quantidade padrão 1, negativa desfaz), marcar_mes/desmarcar_mes (tipo 'todo mês'; mes no formato AAAA-MM, padrão o mês atual), nota (troca a nota da meta). Confirme com o usuário antes de registrar algo que ele não pediu.",
    inputSchema: {
      id: z.string(),
      acao: z.enum(["concluir", "reabrir", "somar", "marcar_mes", "desmarcar_mes", "nota"]),
      quantidade: z.number().int().min(-100).max(1000).optional(),
      mes: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
      data: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Data do registro (padrão: hoje)."),
      nota: z.string().max(300).optional(),
    },
  },
  async ({ id, acao, quantidade, mes, data, nota }) => {
    const { file, plan } = await planFile();
    const year = Object.keys(plan.years).find((y) => plan.years[y]!.some((x) => x.id === id));
    const it = year ? plan.years[year]!.find((x) => x.id === id)! : null;
    if (!it || !year) return text(`Meta ${id} não encontrada. Use metas_do_ano para ver os ids.`);
    const when = data ?? (Number(year) === Number(spDay().slice(0, 4)) ? spDay() : `${year}-12-31`);
    if (acao === "concluir" || acao === "reabrir") {
      if (it.kind !== "feito") return text("Concluir/reabrir só vale para metas do tipo 'fazer uma vez'.");
      it.done = acao === "concluir" ? when : null;
    } else if (acao === "somar") {
      if (it.kind !== "contagem") return text("Somar só vale para metas de contagem.");
      const n = quantidade ?? 1;
      it.log ??= [];
      if (n > 0) it.log.push({ date: when, n, ...(nota ? { note: nota } : {}) });
      else {
        let left = -n;
        while (left > 0 && it.log.length) {
          const last = it.log.at(-1)!;
          const take = Math.min(left, last.n);
          last.n -= take;
          left -= take;
          if (last.n <= 0) it.log.pop();
        }
      }
    } else if (acao === "marcar_mes" || acao === "desmarcar_mes") {
      if (it.kind !== "mensal") return text("Marcar mês só vale para metas do tipo 'todo mês'.");
      const m = mes ?? spMonth();
      if (!m.startsWith(`${year}-`)) return text(`O mês precisa ser de ${year}.`);
      const set = new Set(it.months ?? []);
      acao === "marcar_mes" ? set.add(m) : set.delete(m);
      it.months = [...set].sort();
    } else {
      it.note = nota?.trim() || undefined;
    }
    writePlan(file, plan);
    const e = await evaluateYear(plan, Number(year));
    const i = e.items.findIndex((x) => x.id === id);
    return text(`Atualizado. ${planMarkdown(Number(year), [e.items[i]!], [e.evals[i]!]).filter((l) => l.startsWith("- [")).join("")}`);
  },
);

server.registerTool(
  "criar_meta_do_ano",
  {
    title: "Criar meta do ano",
    description:
      "Cria uma meta de vida no plano de um ano. Tipos: feito (fazer uma vez), contagem (alvo = quantas vezes no ano), mensal (alvo = quantos meses, até 12). Metas financeiras automáticas são criadas pela tela (aba Metas). Confirme o texto com o usuário antes de criar.",
    inputSchema: {
      titulo: z.string().min(2).max(120),
      tipo: z.enum(["feito", "contagem", "mensal"]),
      area: z.enum(AREAS.map((a) => a.id) as [string, ...string[]]).describe(AREAS.map((a) => `${a.id} = ${a.label}`).join(", ")),
      alvo: z.number().int().min(1).max(10000).optional(),
      ano: z.number().int().min(2000).max(2100).optional(),
      nota: z.string().max(300).optional(),
    },
  },
  async ({ titulo, tipo, area, alvo, ano, nota }) => {
    if (tipo !== "feito" && !alvo) return text("Informe o alvo (quantas vezes ou quantos meses).");
    if (tipo === "mensal" && (alvo ?? 0) > 12) return text("Para 'todo mês', o alvo é no máximo 12.");
    const { file, plan } = await planFile();
    const year = ano ?? defaultPlanYear();
    const item: PlanItem = { id: crypto.randomUUID(), kind: tipo, title: titulo.trim(), area, value: tipo === "feito" ? 1 : alvo!, note: nota?.trim() || undefined, createdAt: new Date().toISOString() };
    plan.years[String(year)] = [...(plan.years[String(year)] ?? []), item];
    writePlan(file, plan);
    return text(`Meta criada em ${year}: ${titulo} (${LIFE_KINDS[tipo].label}, ${AREAS.find((a) => a.id === area)!.label}) · id: ${item.id}`);
  },
);

server.registerTool(
  "financas_do_mes",
  {
    title: "Finanças do mês",
    description: "Contas, cartões (fatura aberta, última fechada, parcelas futuras), entradas, saídas e gastos por categoria de um mês, a partir do Firefly III.",
    inputSchema: { mes: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional().describe("AAAA-MM; padrão: mês atual.") },
  },
  async ({ mes }) => {
    const token = await financeToken();
    if (!token) return text("O Firefly III ainda não está conectado. Conecte na aba Finanças dos relatórios.");
    const dir = await ownerDir();
    const o = await overview(token, readConfig(dir), mes ?? spMonth());
    const lines = [`# Finanças de ${o.month}`, "", "## Contas"];
    for (const a of o.accounts) lines.push(`- ${a.name}: ${brl(a.balance)}`);
    lines.push("", "## Cartões");
    for (const c of o.cards)
      lines.push(
        c.open && c.closed
          ? `- ${c.name}: fatura aberta ${brl(c.open.total)} (fecha ${c.open.end}, vence ${c.open.due}); última fechada ${brl(c.closed.total)} (vence ${c.closed.due})${c.future.length ? `; parcelas futuras: ${c.future.map((f) => `${f.month} ${brl(f.value)}`).join(", ")}` : ""}`
          : `- ${c.name}: saldo ${brl(c.balance)} (fechamento/vencimento não informados)`,
      );
    lines.push("", `## Mês`, `- Entradas: ${brl(o.income)} · Saídas: ${brl(o.expense)} · Sobra: ${brl(o.income - o.expense)}`, "- Gastos por categoria:");
    for (const c of o.categories) lines.push(`  - ${c.name}: ${brl(c.value)}`);
    lines.push("", "## Últimos 6 meses (entradas × saídas)");
    for (const h of o.history) lines.push(`- ${h.month}: ${brl(h.income)} × ${brl(h.expense)}`);
    return text(lines.join("\n"));
  },
);

server.registerPrompt(
  "analise_metas_do_ano",
  { title: "Minhas metas do ano", description: "Como estou indo nas metas do ano (todas as áreas) e o que fazer no próximo mês" },
  async () => {
    const task = TASKS.find((t) => t.id === "ano")!;
    const lines = await planText(defaultPlanYear(), false);
    return { messages: [{ role: "user" as const, content: { type: "text" as const, text: buildPrompt(lines.join("\n"), task.prompt, COACH_ROLE) } }] };
  },
);

// Prompts prontos (aparecem no menu de prompts do Claude Desktop).
for (const t of TASKS.filter((x) => x.id !== "livre" && !x.needsPlan)) {
  server.registerPrompt(
    `analise_${t.id}`,
    { title: t.label, description: `${t.label} da carteira com os dados atuais` },
    async () => {
      const r = await getReport();
      const params = await savedSimulation(r);
      return {
        messages: [{ role: "user" as const, content: { type: "text" as const, text: buildPrompt(buildContext(r, { goals: await savedGoals(), simulation: params ? { params } : null }), t.prompt) } }],
      };
    },
  );
}

registerFinanceTools(server);
registerHealthTools(server);
registerActivityTools(server, () => {
  cached = null; // os relatórios refletem o registro na próxima consulta
});

return server;
}
