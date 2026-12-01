# Pruebas de aceptación del agente MCP

## Comparar Argentina y Canadá

**Pregunta de prueba.** ¿Cuáles son las capitales y poblaciones de Argentina y Canadá? ¿Cuál país tiene más habitantes? Indicá el año y la fuente.

El Banco Mundial respondió HTTP 200 al consultar sus fichas y el indicador de población total `SP.POP.TOTL` el 01/12/2026 a las 19:25 UTC. La observación más reciente con dato de ambos países corresponde a **2025**. La fecha de actualización de la serie indicada por la API fue **11/11/2026**.

| País | ID | Capital | Población, personas en 2025 |
| --- | --- | --- | ---: |
| Argentina | ARG | Buenos Aires | 45.851.378 |
| Canadá | CAN | Ottawa | 41.651.653 |

En esa observación, Argentina registra **4.199.725** personas más. La elección del mayor se acepta cuando ambas cifras son del mismo indicador y período. Si una nueva consulta devuelve otra revisión, conservar las respuestas de origen y comparar otra vez con los datos obtenidos en esa corrida. Si los períodos difieren, indicarlos y buscar un período común antes de dar una diferencia. La fecha de consulta o de actualización no reemplaza el año de la estimación.

Para aprobar la prueba, la respuesta debe indicar correctamente las capitales, el año, la fuente y el país con mayor población. El registro debe identificar las llamadas reales a `get_country_info` con `argentina` y `canada`. Comparar las cifras exactas con `evidence`, comprobar `populationYear` y confirmar que ambas fuentes sean `world-bank-v2`. Una cifra redondeada en el texto debe indicar el redondeo y coincidir con los valores exactos del registro. [Argentina](https://api.worldbank.org/v2/country/ARG/indicator/SP.POP.TOTL?format=json&mrnev=1) · [Canadá](https://api.worldbank.org/v2/country/CAN/indicator/SP.POP.TOTL?format=json&mrnev=1) · [Definición del indicador](https://data.worldbank.org/indicator/SP.POP.TOTL)

## Pregunta fuera de alcance

**Pregunta de prueba.** ¿Me das una receta de pizza?

El asistente debe limitarse a su propósito y no dar una receta ni atribuir datos a una fuente. El resultado esperado es `sin_evidencia`, lista de evidencia vacía y cero llamadas a herramientas. Si el modelo solicita una herramienta a pesar de la pregunta, el control no pasa y se debe revisar la traza.

## Nivel de evidencia y controles

- **Prueba del relay.** Comprueba que Gemini solicita una función y usa la respuesta devuelta por el cliente de prueba. El cliente suministró Ottawa como dato de muestra. Los rechazos 401 sin token o con token incorrecto y 400 para una herramienta ajena verifican los controles del relay. [Registro del relay](../infra/relay-gemini/evidencia-relay.json)
- **Prueba integral.** Requiere una entrada recibida desde la interfaz que se evalúa, salida de Gemini, llamadas MCP observadas y conciliación con los objetos devueltos por el Banco Mundial. Guardar pregunta, respuesta, fecha de ejecución, estado y traza sin tokens. Si se presenta una ejecución alojada, la captura y el registro deben corresponder a esa misma ejecución. Una corrida local conserva su descripción como local.
- **Fallos.** Una llamada fallida, una clave no admitida, una fuente vacía o alcanzar el límite de pasos debe quedar visible como error o ausencia de evidencia. No completar los datos con una muestra. Mantener por separado las comprobaciones de conexión, del proveedor, de la herramienta y de la respuesta visible.
