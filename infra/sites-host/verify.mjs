import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";

async function readConfig() {
  return new Promise((resolve, reject) => {
    let input = "";
    const { stdin } = process;
    const finish = () => {
      stdin.off("data", append);
      stdin.off("end", finish);
      if (stdin.isTTY) stdin.setRawMode(false);
      stdin.pause();
      try { resolve(JSON.parse(input.trim())); } catch { reject(new Error("Configuración de prueba inválida.")); }
    };
    const append = (chunk) => {
      input += chunk;
      if (input.length > 16000 || chunk.includes("\u0003")) input = "";
      if (!input || /[\r\n]/.test(input)) finish();
    };
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.on("data", append);
    stdin.once("end", finish);
    stdin.resume();
    process.stderr.write("Listo para la configuración privada de prueba.\n");
  });
}

async function verify() {
  const { site, demoToken, serviceToken } = await readConfig();
  const origin = new URL(site);
  assert(origin.protocol === "https:" && origin.hostname.endsWith(".chatgpt.site")
    && !origin.username && !origin.password && !origin.search && !origin.hash
    && origin.pathname === "/", "Origen inválido.");
  assert(/^[A-Fa-f0-9]{64}$/.test(demoToken), "Token de prueba inválido.");
  const platform = serviceToken ? { "OAI-Sites-Authorization": "Bearer " + serviceToken } : {};
  const privateHeaders = { ...platform, Authorization: "Bearer " + demoToken };
  const request = (path, options = {}) => fetch(new URL(path, origin), {
    ...options,
    redirect: "error",
    signal: AbortSignal.timeout(12500)
  });
  const preflight = await request("/api/bridge/next", { headers: platform });
  assert.equal(preflight.status, 401, "El bridge no rechaza solicitudes sin el bearer de la demo.");

  loadEnvFile(join(tmpdir(), "coderhouse-mcp-gemini-relay.env"));
  const run = spawn(process.execPath, [fileURLToPath(new URL("runner.mjs", import.meta.url))], {
    env: {
      ...process.env,
      SITES_DEMO_URL: origin.origin,
      SITES_DEMO_TOKEN: demoToken,
      ...(serviceToken ? { SITES_SERVICE_TOKEN: serviceToken } : {})
    },
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true
  });
  try {
    let evidence;
    for (const preset of ["compare", "off-topic"]) {
      const start = await request("/api/run/" + preset, { method: "POST", headers: privateHeaders });
      assert([200, 202].includes(start.status), "El despliegue no inició la prueba solicitada.");
      let selected;
      const deadline = Date.now() + 100_000;
      do {
        const snapshot = await request("/api/evidence", { headers: platform });
        assert.equal(snapshot.status, 200, "No se pudo leer el estado alojado.");
        evidence = await snapshot.json();
        selected = evidence.demonstrations.find(entry => entry.preset === preset);
        if (selected?.status === "complete" || selected?.status === "failed") break;
        await wait(1250);
      } while (Date.now() < deadline);
      console.log(JSON.stringify({ preset, status: selected?.status ?? "missing" }));
      assert.equal(selected?.status, "complete", "La prueba no terminó correctamente.");
    }

    const comparison = evidence.demonstrations.find(entry => entry.preset === "compare");
    const excluded = evidence.demonstrations.find(entry => entry.preset === "off-topic");
    const queried = new Set(comparison.trace.filter(line => line.ok).map(line => line.args.country));
    assert(queried.has("argentina") && queried.has("canada"), "No se verificaron los dos llamados MCP.");
    const argentina = comparison.evidence.find(place => place.name === "Argentina");
    const canada = comparison.evidence.find(place => place.name === "Canada");
    assert(argentina && canada && argentina.source === "world-bank-v2" && canada.source === "world-bank-v2",
      "No se obtuvieron resultados válidos del Banco Mundial.");
    assert(argentina.capital === "Buenos Aires" && canada.capital === "Ottawa" &&
      argentina.populationYear === canada.populationYear && argentina.population > canada.population,
    "La comparación pública no es coherente con las observaciones.");
    assert.match(comparison.text, /Buenos Aires/i);
    assert.match(comparison.text, /Ottawa/i);
    assert.equal(excluded.toolCalls, 0);
    assert.deepEqual(excluded.trace, []);
    assert.deepEqual(excluded.evidence, []);
    assert(excluded.text.trim().length > 0);
    assert(!JSON.stringify(evidence).includes(demoToken), "La evidencia contiene un token.");
    if (serviceToken) assert(!JSON.stringify(evidence).includes(serviceToken), "La evidencia contiene un token.");
    const report = { origin: origin.origin, checkedAt: new Date().toISOString(), checks: {
      unauthorizedBridge: 401, samePopulationYear: argentina.populationYear,
      difference: argentina.population - canada.population
    }, ...evidence };
    await writeFile(new URL("../../docs/conversaciones-https.json", import.meta.url),
      JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify({ origin: origin.origin, bothVerified: true, toolCalls: comparison.toolCalls,
      offTopicToolCalls: excluded.toolCalls, populationYear: argentina.populationYear }));
    await wait(1600);
  } finally {
    if (run.exitCode === null) run.kill();
  }
}

try {
  await verify();
} catch (error) {
  console.error(error instanceof assert.AssertionError ? error.message : "La verificación alojada no se completó.");
  process.exitCode = 1;
}
