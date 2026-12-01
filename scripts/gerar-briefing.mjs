/**
 * Risk Intel — gerador da edição diária
 *
 * Roda no GitHub Actions às 07:00 BRT. Consulta a API da Anthropic com busca
 * web real, monta o briefing dos temas fixos e grava dois arquivos:
 *   briefing.json            → lido pelo app ao abrir
 *   briefing.html            → corpo do e-mail
 *   edicoes/AAAA-MM-DD.json  → arquivo permanente daquela edição
 *   edicoes/index.json       → lista de edições, usada pela página edicao.html
 *
 * Variáveis de ambiente obrigatórias:
 *   ANTHROPIC_API_KEY
 */

import { writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";

// Remove QUALQUER espaco em branco (inclusive quebras de linha no meio):
// colar a chave com quebra de linha quebra o cabecalho HTTP.
const API_KEY_BRUTA = process.env.ANTHROPIC_API_KEY || "";
const API_KEY = API_KEY_BRUTA.replace(/\s+/g, "");

// Modelo usado em todas as chamadas. A Anthropic aposenta modelos antigos de
// tempos em tempos (o claude-sonnet-4-5 saiu do ar em 30/11/2026) e a chamada
// passa a devolver HTTP 404. Quando isso acontecer, troque APENAS esta linha
// pelo modelo indicado em platform.claude.com > Model deprecations.
const MODELO = "claude-sonnet-5-5";

function fatal(titulo, detalhe, comoResolver) {
  console.error("\n" + "=".repeat(68));
  console.error("ERRO: " + titulo);
  console.error("=".repeat(68));
  if (detalhe) console.error(detalhe);
  if (comoResolver) console.error("\nCOMO RESOLVER:\n" + comoResolver);
  console.error("=".repeat(68) + "\n");
  process.exit(1);
}

if (!API_KEY) {
  fatal(
    "O segredo ANTHROPIC_API_KEY não chegou ao workflow.",
    "A variável de ambiente veio vazia.",
    "1. Settings > Secrets and variables > Actions\n" +
    "2. Confira se existe um segredo com o nome EXATO: ANTHROPIC_API_KEY\n" +
    "   (maiusculas e underscores; sem espacos antes ou depois)\n" +
    "3. Se existir mas estiver errado, clique nele e use Update secret"
  );
}

if (!API_KEY.startsWith("sk-ant-")) {
  fatal(
    "A chave da Anthropic parece invalida.",
    "Ela deveria comecar com 'sk-ant-' e tem " + API_KEY.length + " caracteres.",
    "Gere uma chave nova em console.anthropic.com > API Keys > Create Key\n" +
    "e atualize o segredo ANTHROPIC_API_KEY."
  );
}

// A chave so pode conter letras, numeros, hifen e underscore.
const caracteresInvalidos = API_KEY.replace(/[A-Za-z0-9_-]/g, "");
if (caracteresInvalidos.length) {
  const lista = [...new Set(caracteresInvalidos)]
    .map((ch) => "U+" + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0"))
    .join(", ");
  fatal(
    "A chave contem caracteres que nao pertencem a uma chave de API.",
    "Caracteres encontrados: " + lista + "\n" +
    "Isso costuma acontecer quando algo a mais foi colado junto com a chave.",
    "Settings > Secrets and variables > Actions > ANTHROPIC_API_KEY > Update secret\n" +
    "Apague tudo e cole SOMENTE a chave, em uma unica linha."
  );
}

if (API_KEY_BRUTA !== API_KEY) {
  console.log("Aviso: a chave tinha espacos ou quebras de linha — foram removidos.");
}

// O repositório é público: não imprimir nenhum trecho da chave.
console.log("Chave carregada: " + API_KEY.length + " caracteres, prefixo correto.");

if (API_KEY.length < 95 || API_KEY.length > 120) {
  console.log("Aviso: o tamanho esperado fica por volta de 108 caracteres.");
}

// ─── Temas fixos da edição ────────────────────────────────────────────
const TEMAS = {
  ia: {
    id: "ia",
    label: "Risco de IA",
    icon: "⬡",
    accent: "#ff9500",
    tags: ["IA Generativa", "Regulação IA & BIS", "Viés Algorítmico", "Explainability (XAI)", "Cibersegurança & IA"],
  },
  modelo: {
    id: "modelo",
    label: "Risco de Modelo",
    icon: "◈",
    accent: "#34c759",
    tags: ["Validação de Modelos", "IFRS 9 & ECL", "Backtesting", "Governança de Modelos", "Stress Test"],
  },
  credito: {
    id: "credito",
    label: "Risco de Crédito",
    icon: "◉",
    accent: "#30b0c7",
    tags: ["PCLD & Provisionamento", "Inadimplência", "Concessão & Scoring", "Res. BCB 4.966", "Recuperação de Crédito"],
    fontes: "Inclua os indicadores do Serasa Experian (inadimplência, demanda por crédito, recuperação de dívidas) quando houver dado recente.",
  },
  mercado: {
    id: "mercado",
    label: "Risco de Mercado",
    icon: "◑",
    accent: "#007aff",
    tags: ["FRTB", "IRRBB", "VaR & Backtesting", "Derivativos", "Carteira de Negociação"],
  },
  liquidez: {
    id: "liquidez",
    label: "Risco de Liquidez",
    icon: "◎",
    accent: "#5ac8fa",
    tags: ["LCR", "NSFR", "Funding & Captação", "Stress de Liquidez", "Res. CMN 4.616"],
  },
  climatico: {
    id: "climatico",
    label: "Risco Climático",
    icon: "◍",
    accent: "#689f38",
    tags: ["PRSAC & Res. CMN 4.945", "GRSAC & Res. BCB 139", "Risco Físico e de Transição",
           "Cenários NGFS", "Stress Test Climático", "ISSB / IFRS S2 & TCFD"],
    fontes: "Priorize bcb.gov.br (Resoluções CMN 4.943/4.944/4.945, Resoluções BCB 139/151, "
          + "Relatório de Riscos e Oportunidades Sociais, Ambientais e Climáticas) e bis.org "
          + "(BCBS Climate-related financial risks). Inclua NGFS (ngfs.net), TCFD e ISSB/IFRS S2 "
          + "quando houver material recente aplicável a bancos.",
  },
};

// Foco de cada dia da semana (1 = segunda … 4 = quinta).
// Quinta cobre dois temas na mesma edição.
const AGENDA = {
  1: { foco: "Risco de IA",                  temas: ["ia"] },
  2: { foco: "Risco de Modelo",              temas: ["modelo"] },
  3: { foco: "Risco de Crédito",             temas: ["credito"] },
  4: { foco: "Risco de Mercado e Liquidez",  temas: ["mercado", "liquidez"] },
  5: { foco: "Risco Climático",              temas: ["climatico"] },
};

// Dia da semana em Brasília (0 = domingo … 6 = sábado)
function diaDaSemanaBRT(d) {
  const nome = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo", weekday: "short",
  }).format(d);
  return { Sun:0, Mon:1, Tue:2, Wed:3, Thu:4, Fri:5, Sat:6 }[nome];
}

// Permite forçar um dia pela linha de comando: node scripts/gerar-briefing.mjs --dia=3
function diaEscolhido(d) {
  const arg = process.argv.find((a) => a.startsWith("--dia="));
  if (arg) {
    const n = parseInt(arg.split("=")[1], 10);
    if (AGENDA[n]) return n;
    console.warn(`--dia=${arg.split("=")[1]} ignorado: use 1 (seg), 2 (ter), 3 (qua), 4 (qui) ou 5 (sex).`);
  }
  const dow = diaDaSemanaBRT(d);
  // Fora de segunda a sexta (execução manual num fim de semana), usa segunda.
  return AGENDA[dow] ? dow : 1;
}

// Endereço público do app (usado nos links do e-mail)
const BASE_URL = "https://fernandohsp84-stack.github.io/risk-intel";

const SYS = `Você é especialista sênior em regulação bancária brasileira e internacional (BCB, CMN, BIS/BCBS, FSB). Você TEM acesso a busca web e DEVE usá-la para fundamentar os achados em documentos reais.

PROCESSO:
1. BUSQUE (2-3 buscas focadas): priorize bcb.gov.br, bis.org/bcbs/publ, fsb.org. Para crédito/inadimplência inclua serasaexperian.com.br. Para acadêmico use scholar.google.com (nunca ssrn.com direto — bloqueia bots).
2. EXTRAIA de cada documento real: número exato da norma, data, métrica concreta, URL de origem.
3. AUTO-REVISE antes de responder: descarte itens genéricos sem norma/métrica; verifique formato das referências (Res. BCB XXXX/AAAA, Circular X.XXX, BCBS dXXX); NUNCA invente norma, data ou URL.

CONFIDENCE: "alto"=URL real+conteúdo verificado · "médio"=norma existe, conteúdo não confirmado · "baixo"=sem fonte primária.

RETORNE APENAS este JSON (sem markdown, sem texto extra):
{"summary":"síntese executiva em 2 frases","items":[{"title":"título técnico","body":"análise em 3 frases: (1) referência encontrada, (2) conteúdo real, (3) implicação prática para um banco brasileiro","source":"nome da fonte","sourceCode":"BCB|BIS|CMN|FSB|FEBRABAN|SERASA|ITAU|BB","tag":"uma das tags fornecidas","date":"período real","relevance":"alto|médio|baixo","confidence":"alto|médio|baixo","normRef":"norma real ou vazio","metric":"métrica real ou vazio","url":"URL real ou vazio"}]}
Retorne 4 itens de ALTA qualidade.`;

// ─── Chamada à API ────────────────────────────────────────────────────
//
// A resposta pode ser interrompida de duas formas, e as duas devolviam um
// JSON pela metade (que o parser recusava, sem dizer o motivo):
//
//   pause_turn  A API pausa turnos longos de busca web. Nao e erro: basta
//               devolver a resposta parcial inalterada e pedir a continuacao.
//   max_tokens  O orcamento de tokens acabou antes do fim do JSON. Aqui o
//               motivo e informado a quem chamou, que repete com mais folga.
//
async function callClaude(userMsg, { maxTokens = 3000, maxSearches = 3 } = {}) {
  const tools = [{ type: "web_search_20250305", name: "web_search", max_uses: maxSearches }];
  const messages = [{ role: "user", content: userMsg }];
  const pedacos = [];
  let stopReason = null;

  for (let volta = 1; volta <= 4; volta++) {
    const data = await pedirMensagem({ model: MODELO, max_tokens: maxTokens,
                                       system: SYS, messages, tools });
    stopReason = data.stop_reason || null;

    const blocos = Array.isArray(data.content) ? data.content : [];
    const texto = blocos.filter((b) => b.type === "text").map((b) => b.text).join("");
    if (texto) pedacos.push(texto);

    if (stopReason === "pause_turn" && blocos.length) {
      // Devolve a mensagem do assistente exatamente como veio e continua o turno.
      messages.push({ role: "assistant", content: blocos });
      console.log(`    (busca longa — continuando, volta ${volta + 1})`);
      continue;
    }
    break;
  }

  return { texto: pedacos.join("").trim(), stopReason };
}

// Faz uma requisicao ao endpoint de mensagens e traduz os erros de HTTP.
async function pedirMensagem(body) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const txt = await res.text();
    let msg = txt;
    try {
      const j = JSON.parse(txt);
      msg = j?.error?.message || txt;
    } catch {}

    if (res.status === 401) {
      fatal("A API da Anthropic recusou a chave (HTTP 401).", msg,
        "A chave foi revogada ou esta incorreta.\n" +
        "Gere uma nova em console.anthropic.com > API Keys > Create Key\n" +
        "e atualize o segredo ANTHROPIC_API_KEY.");
    }
    if (res.status === 400 && /credit balance/i.test(msg)) {
      fatal("Creditos insuficientes na conta Anthropic.", msg,
        "Adicione creditos em console.anthropic.com > Billing > Add Credits.");
    }
    if (res.status === 429) {
      fatal("Limite de requisicoes atingido (HTTP 429).", msg,
        "Aguarde alguns minutos e rode o workflow novamente.");
    }
    throw new Error(`HTTP ${res.status} — ${msg.slice(0, 500)}`);
  }

  return res.json();
}

// ─── Parsing tolerante ────────────────────────────────────────────────
function parseJSON(text) {
  if (!text) return null;
  let t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  try { return JSON.parse(t); } catch {}
  const start = t.indexOf("{");
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < t.length; i++) {
    const ch = t[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
    } else {
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(t.slice(start, i + 1)); } catch { return null; }
        }
      }
    }
  }
  return null;
}

function clean(s) {
  return String(s || "")
    .replace(/<cite[^>]*>([\s\S]*?)<\/cite>/gi, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/`{1,3}/g, "")
    .replace(/\[\d+\]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// Evita repetir manchetes. Com a rotação por dia, só interessam as edições
// anteriores DO MESMO TEMA — as dos outros dias falam de outro assunto.
function titulosAnteriores(themeId) {
  const titulos = [];
  try {
    if (!existsSync("edicoes")) return [];
    const arquivos = readdirSync("edicoes")
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
      .sort()
      .reverse()
      .slice(0, 12); // ~3 semanas de histórico

    for (const f of arquivos) {
      try {
        const b = JSON.parse(readFileSync(`edicoes/${f}`, "utf-8"));
        for (const ed of b.editorias || []) {
          if (ed.themeId !== themeId) continue;
          for (const it of ed.itens || []) {
            if (it.title) titulos.push(it.title);
          }
        }
      } catch {}
      if (titulos.length >= 12) break;
    }
  } catch {}
  return titulos.slice(0, 12);
}

// ─── Montagem da edição ───────────────────────────────────────────────
// Chamada minima (sem busca web) para validar autenticacao e creditos
// antes de gastar uma consulta completa.
async function preflight() {
  console.log("Verificando acesso a API...");
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: MODELO,
      max_tokens: 8,
      messages: [{ role: "user", content: "ok" }],
    }),
  });

  if (!res.ok) {
    const txt = await res.text();
    let msg = txt;
    try { msg = JSON.parse(txt)?.error?.message || txt; } catch {}

    if (res.status === 401) {
      fatal("A API recusou a chave (HTTP 401).", msg,
        "Gere uma chave nova em console.anthropic.com > API Keys > Create Key\n" +
        "e atualize o segredo ANTHROPIC_API_KEY em Settings > Secrets and variables > Actions.");
    }
    if (/credit balance/i.test(msg)) {
      fatal("Creditos insuficientes na conta Anthropic.", msg,
        "Adicione creditos em console.anthropic.com > Billing > Add Credits (minimo US$ 5).");
    }
    if (res.status === 404 && /model/i.test(msg)) {
      fatal("O modelo '" + MODELO + "' nao existe mais ou nao esta disponivel.", msg,
        "A Anthropic aposenta modelos antigos periodicamente.\n" +
        "Abra platform.claude.com/docs/en/about-claude/model-deprecations,\n" +
        "veja qual modelo substitui o atual e troque a linha\n" +
        '  const MODELO = "' + MODELO + '";\n' +
        "no topo do arquivo scripts/gerar-briefing.mjs. E a unica linha a mudar.");
    }
    fatal("A API respondeu HTTP " + res.status + " na verificacao inicial.", msg,
      "Confira a chave e os creditos em console.anthropic.com.");
  }

  console.log("Acesso a API confirmado.\n");
}

async function main() {
  await preflight();

  const hoje = new Date();
  const iso = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(hoje);

  const dia = diaEscolhido(hoje);
  const pauta = AGENDA[dia];
  const NOMES = { 1: "segunda-feira", 2: "terça-feira", 3: "quarta-feira",
                  4: "quinta-feira", 5: "sexta-feira" };

  console.log(`\nPauta de ${NOMES[dia]}: ${pauta.foco}`);
  console.log(`Temas desta edição: ${pauta.temas.join(", ")}\n`);

  const editorias = [];
  const resumos = [];

  for (const temaId of pauta.temas) {
    const tema = TEMAS[temaId];
    if (!tema) { console.warn(`Tema desconhecido na agenda: ${temaId}`); continue; }

    console.log(`→ Gerando editoria: ${tema.label}`);
    try {
      const anteriores = titulosAnteriores(tema.id);
      const excl = anteriores.length
        ? `\n\nEVITE repetir estes títulos já publicados sobre este tema:\n${anteriores.map((t) => "- " + t).join("\n")}`
        : "";

      // Um tema por dia permite mais profundidade; dois temas dividem o orçamento.
      const sozinho = pauta.temas.length === 1;
      const nItens = sozinho ? 6 : 4;
      const nBuscas = sozinho ? 4 : 3;

      const msg =
        `Tema de risco: ${tema.label}\n` +
        `Consulta: novidades regulatórias e de mercado mais relevantes dos últimos 30 dias\n` +
        `Cubra estas tags (use o campo "tag" de cada item): ${tema.tags.join(", ")}\n` +
        (tema.fontes ? tema.fontes + "\n" : "") +
        excl +
        `\n\nUse no máximo ${nBuscas} buscas focadas e retorne ${nItens} itens. Body de 3 frases diretas.`;

      const orcamento = sozinho ? 6000 : 4500;

      let { texto: raw, stopReason } = await callClaude(msg, {
        maxTokens: orcamento,
        maxSearches: nBuscas,
      });
      let parsed = parseJSON(raw);

      // JSON cortado por falta de tokens: repete uma vez com o dobro do
      // orcamento antes de desistir do tema.
      if (!parsed?.items?.length && stopReason === "max_tokens") {
        console.warn(`  ⚠ ${tema.label}: resposta cortada no limite de tokens. Repetindo com o dobro.`);
        ({ texto: raw, stopReason } = await callClaude(msg, {
          maxTokens: orcamento * 2,
          maxSearches: nBuscas,
        }));
        parsed = parseJSON(raw);
      }

      if (!parsed?.items?.length) {
        console.warn(`  ⚠ ${tema.label}: a resposta nao veio no formato JSON esperado.`);
        console.warn(`    Motivo da parada: ${stopReason || "nao informado"}`);
        console.warn(`    Tamanho recebido: ${String(raw).length} caracteres.`);
        console.warn(`    Primeiros 400 caracteres recebidos:`);
        console.warn(`    ${String(raw).slice(0, 400).replace(/\n/g, "\n    ")}`);
        console.warn(`    Ultimos 200 caracteres recebidos:`);
        console.warn(`    ${String(raw).slice(-200).replace(/\n/g, "\n    ")}`);
        continue;
      }

      const itens = parsed.items.map((i) => ({
        title: clean(i.title),
        body: clean(i.body),
        source: i.source || "",
        sourceCode: i.sourceCode || "",
        tag: i.tag || "",
        themeId: tema.id,
        date: i.date || "",
        relevance: i.relevance || "alto",
        confidence: i.confidence || "médio",
        normRef: i.normRef || "",
        metric: i.metric || "",
        url: i.url || "",
      })).filter((i) => i.title && i.body);

      if (itens.length) {
        editorias.push({ themeId: tema.id, titulo: tema.label, itens });
        if (parsed.summary) resumos.push(clean(parsed.summary));
      }
      console.log(`  ✓ ${itens.length} itens`);
    } catch (err) {
      console.error(`  ✗ ${tema.label}: ${err.message}`);
    }
  }

  if (!editorias.length) {
    fatal(
      "Nenhuma editoria foi gerada.",
      "A API respondeu, mas nenhum tema produziu itens utilizaveis.\n" +
      "As mensagens de cada tema estao logo acima neste log.\n" +
      "O briefing.json anterior foi preservado — nada foi sobrescrito.",
      "Normalmente e uma resposta fora do formato. Rode o workflow de novo:\n" +
      "Actions > Briefing diario Risk Intel > Run workflow."
    );
  }

  const briefing = {
    data: iso,
    edicao: pauta.foco,
    foco: pauta.foco,
    gerado: new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Sao_Paulo",
      day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
    }).format(hoje),
    manchete: resumos.join(" "),
    editorias,
  };

  writeFileSync("briefing.json", JSON.stringify(briefing, null, 2), "utf-8");
  writeFileSync("briefing.html", montarEmail(briefing), "utf-8");

  // Arquivo permanente desta edição + índice navegável
  mkdirSync("edicoes", { recursive: true });
  writeFileSync(`edicoes/${iso}.json`, JSON.stringify(briefing, null, 2), "utf-8");
  atualizarIndice(briefing);

  console.log(`\nFoco: ${pauta.foco}`);
  const total = editorias.reduce((a, e) => a + e.itens.length, 0);
  console.log(`\n✓ Edição de ${iso}: ${editorias.length} editorias, ${total} itens.`);
}

// ─── Índice das edições (usado pela página edicao.html) ───────────────
function atualizarIndice(briefing) {
  let lista = [];

  // Parte do índice existente, se houver
  try {
    if (existsSync("edicoes/index.json")) {
      const prev = JSON.parse(readFileSync("edicoes/index.json", "utf-8"));
      if (Array.isArray(prev.edicoes)) lista = prev.edicoes;
    }
  } catch {}

  // Reconcilia com os arquivos realmente presentes na pasta
  try {
    const arquivos = readdirSync("edicoes")
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
      .map((f) => f.replace(/\.json$/, ""));
    for (const data of arquivos) {
      if (lista.some((e) => e.data === data)) continue;
      try {
        const b = JSON.parse(readFileSync(`edicoes/${data}.json`, "utf-8"));
        lista.push(resumoDaEdicao(b));
      } catch {}
    }
  } catch {}

  // Entrada desta edição substitui qualquer versão anterior da mesma data
  lista = lista.filter((e) => e.data !== briefing.data);
  lista.push(resumoDaEdicao(briefing));

  lista.sort((a, b) => (a.data < b.data ? 1 : a.data > b.data ? -1 : 0));
  lista = lista.slice(0, 100);

  writeFileSync(
    "edicoes/index.json",
    JSON.stringify({ atualizado: briefing.gerado, edicoes: lista }, null, 2),
    "utf-8"
  );
  console.log(`Índice atualizado: ${lista.length} edição(ões) arquivada(s).`);
}

function resumoDaEdicao(b) {
  const editorias = b.editorias || [];
  return {
    data: b.data,
    foco: b.foco || b.edicao || "",
    manchete: (b.manchete || "").slice(0, 220),
    editorias: editorias.length,
    itens: editorias.reduce((a, e) => a + (e.itens || []).length, 0),
    temas: editorias.map((e) => e.titulo),
  };
}

// ─── Corpo do e-mail ──────────────────────────────────────────────────
function esc(s) {
  return String(s || "").replace(/[&<>"]/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

function montarEmail(b) {
  const MESES = ["janeiro","fevereiro","março","abril","maio","junho",
                 "julho","agosto","setembro","outubro","novembro","dezembro"];
  const d = new Date(b.data + "T12:00:00");
  const dataLonga = `${d.getDate()} de ${MESES[d.getMonth()]} de ${d.getFullYear()}`;
  const cor = { modelo:"#34c759", ia:"#ff9500", credito:"#30b0c7",
                mercado:"#007aff", liquidez:"#5ac8fa", climatico:"#689f38",
                operacional:"#af52de", terceiros:"#ff2d55" };

  const corpo = b.editorias.map((ed) => {
    const accent = cor[ed.themeId] || "#0071e3";
    const artigos = ed.itens.map((i) => `
      <tr><td style="padding:16px 0;border-bottom:1px solid #e5e5ea">
        ${i.tag ? `<div style="font-size:10px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${accent};margin-bottom:6px">${esc(i.tag)}</div>` : ""}
        <div style="font-family:Georgia,serif;font-size:17px;font-weight:600;line-height:1.35;color:#1d1d1f;margin-bottom:7px">${esc(i.title)}</div>
        <div style="font-size:14px;line-height:1.65;color:#48484a;margin-bottom:9px">${esc(i.body)}</div>
        <div style="font-size:11px;color:#8e8e93">
          ${i.source ? `<strong style="color:${accent};text-transform:uppercase;letter-spacing:.5px">${esc(i.source)}</strong>` : ""}
          ${i.date ? ` &middot; ${esc(i.date)}` : ""}
          ${i.normRef ? ` &middot; ${esc(i.normRef)}` : ""}
          ${i.metric ? ` &middot; ${esc(i.metric)}` : ""}
        </div>
        ${i.url ? `<div style="margin-top:7px"><a href="${esc(i.url)}" style="font-size:12px;color:${accent};text-decoration:none">Ver documento &rarr;</a></div>` : ""}
      </td></tr>`).join("");

    return `
      <tr><td style="padding-top:26px">
        <div style="border-bottom:2px solid #1d1d1f;padding-bottom:7px;margin-bottom:4px">
          <span style="font-size:12px;font-weight:800;letter-spacing:1.3px;text-transform:uppercase;color:#1d1d1f">${esc(ed.titulo)}</span>
        </div>
        <table width="100%" cellpadding="0" cellspacing="0">${artigos}</table>
      </td></tr>`;
  }).join("");

  return `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Risk Intel — ${esc(dataLonga)}</title></head>
<body style="margin:0;padding:0;background:#f5f5f7">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f7;padding:24px 0">
<tr><td align="center">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fff;border-radius:12px;padding:28px 26px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">

  <tr><td style="border-bottom:2.5px solid #1d1d1f;padding-bottom:14px">
    <div style="font-size:10px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;color:#8e8e93;padding-bottom:8px;border-bottom:1px solid #e5e5ea;margin-bottom:10px">${esc(dataLonga)}</div>
    ${b.foco ? `<div style="font-size:11px;font-weight:800;letter-spacing:1.2px;text-transform:uppercase;color:#0071e3;text-align:center;margin-bottom:6px">${esc(b.foco)}</div>` : ""}
    <div style="font-family:Georgia,serif;font-size:32px;font-weight:700;letter-spacing:-.5px;color:#1d1d1f;text-align:center">Risk Intel</div>
    <div style="font-family:Georgia,serif;font-style:italic;font-size:13px;color:#8e8e93;text-align:center;margin-top:5px">Inteligência regulatória para gestão de riscos financeiros</div>
  </td></tr>

  ${b.manchete ? `<tr><td style="padding-top:20px">
    <div style="border-left:3px solid #0071e3;padding-left:15px">
      <div style="font-size:9px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;color:#0071e3;margin-bottom:7px">Panorama do dia</div>
      <div style="font-family:Georgia,serif;font-size:17px;line-height:1.5;color:#1d1d1f">${esc(b.manchete)}</div>
    </div>
  </td></tr>` : ""}

  <tr><td style="padding-top:22px">
    <table cellpadding="0" cellspacing="0" width="100%"><tr>
      <td align="center" bgcolor="#0071e3" style="border-radius:10px">
        <a href="${BASE_URL}/edicao.html?d=${esc(b.data)}"
           style="display:block;padding:14px 20px;font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
          Abrir versão interativa &rarr;
        </a>
      </td>
    </tr></table>
    <div style="text-align:center;font-size:11px;color:#8e8e93;margin-top:8px;line-height:1.5">
      Filtre por tema e tag, pesquise e navegue pelas edições anteriores.
    </div>
  </td></tr>

  ${corpo}

  <tr><td style="border-top:2.5px solid #1d1d1f;padding-top:14px;margin-top:10px">
    <div style="font-size:11px;color:#8e8e93">
      Gerado automaticamente em ${esc(b.gerado)} &middot;
      <a href="${BASE_URL}/edicao.html" style="color:#0071e3;text-decoration:none">Versão interativa</a> &middot;
      <a href="${BASE_URL}/" style="color:#0071e3;text-decoration:none">Abrir o app</a>
    </div>
  </td></tr>

</table>
</td></tr></table>
</body></html>`;
}

main().catch((err) => {
  fatal("Falha inesperada durante a geracao.", String(err && err.stack || err),
    "Copie a mensagem acima e envie para analise.");
});
