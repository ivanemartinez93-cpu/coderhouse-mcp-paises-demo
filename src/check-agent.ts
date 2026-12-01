import assert from "node:assert/strict";
import { GenerateContentResponse, type Part } from "@google/genai";
import { runAgent } from "./gemini.js";

function response(parts: Part[]) {
  return Object.assign(new GenerateContentResponse(), { candidates: [{ content: { role: "model", parts } }] });
}

const requestPart = {
  thoughtSignature: "Zmlyc3QtdHVybi10ZXN0",
  functionCall: { id: "call-1", name: "get_country_info", args: { country: "canada" } }
};

let generated = 0;
const completed = await runAgent("¿Cuál es la capital de Canadá?", {
  countryMode: "fixture",
  async generate(request) {
    generated += 1;
    assert.deepEqual(request.config?.tools, [{
      functionDeclarations: [{
        name: "get_country_info",
        description: "Consulta capital, población y región de Argentina, Canadá o Japón. Indica si el resultado es ilustrativo.",
        parametersJsonSchema: {
          type: "object",
          properties: { country: { type: "string", enum: ["argentina", "canada", "japan"], description: "Nombre admitido en inglés y en minúsculas." } },
          required: ["country"],
          additionalProperties: false
        }
      }]
    }]);

    if (generated === 1) {
      assert.ok(Array.isArray(request.contents));
      assert.equal(request.contents.length, 1);
      return response([requestPart]);
    }

    const history = request.contents as Array<{ role?: string; parts?: Part[] }>;
    assert.equal(history.length, 3);
    assert.deepEqual(history[1]?.parts?.[0], requestPart);
    assert.equal(history[2]?.role, "user");
    assert.deepEqual(history[2]?.parts?.[0].functionResponse, {
      id: "call-1",
      name: "get_country_info",
      response: { output: { name: "Canada", capital: "Ottawa", population: 41_000_000, region: "Americas", source: "fixture" } }
    });
    return response([{ text: "En los datos de muestra, la capital de Canadá es Ottawa." }]);
  }
});
assert.equal(generated, 2);
assert.equal(completed.status, "respondido");
assert.equal(completed.toolCalls, 1);

let revolving = 0;
const limited = await runAgent("Capital de Canadá", {
  countryMode: "fixture",
  async generate() {
    revolving += 1;
    return response([requestPart]);
  }
});
assert.equal(limited.status, "limite_alcanzado");
assert.equal(revolving, 5);
assert.equal(limited.toolCalls, 4);
console.log(JSON.stringify({ simulation: true, completed, loopLimit: limited.turns }, null, 2));
