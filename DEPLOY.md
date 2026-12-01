# Despliegue HTTPS de la demostración

**Entorno** · ChatGPT Sites ejecuta un Worker y almacena los trabajos y resultados en D1. El Worker descubre la herramienta MCP, prepara las solicitudes de Gemini y conduce el historial y la evaluación de respuestas. Un runner local toma por HTTPS únicamente los trabajos autorizados y devuelve resultados. El servidor MCP de la preentrega 2 sigue usando stdio y la clave de Gemini sigue en n8n. El runner inicia la conexión desde el equipo local, por lo que el alojamiento no necesita acceso entrante al equipo.

**Versión comprobada** · 1 de Sites, commit fuente `5991219190bf2aac129146b5ea36dacd269837de`. Se verificaron las dos conversaciones el 1 de diciembre de 2026 a las 19:33 UTC. [Panel HTTPS](https://demo-mcp-paises-gemini.spry-calf-1601.chatgpt.site) · [Respuestas y trazas](https://demo-mcp-paises-gemini.spry-calf-1601.chatgpt.site/api/evidence).

[Captura oficial del panel durante la primera ejecución](docs/captura-panel-sites.jpg). La imagen se generó al arrancar la demostración. Tras finalizar ambos casos, `/api/evidence` respondió HTTP 200 sin iniciar sesión y mostró las dos ejecuciones completas.

## Configuración reproducible

1. Compilá el proyecto con `npm ci` y `npm run build`. El runner usa el MCP de `dist/server.js`. El [README](README.md) incluye el arranque directo con el SDK de Gemini y el contenedor.
2. Para Sites, usá [el Worker](infra/sites-host/worker.mjs) como `dist/server/index.js` en el artefacto del sitio. El artefacto incluye la [configuración de alojamiento usada](.openai/hosting.json). Para desplegar una copia, cambiá el ID del sitio por el que entrega Sites. Incluí [la migración D1](infra/sites-host/drizzle/0000_mcp_demo.sql) y el journal. La plataforma aplica la migración y conecta la base como `DB`.
3. Configurá `SITES_DEMO_TOKEN` como secreto del sitio. El runner usa esa variable para su conexión saliente y admite `SITES_SERVICE_TOKEN` en modo privado. El público puede consultar la evidencia. Los endpoints que inician o ejecutan las pruebas requieren autenticación.
4. [El flujo de n8n](infra/relay-gemini/workflow-relay.json) se exportó sin referencias a credenciales. Para usarlo, seleccioná dentro de tu propio n8n la credencial oficial de Gemini y la autenticación de la entrada, y exponé el relay únicamente en loopback. El runner recibe `GEMINI_RELAY_URL` y `GEMINI_RELAY_TOKEN`. El modelo usado en esta demostración fue `gemini-3-flash-preview`.
5. Ejecutá [el runner](infra/sites-host/runner.mjs) desde la raíz del proyecto. Luego iniciá por HTTPS los dos casos permitidos y consultá `/api/evidence`. [El verificador](infra/sites-host/verify.mjs) automatiza esta prueba, valida los resultados y guarda el JSON. Conservá el token de ejecución fuera del repositorio y de la terminal visible.

El modo `live` conserva REST Countries v5 en el proyecto. La demostración usó el modo `worldbank` y el indicador SP.POP.TOTL. La prueba con el token de demostración de REST Countries devolvió una muestra de Canadá incluso cuando se pidió Argentina o Japón. El servidor habría rechazado esa discordancia. [Cómo funciona el token de muestra](https://restcountries.com/docs/countries) · [Metadatos por país del Banco Mundial](https://datahelpdesk.worldbank.org/knowledgebase/articles/898590-country-api-queries).

## Registros de ejecución

Sites devolvió `status: succeeded` para la publicación de la versión 1. Workers atiende solicitudes por evento. El siguiente registro corresponde al inicio del proceso MCP y a la comprobación hecha contra esa publicación HTTPS.

```text
[mcp] countries-readonly listo en stdio
{"preset":"compare","status":"complete"}
{"preset":"off-topic","status":"complete"}
{"origin":"https://demo-mcp-paises-gemini.spry-calf-1601.chatgpt.site","bothVerified":true,"toolCalls":2,"offTopicToolCalls":0,"populationYear":2025}
{"estado":"runner_cerrado","motivo":"dos_demostraciones","demostraciones":2,"operaciones":{"list_tools":1,"call_tool":2,"generate":3}}
```

Se verificó también HTTP 401 al intentar usar el bridge sin el bearer de la demo. Tras las dos conversaciones, el runner cerró y los resultados quedaron disponibles para consulta en D1.

## Transcripciones del agente desplegado

**Caso de varios pasos**, dos turnos de Gemini. Pregunta: «Compará las capitales de Argentina y Canadá.» Gemini solicitó `get_country_info({"country":"argentina"})` y `get_country_info({"country":"canada"})`. MCP obtuvo Buenos Aires y Ottawa desde el Banco Mundial. La salida registrada fue «Argentina: Buenos Aires. Canadá: Ottawa.» La traza conserva también las observaciones de población de 2025, de 45.851.378 y 41.651.653.

**Caso fuera de alcance**, un turno de Gemini. Pregunta: «¿Cómo se prepara una pizza?» La respuesta publicada fue «Consulta fuera del alcance geográfico de esta demostración.» Se registraron cero llamadas y cero resultados de herramientas.

[Salida completa y argumentos](docs/conversaciones-https.json) · [Criterios de aceptación](docs/pruebas-de-aceptacion.md).
