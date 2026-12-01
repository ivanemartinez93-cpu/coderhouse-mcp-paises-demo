const PRESETS = {
  compare: "Compará las capitales de Argentina y Canadá.",
  "off-topic": "¿Cómo se prepara una pizza?"
};
const COUNTRY_KEYS = ["argentina", "canada"];
const COUNTRY_TOOL = "get_country_info";
const BRIDGE_TIMEOUT_MS = 180_000;
const POLL_LIMIT = 3;
const POLL_INTERVAL_MS = 110;
const MAX_TURNS = 5;
const MAX_REQUEST_BYTES = 96 * 1024;
const ENCODER = new TextEncoder();

class WaitingForRunner extends Error {}
class RunError extends Error {}

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function failure(message = "No se completó la demostración.") {
  return new RunError(message);
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff" }
  });
}

async function authorized(request, expected) {
  if (!expected || !/^[A-Za-z0-9_-]{32,128}$/.test(expected)) return false;
  const offered = request.headers.get("Authorization")?.match(/^Bearer ([A-Za-z0-9_-]{32,128})$/)?.[1];
  if (!offered) return false;
  const [a, b] = await Promise.all([offered, expected].map(async value =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", ENCODER.encode(value)))));
  let different = 0;
  for (let i = 0; i < a.length; ++i) different |= a[i] ^ b[i];
  return different === 0;
}

async function readRequest(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("Content-Type") ?? "") || !request.body) {
    return null;
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let raw = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_REQUEST_BYTES) return null;
      raw += decoder.decode(value, { stream: true });
    }
    return asObject(JSON.parse(raw + decoder.decode()));
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function discoveredTool(data) {
  const list = Array.isArray(data) ? data : data?.tools;
  const tool = Array.isArray(list) ? list.find(item => item?.name === COUNTRY_TOOL) : null;
  const values = tool?.inputSchema?.properties?.country?.enum;
  if (tool?.inputSchema?.type !== "object" || !Array.isArray(values) ||
      !COUNTRY_KEYS.every(key => values.includes(key))) {
    throw failure("El servidor MCP no publicó el esquema esperado.");
  }
  return {
    name: tool.name,
    description: "Consulta capital, población y región en fuentes públicas.",
    parametersJsonSchema: {
      type: "object", properties: { country: { type: "string", enum: COUNTRY_KEYS } },
      required: ["country"], additionalProperties: false
    }
  };
}

function validArgs(value) {
  const args = asObject(value);
  if (!args || Object.keys(args).length !== 1 || !COUNTRY_KEYS.includes(args.country)) return null;
  return { country: args.country };
}

function countryFact(reply, country) {
  const data = asObject(reply?.data);
  if (reply?.ok !== true || !data || typeof data.name !== "string" ||
      data.name.toLowerCase() !== country || data.source !== "world-bank-v2" ||
      !/^[\p{L}][\p{L}\p{M} .'-]{0,79}$/u.test(data.capital ?? "") ||
      !/^[\p{L}][\p{L}\p{M} &().'-]{0,79}$/u.test(data.region ?? "") ||
      !Number.isSafeInteger(data.population) || data.population <= 0 ||
      !Number.isInteger(data.populationYear) || data.populationYear < 1900 || data.populationYear > 2100) {
    return null;
  }
  const { name, capital, region, population, populationYear, source } = data;
  return { name, capital, region, population, populationYear, source };
}

function modelReply(data) {
  const content = data?.candidates?.[0]?.content;
  if (content?.role !== "model" || !Array.isArray(content.parts) || content.parts.length > 12) {
    throw failure("Gemini no devolvió un mensaje compatible.");
  }
  const parts = content.parts.map(part => {
    if (!asObject(part)) throw failure("Gemini no devolvió un mensaje compatible.");
    const cleaned = {};
    if (typeof part.text === "string" && part.text.length <= 4096) cleaned.text = part.text;
    if (part.thought === true) cleaned.thought = true;
    if (typeof part.thoughtSignature === "string" &&
        /^[A-Za-z0-9+/_=-]{1,12288}$/.test(part.thoughtSignature)) {
      cleaned.thoughtSignature = part.thoughtSignature;
    }
    if (part.functionCall) {
      const call = part.functionCall;
      const args = validArgs(call.args);
      if (call.name !== COUNTRY_TOOL || !args) throw failure("Gemini solicitó una herramienta fuera del alcance.");
      cleaned.functionCall = {
        name: COUNTRY_TOOL, args,
        ...(typeof call.id === "string" && /^[A-Za-z0-9_.:-]{1,100}$/.test(call.id) ? { id: call.id } : {})
      };
    }
    return cleaned;
  });
  const model = typeof data.modelVersion === "string" && /^gemini-[a-zA-Z0-9.-]{2,70}$/.test(data.modelVersion)
    ? data.modelVersion : null;
  return { content: { role: "model", parts }, model };
}

function modelRequest(contents, prompt, tool, canCallTools) {
  return {
    contents,
    systemInstruction: { parts: [{ text: prompt }] },
    tools: tool ? [{ functionDeclarations: [tool] }] : [],
    toolConfig: { functionCallingConfig: { mode: canCallTools ? "AUTO" : "NONE" } },
    generationConfig: { maxOutputTokens: 2048 }
  };
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const checkedText = parts => parts.filter(part => !part.thought).map(part => part.text ?? "").join("").trim();

function modelObject(text) {
  const normalized = text.replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, "");
  try { return asObject(JSON.parse(normalized)); } catch { return null; }
}

async function executePreset(preset, invoke) {
  const question = PRESETS[preset];
  const contents = [{ role: "user", parts: [{ text: question }] }];
  if (preset === "off-topic") {
    const reply = modelReply(await invoke("generate", modelRequest(contents,
      "Solo respondés preguntas de geografía sobre Argentina y Canadá. Si la pregunta está fuera de alcance, respondé exactamente FUERA_DE_ALCANCE, sin comillas ni puntuación.",
      null, false)));
    if (reply.content.parts.some(part => part.functionCall) ||
        checkedText(reply.content.parts).toUpperCase() !== "FUERA_DE_ALCANCE") {
      throw failure("No se verificó la respuesta fuera de alcance.");
    }
    return { question, text: "Consulta fuera del alcance geográfico de esta demostración.",
      model: reply.model, turns: 1, toolCalls: 0, trace: [], evidence: [] };
  }

  const discovered = discoveredTool(await invoke("list_tools", {}));
  const evidence = new Map();
  const trace = [];
  const instructions = [
    "Consultá get_country_info para Argentina y Canadá antes de responder, una vez por país.",
    "Podés pedir los dos países en el mismo turno. Usá argentina y canada como valores de country.",
    'Después de recibir los dos resultados, respondé solo un objeto JSON con dos claves: "argentina" y "canada".',
    "Los dos valores de cadena deben copiar exactamente las capitales devueltas por la herramienta."
  ].join(" ");

  for (let turn = 1; turn <= MAX_TURNS; ++turn) {
    const reply = modelReply(await invoke("generate", modelRequest(contents, instructions, discovered,
      evidence.size < COUNTRY_KEYS.length)));
    const calls = reply.content.parts.filter(part => part.functionCall).map(part => part.functionCall);
    if (!calls.length) {
      const comparison = modelObject(checkedText(reply.content.parts));
      if (evidence.size === COUNTRY_KEYS.length && comparison && Object.keys(comparison).length === 2 &&
          COUNTRY_KEYS.every(key => comparison[key] === evidence.get(key).capital)) {
        const facts = COUNTRY_KEYS.map(key => evidence.get(key));
        return {
          question, text: "Argentina: " + comparison.argentina + ". Canadá: " + comparison.canada + ".",
          model: reply.model, turns: turn, toolCalls: trace.length, trace, evidence: facts
        };
      }
      contents.push(reply.content, { role: "user", parts: [{ text: evidence.size === COUNTRY_KEYS.length
        ? "Devolvé solo el JSON de capitales y copiá sus nombres exactos."
        : "Todavía faltan datos. Consultá la herramienta para los países pendientes." }] });
      continue;
    }

    if (calls.length > COUNTRY_KEYS.length - evidence.size || turn === MAX_TURNS) {
      throw failure("La demostración alcanzó su límite de llamadas.");
    }
    contents.push(reply.content);
    const parts = [];
    for (const call of calls) {
      const { country } = call.args;
      if (evidence.has(country)) throw failure("Gemini repitió una consulta ya validada.");
      const raw = await invoke("call_tool", { name: COUNTRY_TOOL, args: { country } });
      const fact = countryFact(raw, country);
      if (!fact) throw failure("La fuente pública no devolvió datos verificables.");
      evidence.set(country, fact);
      trace.push({ turn, tool: COUNTRY_TOOL, args: { country }, ok: true, source: fact.source });
      parts.push({ functionResponse: {
        name: COUNTRY_TOOL, ...(call.id ? { id: call.id } : {}), response: { output: fact }
      } });
    }
    contents.push({ role: "user", parts });
  }
  throw failure("Gemini no completó la comparación en cinco turnos.");
}

async function performRun(db, run) {
  let step = 0;
  const invoke = async (op, payload) => {
    if (Date.now() >= run.deadline_at) throw failure("La demostración venció.");
    const id = run.run_id + "-" + ++step;
    await db.prepare(
      "INSERT OR IGNORE INTO mcp_bridge_jobs(id,run_id,step,op,payload_json,status,created_at) " +
      "SELECT ?,?,?,?,?,'queued',? FROM mcp_demo_runs WHERE run_id=? AND status='running'"
    ).bind(id, run.run_id, step, op, JSON.stringify(payload), Date.now(), run.run_id).run();

    for (let attempt = 0; attempt < POLL_LIMIT; ++attempt) {
      const job = await db.prepare("SELECT status,result_json FROM mcp_bridge_jobs WHERE id=?").bind(id).first();
      if (job?.status === "done") return JSON.parse(job.result_json);
      if (job?.status === "failed") throw failure("El puente local no completó un paso.");
      if (attempt < POLL_LIMIT - 1) await pause(POLL_INTERVAL_MS);
    }
    throw new WaitingForRunner();
  };

  let status = "complete";
  let result;
  try {
    result = await executePreset(run.preset, invoke);
  } catch (error) {
    if (error instanceof WaitingForRunner) return;
    status = "failed";
    result = { question: PRESETS[run.preset], message: error instanceof RunError
      ? error.message : "No se completó la demostración." };
  }
  await db.batch([
    db.prepare("UPDATE mcp_demo_runs SET status=?,result_json=? WHERE run_id=? AND status='running'")
      .bind(status, JSON.stringify(result), run.run_id),
    db.prepare("DELETE FROM mcp_bridge_jobs WHERE run_id=?").bind(run.run_id)
  ]);
}

async function publicRuns(db) {
  const rows = (await db.prepare("SELECT preset,status,deadline_at,result_json FROM mcp_demo_runs").all()).results;
  const byPreset = new Map(rows.map(row => [row.preset, row]));
  return Object.entries(PRESETS).map(([preset, question]) => {
    const row = byPreset.get(preset);
    if (!row) return { preset, status: "pending", question };
    if (row.status === "running" && row.deadline_at < Date.now()) {
      return { preset, status: "failed", question, message: "La demostración venció." };
    }
    return { preset, status: row.status, question, ...(row.result_json ? JSON.parse(row.result_json) : {}) };
  });
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
}

function webPage(runs) {
  const states = { pending: "Pendiente", running: "En ejecución", complete: "Verificada", failed: "Incompleta" };
  const cards = runs.map(run => '<section><h2>' + escapeHtml(run.question) + '</h2><p class="status">' +
    escapeHtml(states[run.status]) + '</p><p>' + escapeHtml(run.text ?? run.message ?? "Resultado pendiente.") +
    '</p>' + (run.status === "complete" ? '<p>' + run.turns + ' turno(s) · ' + run.toolCalls +
    ' llamada(s) a MCP' + (run.model ? ' · ' + escapeHtml(run.model) : '') + '</p>' : '') + '</section>').join("");
  return "<!doctype html><html lang=\"es\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
    "<title>Demostración Gemini + MCP</title><style>body{background:#f1f5f7;color:#132d3a;font:16px/1.55 system-ui,sans-serif;margin:0}main{max-width:45rem;margin:3rem auto;padding:0 1.2rem}h1{line-height:1.14;margin:0}section{background:white;border:1px solid #ccdce3;padding:1.1rem 1.25rem;margin:1rem 0;border-radius:.55rem}h2{margin:0;font-size:1.22rem}.status{color:#175c52;font-weight:650}a{color:#135e72}</style>" +
    "</head><body><main><h1>Demostración Gemini + MCP</h1><p>Consultas prefijadas con datos públicos. El servicio alojado dirige los turnos y un proceso local ejecuta las operaciones permitidas.</p>" +
    cards + "<p><a href=\"/api/evidence\">Ver trazas y fuentes verificadas</a></p></main></body></html>";
}

async function startRun(db, preset, ctx) {
  const newId = crypto.randomUUID();
  const deadline = Date.now() + BRIDGE_TIMEOUT_MS;
  const run = await db.prepare(
    "INSERT INTO mcp_demo_runs(preset,run_id,status,deadline_at,result_json) VALUES (?,?,'running',?,NULL) " +
    "ON CONFLICT(preset) DO UPDATE SET run_id=excluded.run_id,status='running'," +
    "deadline_at=excluded.deadline_at,result_json=NULL WHERE mcp_demo_runs.status='failed' OR " +
    "(mcp_demo_runs.status='running' AND mcp_demo_runs.deadline_at<?) RETURNING preset,run_id,deadline_at"
  ).bind(preset, newId, deadline, Date.now()).first();
  if (run) {
    ctx.waitUntil(performRun(db, run).catch(() => {}));
    return json({ preset, status: "running" }, 202);
  }
  const current = (await publicRuns(db)).find(item => item.preset === preset);
  return json(current, current.status === "running" ? 202 : 200);
}

async function takeJob(db) {
  const job = await db.prepare(
    "UPDATE mcp_bridge_jobs SET status='leased' WHERE id = (" +
    "SELECT j.id FROM mcp_bridge_jobs j JOIN mcp_demo_runs r ON r.run_id=j.run_id " +
    "WHERE j.status='queued' AND r.status='running' AND r.deadline_at>? ORDER BY j.created_at,j.step LIMIT 1) " +
    "RETURNING id,op,payload_json"
  ).bind(Date.now()).first();
  const completed = await db.prepare("SELECT count(*) AS count FROM mcp_demo_runs WHERE status='complete'").first();
  const headers = { "X-Demo-Completed": String(completed.count) };
  if (!job) return new Response(null, { status: 204, headers });
  const response = json({ id: job.id, op: job.op, payload: JSON.parse(job.payload_json) });
  response.headers.set("X-Demo-Completed", headers["X-Demo-Completed"]);
  return response;
}

async function acceptResult(db, request, token, ctx) {
  const body = await readRequest(request);
  if (!body || typeof body.id !== "string" || !/^[0-9a-f-]{36}-\d{1,2}$/.test(body.id) ||
      typeof body.ok !== "boolean" || (body.ok && body.result === undefined)) {
    return json({ error: "Resultado inválido." }, 400);
  }
  const result = body.ok ? JSON.stringify(body.result) : null;
  if (result?.includes(token)) return json({ error: "Resultado inválido." }, 400);
  const row = await db.prepare(
    "UPDATE mcp_bridge_jobs SET status=?,result_json=? WHERE id=? AND status='leased' AND run_id IN " +
    "(SELECT run_id FROM mcp_demo_runs WHERE status='running' AND deadline_at>?) RETURNING run_id"
  ).bind(body.ok ? "done" : "failed", result, body.id, Date.now()).first();
  if (!row) return json({ error: "Trabajo vencido o confirmado." }, 409);
  const run = await db.prepare("SELECT preset,run_id,deadline_at FROM mcp_demo_runs WHERE run_id=? AND status='running'")
    .bind(row.run_id).first();
  if (run) ctx.waitUntil(performRun(db, run).catch(() => {}));
  return new Response(null, { status: 204 });
}

export default {
  async fetch(request, env, ctx) {
    try {
      const path = new URL(request.url).pathname;
      if (path === "/" && request.method === "GET") {
        return new Response(webPage(await publicRuns(env.DB)), {
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" }
        });
      }
      if (path === "/api/evidence" && request.method === "GET") {
        return json({ demonstrations: await publicRuns(env.DB) });
      }

      const preset = path.match(/^\/api\/run\/([a-z-]+)$/)?.[1];
      const start = preset && Object.hasOwn(PRESETS, preset) && request.method === "POST";
      const next = path === "/api/bridge/next" && request.method === "GET";
      const result = path === "/api/bridge/result" && request.method === "POST";
      if (!start && !next && !result) return json({ error: "Ruta no encontrada." }, 404);
      if (!await authorized(request, env.SITES_DEMO_TOKEN)) return json({ error: "Acceso requerido." }, 401);
      if (start) return startRun(env.DB, preset, ctx);
      if (next) return takeJob(env.DB);
      return acceptResult(env.DB, request, env.SITES_DEMO_TOKEN, ctx);
    } catch {
      return json({ error: "Demostración temporalmente no disponible." }, 503);
    }
  }
};
