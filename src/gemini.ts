import {
  GoogleGenAI,
  type Content,
  type FunctionDeclaration,
  type GenerateContentParameters,
  type GenerateContentResponse,
  type Part
} from "@google/genai";
import { z } from "zod";
import { callCountryTool, connectCountryMcp, discoverCountryTools } from "./mcp-client.js";
import { CountryInputSchema, type CountryOutputSchema } from "./countries.js";
import { createLoopbackGeminiGenerator } from "./gemini-relay.js";

export const DEFAULT_MODEL = "gemini-3.8-flash";
export const QuestionSchema = z.string().trim().min(1).max(500);
const MAX_MODEL_TURNS = 5;
const MAX_TOOL_CALLS = 5;

const systemInstruction = [
  "Respondé en el idioma de la pregunta. Solo atendés consultas geográficas sobre Argentina, Canadá y Japón.",
  "Consultá get_country_info antes de afirmar datos del país. Usá el código del país esperado por el schema.",
  "Basá los datos en resultados válidos de la herramienta y no inventes cifras, fuentes o fechas.",
  "Si source es fixture, etiquetá los datos como ilustrativos. Si hubo un error, explicá qué dato no se pudo verificar."
].join(" ");

type Generate = (request: GenerateContentParameters) => Promise<GenerateContentResponse>;

export function createGeminiGenerator(): Generate {
  const relayUrl = process.env.GEMINI_RELAY_URL?.trim();
  const relayToken = process.env.GEMINI_RELAY_TOKEN?.trim();
  if (relayUrl || relayToken) {
    if (!relayUrl || !relayToken) {
      throw new Error("Configurá GEMINI_RELAY_URL y GEMINI_RELAY_TOKEN juntos.");
    }
    return createLoopbackGeminiGenerator(relayUrl, relayToken);
  }
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new Error("Configurá GEMINI_API_KEY en el entorno.");
  const sdk = new GoogleGenAI({
    apiKey,
    vertexai: false,
    httpOptions: { timeout: 20_000, retryOptions: { attempts: 1 } }
  });
  return request => sdk.models.generateContent(request);
}

type AgentOptions = {
  generate?: Generate;
  countryMode?: "fixture" | "live" | "worldbank";
};

type CountryOutput = z.infer<typeof CountryOutputSchema>;
type Trace = {
  turn: number;
  tool: "get_country_info" | "desconocida";
  args?: z.infer<typeof CountryInputSchema>;
  ok: boolean;
  source?: CountryOutput["source"];
};

export async function runAgent(question: string, options: AgentOptions = {}) {
  const cleanQuestion = QuestionSchema.parse(question);
  const generate = options.generate ?? createGeminiGenerator();
  const model = process.env.GEMINI_MODEL?.trim() || DEFAULT_MODEL;
  const client = await connectCountryMcp(options.countryMode);
  try {
    const discovered = await discoverCountryTools(client);
    const functionDeclarations: FunctionDeclaration[] = discovered.map(tool => ({
      name: tool.name,
      description: tool.description,
      parametersJsonSchema: {
        type: tool.inputSchema.type,
        properties: tool.inputSchema.properties,
        required: tool.inputSchema.required,
        additionalProperties: false
      }
    }));
    const availableNames = new Set(discovered.map(tool => tool.name));
    const contents: Content[] = [{ role: "user", parts: [{ text: cleanQuestion }] }];
    const evidence = new Map<string, CountryOutput>();
    const trace: Trace[] = [];
    let toolCalls = 0;

    for (let turn = 1; turn <= MAX_MODEL_TURNS; turn += 1) {
      const response = await generate({
        model,
        contents: [...contents],
        config: {
          systemInstruction,
          tools: [{ functionDeclarations }],
          maxOutputTokens: 2048,
          automaticContinuation: false,
          automaticFunctionCalling: { disable: true }
        }
      });
      const modelContent = response.candidates?.[0]?.content;
      const calls = response.functionCalls ?? [];
      if (calls.length === 0) {
        const text = modelContent?.parts?.filter(part => !part.thought)
          .map(part => part.text ?? "").join("").trim();
        if (evidence.size === 0 || !text) {
          return { status: "sin_evidencia", text: "No se obtuvieron datos verificables para esta consulta.", turns: turn, toolCalls, evidence: [], trace };
        }
        const sources = [...evidence.values()];
        const label = sources.some(source => source.source === "fixture") ? "Fuente local de muestra. " : "";
        return { status: "respondido", text: label + text, turns: turn, toolCalls, evidence: sources, trace };
      }

      // Preserve the complete candidate (including any function IDs and thought signatures).
      if (!modelContent) throw new Error("Gemini devolvió llamadas sin su mensaje completo.");
      if (turn === MAX_MODEL_TURNS || toolCalls + calls.length > MAX_TOOL_CALLS) {
        return { status: "limite_alcanzado", text: "La consulta alcanzó su límite de pasos.", turns: turn, toolCalls, evidence: [...evidence.values()], trace };
      }
      contents.push(modelContent);
      const results: Part[] = [];
      for (const call of calls) {
        const name = call.name;
        if (!name) throw new Error("Gemini devolvió una llamada sin nombre.");
        toolCalls += 1;
        const result = availableNames.has(name)
          ? await callCountryTool(client, name, call.args)
          : { ok: false, error: "Herramienta no disponible." };
        const validArgs = CountryInputSchema.safeParse(call.args);
        const known = name === "get_country_info" && availableNames.has(name);
        trace.push({
          turn, tool: known ? "get_country_info" : "desconocida", ok: result.ok,
          ...(known && validArgs.success ? { args: validArgs.data } : {}),
          ...(result.ok && result.data ? { source: result.data.source } : {})
        });
        if (result.ok && result.data) evidence.set(result.data.name, result.data);
        results.push({
          functionResponse: {
            name,
            ...(call.id ? { id: call.id } : {}),
            response: result.ok ? { output: result.data } : { error: result.error }
          }
        });
      }
      contents.push({ role: "user", parts: results });
    }
    throw new Error("Límite de turnos inesperado.");
  } finally {
    await client.close();
  }
}
