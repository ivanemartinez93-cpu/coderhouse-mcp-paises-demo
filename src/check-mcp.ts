import assert from "node:assert/strict";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { callCountryTool, connectCountryMcp, discoverCountryTools } from "./mcp-client.js";

const client = await connectCountryMcp("fixture");
try {
  const tools = await discoverCountryTools(client);
  const discovered = tools[0];
  const canada = await callCountryTool(client, discovered.name, { country: "canada" });
  assert.deepEqual(canada, {
    ok: true,
    data: { name: "Canada", capital: "Ottawa", population: 41_000_000, region: "Americas", source: "fixture" }
  });

  // Use the SDK directly here to check the server, independently of host validation.
  const invalid = await client.callTool(
    { name: discovered.name, arguments: { country: "fuera-del-catalogo" } },
    CallToolResultSchema
  );
  assert.equal(invalid.isError, true);
  const denied = await callCountryTool(client, "otra_herramienta", {});
  assert.equal(denied.ok, false);
  console.log(JSON.stringify({ discovered, canada, invalidRejected: true, unlistedDenied: true }, null, 2));
} finally {
  await client.close();
}
