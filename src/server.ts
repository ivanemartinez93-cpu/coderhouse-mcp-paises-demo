import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CountryInputSchema, CountryOutputSchema, getCountryInfo } from "./countries.js";

const server = new McpServer({ name: "countries-readonly", version: "1.0.0" });
server.registerTool(
  "get_country_info",
  {
    description: "Consulta capital, población y región de Argentina, Canadá o Japón. Indica si el resultado es ilustrativo.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: CountryInputSchema,
    outputSchema: CountryOutputSchema
  },
  async input => {
    const result = await getCountryInfo(input);
    if (!result.ok) {
      console.error("[mcp] get_country_info:", result.code);
      return { isError: true, content: [{ type: "text", text: JSON.stringify(result) }] };
    }
    return {
      structuredContent: result.data,
      content: [{ type: "text", text: JSON.stringify(result.data) }]
    };
  }
);

try {
  await server.connect(new StdioServerTransport());
  console.error("[mcp] countries-readonly listo en stdio");
} catch {
  console.error("[mcp] No se pudo iniciar el servidor stdio.");
  process.exitCode = 1;
}
