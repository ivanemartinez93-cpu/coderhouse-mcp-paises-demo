import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { fileURLToPath } from "node:url";
import { CountryInputSchema, CountryOutputSchema } from "./countries.js";

const REQUEST_DEADLINE = { timeout: 13_000 };
const TOOL_ALLOWLIST = new Set(["get_country_info"]);

export async function connectCountryMcp(mode = process.env.COUNTRY_DATA_MODE || "live") {
  const env: Record<string, string> = { COUNTRY_DATA_MODE: mode };
  const key = process.env.REST_COUNTRIES_API_KEY;
  if (mode === "live" && key) env.REST_COUNTRIES_API_KEY = key;

  const client = new Client({ name: "countries-host", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("./server.js", import.meta.url))],
    env,
    stderr: "inherit"
  });
  try {
    await client.connect(transport, REQUEST_DEADLINE);
  } catch (error) {
    await client.close();
    throw error;
  }
  return client;
}

export async function discoverCountryTools(client: Client): Promise<Tool[]> {
  const firstPage = await client.listTools({}, REQUEST_DEADLINE);
  // This closed, single-tool server must return its entire list on one page.
  if (firstPage.nextCursor) throw new Error("El servidor MCP publicó un catálogo inesperado.");
  const tools = firstPage.tools.filter(tool => TOOL_ALLOWLIST.has(tool.name));
  if (tools.length !== 1) throw new Error("El servidor MCP no ofreció la herramienta esperada.");
  return tools;
}

export async function callCountryTool(client: Client, name: string, args: unknown) {
  if (!TOOL_ALLOWLIST.has(name)) {
    return { ok: false, error: "Herramienta fuera del alcance permitido." };
  }
  const input = CountryInputSchema.safeParse(args);
  if (!input.success) {
    return { ok: false, error: "El país debe ser argentina, canada o japan." };
  }

  try {
    const result = await client.callTool(
      { name, arguments: input.data }, CallToolResultSchema, REQUEST_DEADLINE
    );
    if (result.isError) return { ok: false, error: "La herramienta no pudo verificar los datos." };
    const output = CountryOutputSchema.safeParse(result.structuredContent);
    if (!output.success) return { ok: false, error: "La herramienta devolvió datos inválidos." };
    return { ok: true, data: output.data };
  } catch {
    return { ok: false, error: "No se recibió un resultado válido del servidor MCP." };
  }
}
