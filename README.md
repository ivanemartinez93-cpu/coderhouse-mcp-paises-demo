# Agente de países con MCP y Gemini

Proyecto de Coderhouse. Consulta de solo lectura para Argentina, Canadá y Japón. Reutiliza el contrato de países de la preentrega 1 y mantiene separados el acceso a datos, el protocolo MCP y el host de Gemini.

La demostración HTTPS verificó dos conversaciones con Gemini real y MCP. [Despliegue, captura, registros y trazas](DEPLOY.md).

## Arquitectura

```text
Consulta → host @google/genai → cliente MCP ── stdio ── servidor MCP
                  ↑                 ↕                         ↓
       historial y resultados  tools/list, tools/call   API de países
```

- **Servidor.** `src/server.ts` expone `get_country_info` por stdio con validación Zod de entrada y salida. El JSON del protocolo usa stdout y los logs van por stderr. `src/countries.ts` proyecta nombre, capital, población y región e identifica la fuente de cada dato. Las llamadas reales son GET sobre destinos fijos sin redirecciones.
- **Cliente.** `src/mcp-client.ts` lanza el servidor como proceso hijo, obtiene el nombre, descripción y esquemas mediante `tools/list` y ejecuta mediante `tools/call`. El cliente verifica una lista de herramientas permitidas, los argumentos y la salida estructurada. Solo pasa al hijo la configuración de países que necesita.
- **Host.** `src/gemini.ts` anuncia las herramientas descubiertas como declaraciones de Gemini. Conserva los mensajes y las respuestas de herramienta con su identificador durante la consulta. El máximo es cinco turnos y cinco llamadas a herramientas. Espera evidencia de MCP antes de mostrar la respuesta del modelo. Cada consulta tiene historial propio. La traza conserva los argumentos validados y la fuente.
- **Servicio.** `src/http.ts` entrega `GET /healthz` y un `POST /query` con token, límite de tamaño y una consulta activa a la vez. El control de salud comprueba que el servidor esté escuchando.

## Verificación local sin credenciales

Con Node.js 22.9 o superior:

```text
npm ci
npm run build
npm run mcp:check
npm run agent:check
npm run relay:check
```

El primer chequeo usa un servidor MCP real con un conjunto de muestra. Verifica que el servidor publique la herramienta, devuelva Ottawa para Canadá y rechace argumentos inválidos. El segundo simula las respuestas de Gemini e integra el mismo proceso hijo real. Comprueba que la declaración se construya desde el descubrimiento, el historial conserve llamada y resultado, y un modelo que insista se detenga en el quinto turno. Las poblaciones de muestra son ilustrativas. Ver [evidencia local](EVIDENCIA_LOCAL.md).

## Evidencia

Una sesión real por stdio registró nueve mensajes JSON-RPC con `COUNTRY_DATA_MODE=fixture`. Este modo usa datos de muestra sin llamadas externas. `initialize` negoció la versión `2025-11-25`. `tools/list` anunció `get_country_info` con sus esquemas de entrada y salida. `tools/call` para Canadá devolvió Ottawa. La consulta a Invernalia, un país ficticio, devolvió `isError: true` por validación del catálogo. El error ocurre antes de llamar a REST Countries.

El archivo [docs/mcp-transcript.jsonl](docs/mcp-transcript.jsonl) conserva todos los mensajes capturados. Reproducí la sesión después de compilar con `npm run mcp:transcript`.

<details>
<summary>Intercambio JSON-RPC capturado</summary>

```jsonl
{"direction":"client-to-server","jsonrpc":{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"coderhouse-evidence","version":"1.0.0"}}}}
{"direction":"server-to-client","jsonrpc":{"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{"listChanged":true}},"serverInfo":{"name":"countries-readonly","version":"1.0.0"}},"jsonrpc":"2.0","id":1}}
{"direction":"client-to-server","jsonrpc":{"jsonrpc":"2.0","method":"notifications/initialized"}}
{"direction":"client-to-server","jsonrpc":{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}}
{"direction":"server-to-client","jsonrpc":{"result":{"tools":[{"name":"get_country_info","description":"Consulta capital, población y región de Argentina, Canadá o Japón. Indica si el resultado es ilustrativo.","inputSchema":{"$schema":"http://json-schema.org/draft-07/schema#","type":"object","properties":{"country":{"type":"string","enum":["argentina","canada","japan"],"description":"Nombre admitido en inglés y en minúsculas."}},"required":["country"],"additionalProperties":false},"annotations":{"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true},"execution":{"taskSupport":"forbidden"},"outputSchema":{"$schema":"http://json-schema.org/draft-07/schema#","type":"object","properties":{"name":{"type":"string","minLength":1},"capital":{"type":"string","minLength":1},"population":{"type":"integer","minimum":0,"maximum":9007199254740991},"region":{"type":"string","minLength":1},"source":{"type":"string","enum":["rest-countries-v5","fixture"]}},"required":["name","capital","population","region","source"],"additionalProperties":false}}]},"jsonrpc":"2.0","id":2}}
{"direction":"client-to-server","jsonrpc":{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_country_info","arguments":{"country":"canada"}}}}
{"direction":"server-to-client","jsonrpc":{"result":{"content":[{"type":"text","text":"{\"name\":\"Canada\",\"capital\":\"Ottawa\",\"population\":41000000,\"region\":\"Americas\",\"source\":\"fixture\"}"}],"structuredContent":{"name":"Canada","capital":"Ottawa","population":41000000,"region":"Americas","source":"fixture"}},"jsonrpc":"2.0","id":3}}
{"direction":"client-to-server","jsonrpc":{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"get_country_info","arguments":{"country":"invernalia"}}}}
{"direction":"server-to-client","jsonrpc":{"result":{"content":[{"type":"text","text":"MCP error -32602: Input validation error: Invalid arguments for tool get_country_info: Invalid option: expected one of \"argentina\"|\"canada\"|\"japan\" at country"}],"isError":true},"jsonrpc":"2.0","id":4}}
```

</details>

La captura de la interfaz del Inspector oficial se incorpora en `docs/` después de verificar la sesión visual.

## Iniciar con credenciales propias

Copiá `.env.example` a `.env`. Completá `GEMINI_API_KEY` con tu clave y `REST_COUNTRIES_API_KEY` con la de REST Countries v5. En `COUNTRY_DATA_MODE=live`, un fallo real devuelve un error. `COUNTRY_DATA_MODE=fixture` usa solamente datos ilustrativos para países y permite probar el host con una clave de Gemini. El valor predeterminado es `gemini-3.8-flash`, configurable con `GEMINI_MODEL`. La consigna menciona Gemini 1.5 Flash. Se eligió una versión Flash estable publicada con soporte de llamadas a funciones.

Fijá `COUNTRY_DATA_MODE=worldbank` para consultar la API pública del Banco Mundial. El resultado identifica la fuente `world-bank-v2` y el año de la última observación de población disponible. La región corresponde a la clasificación del Banco Mundial. La API del Banco Mundial funciona sin clave. [Metadatos por país](https://datahelpdesk.worldbank.org/knowledgebase/articles/898590-country-api-queries) · [Indicadores del Banco Mundial](https://datahelpdesk.worldbank.org/knowledgebase/articles/889392-about-the-indicators-api).

Si Gemini ya está configurado en n8n, el host local también puede usar `GEMINI_RELAY_URL` y `GEMINI_RELAY_TOKEN`. El relay debe escuchar en loopback y completar el contrato de Gemini. La clave de Gemini permanece en n8n. El SDK directo sigue disponible al omitir las variables del relay.

```text
npm run agent -- "¿Cuál es la capital de Canadá?"
```

Para el servicio HTTP, fijá además `HOST_ACCESS_TOKEN` con al menos 32 caracteres aleatorios y ejecutá `npm start`. El puerto predeterminado es 3000 y el host local 127.0.0.1. El cuerpo de la consulta es `{"question":"¿Cuál es la capital de Canadá?"}` y el cliente debe enviar `Content-Type: application/json` y `Authorization: Bearer <token>`.

## Contenedor

```text
docker build -t coderhouse-mcp-countries .
docker run --rm --env-file .env --env HOST=0.0.0.0 -p 127.0.0.1:3000:3000 coderhouse-mcp-countries
```

El contenedor ejecuta el JavaScript compilado con un usuario sin privilegios. Las claves se inyectan al ejecutar y `.env` se excluye de Git y Docker. La respuesta HTTP incluye la traza de herramientas con sus argumentos y la procedencia de los datos. [Pruebas de aceptación](docs/pruebas-de-aceptacion.md).

## Referencias

- [Modelo Gemini 3.8 Flash](https://aistudio.google.com/docs/models/gemini-3.8-flash)
- [SDK oficial de Gemini y llamadas a funciones](https://googleapis.github.io/js-genai/)
- [SDK oficial de MCP](https://github.com/modelcontextprotocol/typescript-sdk)
- [API de REST Countries](https://restcountries.com/docs/countries)
