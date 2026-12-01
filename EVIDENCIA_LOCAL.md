# Verificación local del agente

Comprobado el 1/12/2026 con Node.js v24.21.0 en Windows y el contenedor Linux indicado en el Dockerfile.

| Comprobación ejecutada | Resultado |
| --- | --- |
| `npm run build` | Compilación TypeScript exitosa |
| `npm run mcp:check` | Proceso hijo real por stdio. Descubrió `get_country_info`, devolvió Ottawa para Canadá en modo de muestra y rechazó argumentos fuera del catálogo |
| `npm run agent:check` | Modelo simulado con MCP real. El modelo recibió el resultado en el segundo turno con su ID de llamada. Una secuencia repetitiva se detuvo en cinco turnos |
| Servicio HTTP local con credenciales ficticias | `GET /healthz` devolvió 200. `POST /query` sin token devolvió 401. Con token de prueba y cuerpo vacío devolvió 400 |
| `docker build --tag coderhouse-mcp-countries:local .` | Imagen Linux construida |
| `docker run --rm --network none coderhouse-mcp-countries:local node dist/check-agent.js` | Misma comprobación del ciclo de herramientas exitosa sin red |

Extracto de la salida de `npm run agent:check`:

```json
{
  "simulation": true,
  "completed": {
    "status": "respondido",
    "text": "Fuente local de muestra. En los datos de muestra, la capital de Canadá es Ottawa.",
    "turns": 2,
    "toolCalls": 1,
    "evidence": [
      {
        "name": "Canada",
        "capital": "Ottawa",
        "population": 41000000,
        "region": "Americas",
        "source": "fixture"
      }
    ]
  },
  "loopLimit": 5
}
```

Esta evidencia cubre el protocolo local y la simulación. La llamada a Gemini con credenciales, la consulta actual a REST Countries v5 en este proyecto y el alojamiento quedan pendientes.
