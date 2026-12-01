import { GenerateContentResponse, type GenerateContentParameters } from "@google/genai";
import { z } from "zod";

const MAX_RESPONSE_BYTES = 256 * 1024;
const RELAY_TIMEOUT_MS = 25_000;
const LOOPBACK = new Set(["127.0.0.1", "[::1]"]);

const Part = z.object({
  text: z.string().optional(),
  thought: z.boolean().optional(),
  thoughtSignature: z.string().optional(),
  functionCall: z.object({
    name: z.string().min(1),
    id: z.string().optional(),
    args: z.record(z.string(), z.unknown()).optional()
  }).passthrough().optional()
}).passthrough().refine(part => part.text !== undefined ||
  part.thoughtSignature !== undefined || part.functionCall !== undefined);

const Reply = z.object({
  candidates: z.array(z.object({
    content: z.object({ role: z.literal("model"), parts: z.array(Part) }).passthrough().optional(),
    finishReason: z.string().optional()
  }).passthrough().refine(candidate => candidate.content !== undefined ||
    candidate.finishReason !== undefined)).max(1).optional(),
  promptFeedback: z.object({ blockReason: z.string().min(1) }).passthrough().optional(),
  modelVersion: z.string().optional()
}).refine(reply => Boolean(reply.candidates?.length || reply.promptFeedback));

function relayEndpoint(value: string) {
  const address = URL.parse(value);
  if (!address || address.protocol !== "http:" || !LOOPBACK.has(address.hostname) ||
      address.username || address.password || address.search || address.hash ||
      !(address.pathname === "/generateContent" || /^\/webhook\/[a-zA-Z0-9/_-]+$/.test(address.pathname))) {
    throw new Error("GEMINI_RELAY_URL debe apuntar al relay o a un webhook HTTP en loopback.");
  }
  return address;
}

async function readReply(response: Response, token: string) {
  if (!response.body) throw new Error("empty");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let raw = "";
  let bytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error("oversize");
      raw += decoder.decode(value, { stream: true });
    }
    raw += decoder.decode();
    if (raw.includes(token)) throw new Error("credential");
    return Reply.parse(JSON.parse(raw));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createLoopbackGeminiGenerator(url: string, token: string) {
  const endpoint = relayEndpoint(url);
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
    throw new Error("GEMINI_RELAY_TOKEN debe ser un valor aleatorio de al menos 32 caracteres.");
  }

  return async (request: GenerateContentParameters): Promise<GenerateContentResponse> => {
    const { config, contents } = request;
    if (!Array.isArray(contents) || typeof config?.systemInstruction !== "string") {
      throw new Error("El asistente no pudo preparar la consulta de Gemini.");
    }
    const payload = {
      contents,
      systemInstruction: { parts: [{ text: config.systemInstruction }] },
      tools: config.tools,
      toolConfig: { functionCallingConfig: { mode: "AUTO" } },
      generationConfig: { maxOutputTokens: config.maxOutputTokens }
    };

    let response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json", "Accept": "application/json" },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.timeout(RELAY_TIMEOUT_MS)
      });
    } catch {
      throw new Error("El relay de Gemini no completó la consulta.");
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error("El relay de Gemini no completó la consulta.");
    }
    if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get("Content-Type") ?? "")) {
      await response.body?.cancel().catch(() => {});
      throw new Error("El relay de Gemini devolvió una respuesta inválida.");
    }
    try {
      const result = await readReply(response, token);
      return Object.assign(new GenerateContentResponse(), result);
    } catch {
      throw new Error("El relay de Gemini devolvió una respuesta inválida.");
    }
  };
}
