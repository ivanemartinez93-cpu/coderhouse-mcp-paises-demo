import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { z } from "zod";
import { QuestionSchema, createGeminiGenerator, runAgent } from "./gemini.js";

const token = process.env.HOST_ACCESS_TOKEN?.trim() || "";
if (token.length < 32) throw new Error("Configurá HOST_ACCESS_TOKEN con al menos 32 caracteres.");
const expectedAuthorization = Buffer.from("Bearer " + token, "utf8");
const generate = createGeminiGenerator();
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST?.trim() || "127.0.0.1";
const startedAt = new Date().toISOString();
const dataMode = process.env.COUNTRY_DATA_MODE?.trim() || "live";
const MAX_BODY_BYTES = 4096;
const Query = z.strictObject({ question: QuestionSchema });
let busy = false;

if (!["live", "worldbank", "fixture"].includes(dataMode)) {
  throw new Error("COUNTRY_DATA_MODE debe ser live, worldbank o fixture.");
}
if (dataMode === "live" && !process.env.REST_COUNTRIES_API_KEY?.trim()) {
  throw new Error("Configurá REST_COUNTRIES_API_KEY para COUNTRY_DATA_MODE=live.");
}

const sources: Record<string, string> = {
  live: "REST Countries v5",
  worldbank: "Banco Mundial v2",
  fixture: "Datos de muestra"
};

function statusPage(response: ServerResponse) {
  response.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"
  });
  response.end(`<!doctype html>
<html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agente de países con MCP y Gemini</title>
<style>body{background:#f2f6f5;color:#172e29;font:17px/1.5 system-ui;margin:0}
main{max-width:650px;margin:8vh auto;padding:30px 36px;background:white;border:1px solid #cfdfda;border-radius:12px}
h1{font-size:30px;line-height:1.2;margin-top:0}dt{font-weight:650;margin-top:12px}
dd{margin-left:0}a{color:#075e51}code{font-size:.94em}</style>
<main><h1>Agente de países con MCP y Gemini</h1>
<dl><dt>Estado del host</dt><dd>Escuchando</dd>
<dt>Inicio del proceso en UTC</dt><dd><time datetime="${startedAt}">${startedAt}</time></dd>
<dt>Fuente de datos seleccionada</dt><dd>${sources[dataMode]}</dd>
<dt>Países disponibles</dt><dd>Argentina, Canadá y Japón</dd></dl>
<p><a href="/healthz">Consultar estado HTTP del host</a></p>
<p><code>POST /query</code> requiere un token.</p></main></html>`);
}

function reply(response: ServerResponse, status: number, data: object) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(data));
}

function isAuthorized(request: IncomingMessage) {
  const provided = Buffer.from(request.headers.authorization || "", "utf8");
  return provided.length === expectedAuthorization.length
    && timingSafeEqual(provided, expectedAuthorization);
}

async function handle(request: IncomingMessage, response: ServerResponse) {
  if (request.method === "GET" && request.url === "/") {
    statusPage(response);
    return;
  }
  if (request.method === "GET" && request.url === "/healthz") {
    reply(response, 200, { status: "listening" });
    return;
  }
  if (request.method !== "POST" || request.url !== "/query") {
    reply(response, 404, { error: "Ruta desconocida." });
    return;
  }
  if (!isAuthorized(request)) {
    reply(response, 401, { error: "Falta autorización." });
    return;
  }
  if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
    reply(response, 415, { error: "Enviá application/json." });
    return;
  }
  if (busy) {
    reply(response, 503, { error: "Ya hay una consulta en curso." });
    return;
  }

  busy = true;
  try {
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const raw of request.iterator({ destroyOnReturn: false })) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      length += chunk.length;
      if (length > MAX_BODY_BYTES) {
        response.setHeader("Connection", "close");
        reply(response, 413, { error: "La consulta excede el tamaño permitido." });
        request.resume();
        return;
      }
      chunks.push(chunk);
    }

    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      reply(response, 400, { error: "El cuerpo no es un JSON válido." });
      return;
    }
    const query = Query.safeParse(body);
    if (!query.success) {
      reply(response, 400, { error: "Enviá question con entre 1 y 500 caracteres." });
      return;
    }
    reply(response, 200, await runAgent(query.data.question, { generate }));
  } catch {
    console.error("[host] No se completó una consulta.");
    if (!response.headersSent) reply(response, 502, { error: "No se pudo completar la consulta." });
  } finally {
    busy = false;
  }
}

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT debe ser un puerto TCP válido.");
}

createServer({ requestTimeout: 10_000, headersTimeout: 5_000, connectionsCheckingInterval: 1_000 }, (request, response) => {
  void handle(request, response);
}).listen(port, host, () => console.error(
  `[host] ${startedAt} escuchando en ${host}:${port} | países=${dataMode} | consultas autenticadas`
));
