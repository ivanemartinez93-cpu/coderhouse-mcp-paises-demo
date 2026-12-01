import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const transcriptPath = new URL("../docs/mcp-transcript.jsonl", import.meta.url);
const serverPath = fileURLToPath(new URL("../dist/server.js", import.meta.url));
const child = spawn(process.execPath, [serverPath], {
  env: { COUNTRY_DATA_MODE: "fixture" },
  stdio: ["pipe", "pipe", "inherit"]
});
const exited = once(child, "exit");
const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
const messages = [];
const replies = new Map();
const waiting = new Map();

lines.on("line", raw => {
  const message = JSON.parse(raw);
  messages.push({ direction: "server-to-client", jsonrpc: message });
  if (message.id !== undefined) {
    replies.set(message.id, message);
    waiting.get(message.id)?.();
  }
});

function send(message) {
  const packet = { jsonrpc: "2.0", ...message };
  messages.push({ direction: "client-to-server", jsonrpc: packet });
  child.stdin.write(JSON.stringify(packet) + "\n");
}

async function ask(id, method, params) {
  const reply = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("No llegó la respuesta para " + method)), 5_000);
    waiting.set(id, () => {
      clearTimeout(timeout);
      resolve(replies.get(id));
    });
  });
  send({ id, method, params });
  try {
    return await reply;
  } finally {
    waiting.delete(id);
  }
}

try {
  const handshake = await ask(1, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "coderhouse-evidence", version: "1.0.0" }
  });
  assert.equal(handshake.result?.serverInfo?.name, "countries-readonly");

  send({ method: "notifications/initialized" });
  const discovered = await ask(2, "tools/list", {});
  assert.equal(discovered.result?.tools?.[0]?.name, "get_country_info");

  const canada = await ask(3, "tools/call", {
    name: "get_country_info", arguments: { country: "canada" }
  });
  assert.equal(canada.result?.structuredContent?.capital, "Ottawa");
  assert.equal(canada.result?.structuredContent?.source, "fixture");

  const missing = await ask(4, "tools/call", {
    name: "get_country_info", arguments: { country: "invernalia" }
  });
  assert.equal(missing.result?.isError, true);

  await mkdir(new URL("../docs/", import.meta.url), { recursive: true });
  await writeFile(transcriptPath, messages.map(message => JSON.stringify(message)).join("\n") + "\n", "utf8");
  console.log("9 mensajes reales registrados en docs/mcp-transcript.jsonl.");
} finally {
  child.stdin.end();
  lines.close();
  if (child.exitCode === null) child.kill();
  await exited;
}
