import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { callCountryTool, connectCountryMcp, discoverCountryTools } from "../../dist/mcp-client.js";

const LIMITS = {
  duration: 5 * 60_000,
  poll: 800,
  connectivity: 8_000,
  relay: 25_000,
  jobs: 64 * 1024,
  relayInput: 48 * 1024,
  relayOutput: 128 * 1024
};
const COUNTRY_TOOL = "get_country_info";
const OPERATION_BUDGET = { list_tools: 2, call_tool: 10, generate: 10 };
const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
const JOB_ID = /^[A-Za-z0-9_-]{1,96}$/;

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const hasOnly = (value, keys) => isRecord(value) && Object.keys(value).every(key => keys.includes(key));

function urlFromEnv(value) {
  try { return new URL(value); } catch { return null; }
}

function readConfiguration(env) {
  const site = urlFromEnv(env.SITES_DEMO_URL);
  if (!site || site.protocol !== "https:" || site.pathname !== "/" ||
      site.username || site.password || site.search || site.hash) {
    throw new Error("SITES_DEMO_URL debe ser un origen HTTPS, sin ruta, credenciales ni parámetros.");
  }
  const relay = urlFromEnv(env.GEMINI_RELAY_URL);
  if (!relay || relay.protocol !== "http:" ||
      !["127.0.0.1", "[::1]"].includes(relay.hostname) ||
      relay.username || relay.password || relay.search || relay.hash ||
      !(relay.pathname === "/generateContent" || /^\/webhook\/[\w/-]+$/.test(relay.pathname))) {
    throw new Error("GEMINI_RELAY_URL debe ser un endpoint HTTP habilitado en loopback.");
  }
  if (!TOKEN.test(env.SITES_DEMO_TOKEN ?? "") || !TOKEN.test(env.GEMINI_RELAY_TOKEN ?? "") ||
      env.SITES_DEMO_TOKEN === env.GEMINI_RELAY_TOKEN) {
    throw new Error("Configurá dos tokens independientes, aleatorios y de 32 a 128 caracteres.");
  }
  const serviceToken = env.SITES_SERVICE_TOKEN || undefined;
  if (serviceToken && (!/^[\x21-\x7e]{16,4096}$/.test(serviceToken) ||
      [env.SITES_DEMO_TOKEN, env.GEMINI_RELAY_TOKEN].includes(serviceToken))) {
    throw new Error("SITES_SERVICE_TOKEN debe ser una credencial de servicio independiente.");
  }
  return { site, relay, siteToken: env.SITES_DEMO_TOKEN, relayToken: env.GEMINI_RELAY_TOKEN, serviceToken };
}

async function readJson(response, byteLimit, secrets) {
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "") ||
      !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Respuesta fuera del contrato JSON.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let raw = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > byteLimit) throw new Error("Respuesta por encima del límite.");
      raw += decoder.decode(value, { stream: true });
    }
    raw += decoder.decode();
    if (secrets.some(secret => raw.includes(secret))) throw new Error("Respuesta retenida.");
    return JSON.parse(raw);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function validateGeminiPayload(payload) {
  if (!hasOnly(payload, ["contents", "systemInstruction", "tools", "toolConfig", "generationConfig"]) ||
      !Array.isArray(payload.contents) || payload.contents.length < 1 || payload.contents.length > 11 ||
      !hasOnly(payload.systemInstruction, ["parts", "role"]) ||
      !Array.isArray(payload.systemInstruction.parts) || payload.systemInstruction.parts.length < 1 ||
      payload.systemInstruction.parts.length > 4 ||
      !payload.systemInstruction.parts.every(part =>
        hasOnly(part, ["text"]) && typeof part.text === "string" && part.text.length <= 4096
      )) return false;

  const validPart = part => {
    if (!hasOnly(part, ["text", "functionCall", "functionResponse", "thought", "thoughtSignature"]) ||
        Object.keys(part).length === 0) return false;
    if ("text" in part && (typeof part.text !== "string" || part.text.length > 8192)) return false;
    if ("thought" in part && typeof part.thought !== "boolean") return false;
    if ("thoughtSignature" in part && (typeof part.thoughtSignature !== "string" ||
        part.thoughtSignature.length > 16384)) return false;
    return ["functionCall", "functionResponse"].every(key =>
      !(key in part) || (isRecord(part[key]) && part[key].name === COUNTRY_TOOL)
    );
  };
  if (!payload.contents.every(message =>
    hasOnly(message, ["role", "parts"]) && ["user", "model"].includes(message.role) &&
    Array.isArray(message.parts) && message.parts.length >= 1 && message.parts.length <= 10 &&
    message.parts.every(validPart)
  )) return false;

  const tools = payload.tools ?? [];
  if (!Array.isArray(tools) || tools.length > 1 || !tools.every(entry =>
    hasOnly(entry, ["functionDeclarations"]) && Array.isArray(entry.functionDeclarations) &&
    entry.functionDeclarations.length === 1 &&
    entry.functionDeclarations[0]?.name === COUNTRY_TOOL
  )) return false;

  const toolConfig = payload.toolConfig ?? {};
  if (!hasOnly(toolConfig, ["functionCallingConfig"])) return false;
  const calling = toolConfig.functionCallingConfig ?? {};
  if (!hasOnly(calling, ["mode", "allowedFunctionNames"]) ||
      (calling.mode !== undefined && !["AUTO", "NONE"].includes(calling.mode)) ||
      (calling.allowedFunctionNames !== undefined &&
        (!Array.isArray(calling.allowedFunctionNames) || calling.allowedFunctionNames.length !== 1 ||
         calling.allowedFunctionNames[0] !== COUNTRY_TOOL))) return false;

  const generation = payload.generationConfig ?? {};
  const max = generation.maxOutputTokens ?? 2048;
  return hasOnly(generation, ["maxOutputTokens", "candidateCount", "temperature",
    "responseMimeType", "responseSchema", "responseJsonSchema", "thinkingConfig"]) &&
    Number.isInteger(max) && max >= 1 && max <= 2048 &&
    (generation.candidateCount ?? 1) === 1 &&
    Buffer.byteLength(JSON.stringify(payload), "utf8") <= LIMITS.relayInput;
}

function request(client, target, token, { method, payload, signal, timeout, siteServiceToken }) {
  // Los dos orígenes son fijos y los redirects nunca llevan el bearer a otro origen.
  return client(target, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      Accept: "application/json",
      ...(siteServiceToken ? { "OAI-Sites-Authorization": "Bearer " + siteServiceToken } : {}),
      ...(payload === undefined ? {} : { "Content-Type": "application/json" })
    },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)])
  });
}

function authenticated(response) {
  if (response.status === 401 || response.status === 403) {
    throw new Error("Sites rechazó la autenticación del runner.");
  }
}

async function deliver(fetchFn, url, config, payload, signal) {
  // Un fallo de la red sólo reintenta el acuse con el mismo ID.
  // Una operación Gemini ejecutada no se vuelve a ejecutar en este camino.
  for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
    const receipt = await request(fetchFn, url, config.siteToken, {
      method: "POST", payload, signal, timeout: LIMITS.connectivity,
      siteServiceToken: config.serviceToken
    }).catch(() => null);
    if (receipt) {
      await receipt.body?.cancel().catch(() => {});
      authenticated(receipt);
      if ([204, 404, 409].includes(receipt.status)) return receipt.status;
      if (receipt.status < 500) throw new Error("Sites rechazó el formato del resultado.");
    }
    if (attempt === 0) await wait(250, undefined, { signal });
  }
  return null;
}

function validateJob(job) {
  return hasOnly(job, ["id", "op", "payload"]) && typeof job.id === "string" &&
    JOB_ID.test(job.id) && typeof job.op === "string";
}

export async function runSitesRunner(env, options = {}) {
  const config = readConfiguration(env);
  const fetchFn = options.fetchFn ?? fetch;
  const signal = AbortSignal.any([
    options.signal ?? new AbortController().signal,
    AbortSignal.timeout(LIMITS.duration)
  ]);
  const secrets = [config.siteToken, config.relayToken, config.serviceToken].filter(Boolean);
  const results = new Map();
  const counters = { list_tools: 0, call_tool: 0, generate: 0 };
  const queueUrl = new URL("/api/bridge/next", config.site);
  const resultsUrl = new URL("/api/bridge/result", config.site);
  const mcp = await connectCountryMcp("worldbank");
  let closing;
  const close = () => (closing ??= mcp.close().catch(() => {}));
  const onStop = () => void close();
  signal.addEventListener("abort", onStop, { once: true });
  let finishedDemos = 0;
  let ranOutOfIds = false;

  async function execute(job) {
    if (!Object.hasOwn(counters, job.op)) throw new Error("not-allowed");
    if (counters[job.op] >= OPERATION_BUDGET[job.op]) throw new Error("operation-limit");
    if (job.op === "list_tools") {
      if (!hasOnly(job.payload, [])) throw new Error("bad-payload");
      counters.list_tools += 1;
      return discoverCountryTools(mcp);
    }
    if (job.op === "call_tool") {
      if (!hasOnly(job.payload, ["name", "args"]) || job.payload.name !== COUNTRY_TOOL ||
          !hasOnly(job.payload.args, ["country"]) ||
          !["argentina", "canada"].includes(job.payload.args.country)) throw new Error("bad-payload");
      counters.call_tool += 1;
      return callCountryTool(mcp, job.payload.name, job.payload.args);
    }

    if (!validateGeminiPayload(job.payload)) throw new Error("bad-payload");
    counters.generate += 1;
    const reply = await request(fetchFn, config.relay, config.relayToken, {
      method: "POST", payload: job.payload, signal, timeout: LIMITS.relay
    });
    if (!reply.ok) {
      await reply.body?.cancel().catch(() => {});
      throw new Error("relay-error");
    }
    const document = await readJson(reply, LIMITS.relayOutput, secrets);
    if (!isRecord(document) ||
        !(Array.isArray(document.candidates) && document.candidates.length === 1 ||
          isRecord(document.promptFeedback))) throw new Error("relay-error");
    return document;
  }

  try {
    while (!signal.aborted && finishedDemos < 2) {
      const pending = await request(fetchFn, queueUrl, config.siteToken, {
        method: "GET", signal, timeout: LIMITS.connectivity,
        siteServiceToken: config.serviceToken
      }).catch(() => null);
      if (!pending) {
        await wait(LIMITS.poll, undefined, { signal });
        continue;
      }
      authenticated(pending);
      const completedHeader = pending.headers.get("x-demo-completed");
      if (completedHeader !== null && /^\d+$/.test(completedHeader)) {
        finishedDemos = Math.max(finishedDemos, Number(completedHeader));
      }
      if (finishedDemos >= 2 || pending.status === 204 || pending.status >= 500) {
        await pending.body?.cancel().catch(() => {});
        if (finishedDemos < 2) await wait(LIMITS.poll, undefined, { signal });
        continue;
      }
      if (pending.status !== 200) {
        await pending.body?.cancel().catch(() => {});
        throw new Error("Sites respondió fuera del contrato de la cola.");
      }
      const job = await readJson(pending, LIMITS.jobs, secrets);
      if (!validateJob(job)) throw new Error("Sites devolvió un trabajo fuera del contrato.");
      if (results.size >= 24 && !results.has(job.id)) {
        ranOutOfIds = true;
        break;
      }
      let payload = results.get(job.id);
      if (!payload) {
        try {
          const result = await execute(job);
          // Nunca devolver credenciales al alojamiento, incluso si un relay las refleja.
          const serial = JSON.stringify(result);
          if (!serial || secrets.some(secret => serial.includes(secret))) throw new Error("secret");
          payload = { id: job.id, ok: true, result };
        } catch {
          payload = { id: job.id, ok: false, error: "La operación local no se completó." };
        }
        results.set(job.id, payload);
      }
      if (!signal.aborted) await deliver(fetchFn, resultsUrl, config, payload, signal);
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    signal.removeEventListener("abort", onStop);
    await close();
  }

  return {
    estado: "runner_cerrado",
    motivo: finishedDemos >= 2 ? "dos_demostraciones" : ranOutOfIds ? "limite_de_trabajos" :
      options.signal?.aborted ? "cancelado" : "ventana_expirada",
    demostraciones: finishedDemos,
    operaciones: counters
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  try {
    const result = await runSitesRunner(process.env, { signal: controller.signal });
    console.log(JSON.stringify(result));
  } catch {
    // No imprimir excepciones con encabezados, URL del relay, cuerpos ni variables.
    console.error("No se pudo iniciar o sostener el runner autenticado.");
    process.exitCode = 1;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}
