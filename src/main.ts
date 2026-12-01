import { QuestionSchema, runAgent } from "./gemini.js";

const question = QuestionSchema.safeParse(process.argv.slice(2).join(" "));
if (!question.success) {
  console.error('Uso: npm run agent -- "¿Cuál es la capital de Canadá?"');
  process.exitCode = 1;
} else {
  try {
    const result = await runAgent(question.data);
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== "respondido") process.exitCode = 1;
  } catch {
    console.error("No se completó la consulta. Revisá las claves, el modelo configurado y la conectividad.");
    process.exitCode = 1;
  }
}
