import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type GenerateContentParameters } from "@google/genai";
import { createLoopbackGeminiGenerator } from "./gemini-relay.js";
import { runAgent } from "./gemini.js";

const token = randomBytes(24).toString("hex");
const injected = "PRIVATE_ERROR_TEXT_" + randomBytes(8).toString("hex");
const call = {
  thoughtSignature: "Zm9yLXJlbGF5LXRlc3Q=",
  functionCall: { id: "fixture-call-1", name: "get_country_info", args: { country: "canada" } }
};
const bodyOf = (parts: object[]) => ({
  candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
  modelVersion: "gemini-fixture"
});

let dispatches = 0;
let redirectTarget = 0;
let unsafeCalls = 0;
const server = createServer(async (request, response) => {
  try {
    if (request.url === "/webhook/redirect-target") {
      redirectTarget += 1;
      response.writeHead(204).end();
      return;
    }
    assert.equal(request.method, "POST");
    assert.equal(request.headers.authorization, "Bearer " + token);
    assert.equal(request.headers["x-goog-api-key"], undefined);
    assert.equal(request.headers["content-type"], "application/json");
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    assert.equal(raw.includes(token), false, "el token solo viaja en Authorization");
    const payload = JSON.parse(raw);
    assert.deepEqual(Object.keys(payload).sort(),
      ["contents", "generationConfig", "systemInstruction", "toolConfig", "tools"]);
    assert.equal(payload.toolConfig.functionCallingConfig.mode, "AUTO");
    assert.equal(payload.generationConfig.maxOutputTokens, 2048);

    response.setHeader("Content-Type", "application/json; charset=utf-8");
    if (request.url === "/webhook/valid") {
      dispatches += 1;
      assert.ok(typeof payload.systemInstruction.parts[0].text === "string");
      assert.equal(payload.tools[0].functionDeclarations[0].name, "get_country_info");
      assert.deepEqual(payload.tools[0].functionDeclarations[0].parametersJsonSchema.properties.country.enum,
        ["argentina", "canada", "japan"]);
      assert.equal(payload.contents.length, dispatches === 1 ? 1 : 3);
      if (dispatches === 1) {
        response.end(JSON.stringify(bodyOf([call])));
        return;
      }
      assert.deepEqual(payload.contents[1].parts[0], call);
      assert.deepEqual(payload.contents[2].parts[0].functionResponse, {
        name: "get_country_info", id: "fixture-call-1",
        response: { output: { name: "Canada", capital: "Ottawa", population: 41_000_000, region: "Americas", source: "fixture" } }
      });
      response.end(JSON.stringify(bodyOf([
        { thought: true, text: "RAZONAMIENTO_INTERNO_PRUEBA" }, { text: "La capital es Ottawa." }
      ])));
    } else if (request.url === "/webhook/unsafe-call") {
      unsafeCalls += 1;
      response.end(JSON.stringify(bodyOf(unsafeCalls === 1
        ? [{ functionCall: { name: "get_country_info", args: { country: injected } } }]
        : [{ text: "Sin resultado." }])));
    } else if (request.url === "/webhook/error") {
      response.writeHead(502).end(JSON.stringify({ error: injected + token }));
    } else if (request.url === "/webhook/invalid-json") {
      response.end("{not-json: " + injected);
    } else if (request.url === "/webhook/invalid-shape") {
      response.end(JSON.stringify({ candidates: [{ content: { role: "model", parts: [
        { functionCall: { args: "invalido", detalle: injected } }
      ] } }] }));
    } else if (request.url === "/webhook/candidate-echo") {
      response.end(JSON.stringify(bodyOf([{ text: token }])));
    } else if (request.url === "/webhook/oversize") {
      response.end(JSON.stringify(bodyOf([{ text: "x".repeat(257 * 1024) }])));
    } else if (request.url === "/webhook/wrong-content-type") {
      response.setHeader("Content-Type", "text/html");
      response.end(injected);
    } else if (request.url === "/webhook/redirect") {
      response.writeHead(307, { Location: "/webhook/redirect-target" }).end();
    } else if (request.url === "/webhook/blocked-prompt") {
      response.end(JSON.stringify({ promptFeedback: { blockReason: "SAFETY" } }));
    } else {
      response.writeHead(404).end();
    }
  } catch {
    response.writeHead(500).end();
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/webhook/";
const mockRequest: GenerateContentParameters = {
  model: "modelo-no-transferido",
  contents: [{ role: "user", parts: [{ text: "Pregunta ficticia." }] }],
  config: { systemInstruction: "Instrucción ficticia.", tools: [], maxOutputTokens: 2048 }
};

function sanitized(error: unknown) {
  return error instanceof Error && /^El relay de Gemini (no completó la consulta|devolvió una respuesta inválida)\.$/.test(error.message) &&
    !error.message.includes(token) && !error.message.includes(injected) && error.cause === undefined;
}

try {
  const result = await runAgent("Capital de Canadá", {
    countryMode: "fixture", generate: createLoopbackGeminiGenerator(url + "valid", token)
  });
  assert.equal(dispatches, 2);
  assert.equal(result.status, "respondido");
  assert.equal(result.text, "Fuente local de muestra. La capital es Ottawa.");
  assert.deepEqual(result.trace, [{
    turn: 1, tool: "get_country_info", args: { country: "canada" }, ok: true, source: "fixture"
  }]);
  assert.equal(JSON.stringify(result).includes("thoughtSignature"), false);

  const unknownArgs = await runAgent("Consulta con argumentos no admitidos", {
    countryMode: "fixture", generate: createLoopbackGeminiGenerator(url + "unsafe-call", token)
  });
  assert.deepEqual(unknownArgs.trace, [{ turn: 1, tool: "get_country_info", ok: false }]);
  assert.equal(JSON.stringify(unknownArgs).includes(injected), false);

  const blocked = await createLoopbackGeminiGenerator(url + "blocked-prompt", token)(mockRequest);
  assert.equal(blocked.promptFeedback?.blockReason, "SAFETY");
  assert.equal(blocked.candidates, undefined);

  for (const suffix of ["error", "invalid-json", "invalid-shape", "candidate-echo", "oversize",
    "wrong-content-type", "redirect"]) {
    await assert.rejects(createLoopbackGeminiGenerator(url + suffix, token)(mockRequest), sanitized);
  }
  assert.equal(redirectTarget, 0);
  for (const endpoint of ["https://example.invalid/webhook/demo", "http://localhost/webhook/demo",
    "http://127.0.0.1/admin", url + "valid?secret=" + token, url + "valid#fragment",
    "http://user:demo@127.0.0.1/webhook/demo"]) {
    assert.throws(() => createLoopbackGeminiGenerator(endpoint, token),
      { message: "GEMINI_RELAY_URL debe apuntar al relay o a un webhook HTTP en loopback." });
  }
  assert.throws(() => createLoopbackGeminiGenerator(url + "valid", "corto"), /GEMINI_RELAY_TOKEN/);
  console.log("Relay local verificado con respuestas sintéticas. Forma REST, conversación MCP, traza y errores saneados.");
} finally {
  const closed = once(server, "close");
  server.close();
  await closed;
}
