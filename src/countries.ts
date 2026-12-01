import { z } from "zod";

const countryNames = ["argentina", "canada", "japan"] as const;

export const CountryInputSchema = z.strictObject({
  country: z.enum(countryNames).describe("Nombre admitido en inglés y en minúsculas.")
});

const CountryFactsSchema = z.strictObject({
  name: z.string().trim().min(1),
  capital: z.string().trim().min(1),
  population: z.number().int().nonnegative(),
  region: z.string().trim().min(1)
});

export const CountryOutputSchema = CountryFactsSchema.extend({
  source: z.enum(["rest-countries-v5", "world-bank-v2", "fixture"]),
  populationYear: z.number().int().min(1900).max(2100).optional()
});

type CountryFacts = z.infer<typeof CountryFactsSchema>;
type CountryOutput = z.infer<typeof CountryOutputSchema>;
type CountryName = z.infer<typeof CountryInputSchema>["country"];

const fixtures: Record<CountryName, CountryFacts> = {
  argentina: { name: "Argentina", capital: "Buenos Aires", population: 46_000_000, region: "Americas" },
  canada: { name: "Canada", capital: "Ottawa", population: 41_000_000, region: "Americas" },
  japan: { name: "Japan", capital: "Tokyo", population: 124_000_000, region: "Asia" }
};

const ApiEnvelope = z.object({
  data: z.object({
    objects: z.array(z.object({
      names: z.object({ common: z.string() }),
      capitals: z.array(z.object({ name: z.string() })),
      population: z.number(),
      region: z.string()
    }))
  })
});

type CountryResult =
  | { ok: true; data: CountryOutput }
  | { ok: false; code: string; error: string };

const API = "https://api.restcountries.com/countries/v5";
const WORLD_BANK = "https://api.worldbank.org/v2/country";
const POPULATION_INDICATOR = "SP.POP.TOTL";
const isoCodes: Record<CountryName, string> = { argentina: "ARG", canada: "CAN", japan: "JPN" };

const WorldBankCountry = z.tuple([z.unknown(), z.array(z.object({
  id: z.string(),
  name: z.string(),
  capitalCity: z.string(),
  region: z.object({ value: z.string() })
}))]);

const WorldBankPopulation = z.tuple([z.unknown(), z.array(z.object({
  countryiso3code: z.string(),
  indicator: z.object({ id: z.string() }),
  value: z.number().int().positive(),
  date: z.string().regex(/^\d{4}$/)
}))]);

async function getWorldBankCountry(country: CountryName): Promise<CountryResult> {
  const iso = isoCodes[country];
  const options = { redirect: "error", signal: AbortSignal.timeout(10_000) } as const;
  try {
    const [metadata, population] = await Promise.all([
      fetch(`${WORLD_BANK}/${iso}?format=json`, options),
      fetch(`${WORLD_BANK}/${iso}/indicator/${POPULATION_INDICATOR}?format=json&mrnev=1`, options)
    ]);
    if (!metadata.ok || !population.ok) {
      return { ok: false, code: "HTTP", error: "El Banco Mundial no devolvió los dos resultados necesarios." };
    }
    const profile = WorldBankCountry.safeParse(await metadata.json());
    const observations = WorldBankPopulation.safeParse(await population.json());
    if (!profile.success || !observations.success) {
      return { ok: false, code: "INVALID_RESPONSE", error: "El JSON del Banco Mundial no cumple el contrato." };
    }
    const place = profile.data[1].find(row => row.id === iso);
    const estimate = observations.data[1].find(row =>
      row.countryiso3code === iso && row.indicator.id === POPULATION_INDICATOR
    );
    const normalized = CountryOutputSchema.safeParse({
      name: place?.name,
      capital: place?.capitalCity,
      region: place?.region.value,
      population: estimate?.value,
      populationYear: estimate && Number(estimate.date),
      source: "world-bank-v2"
    });
    return normalized.success
      ? { ok: true, data: normalized.data }
      : { ok: false, code: "INVALID_RESPONSE", error: "No se verificaron todos los campos del país pedido." };
  } catch (error) {
    return error instanceof SyntaxError
      ? { ok: false, code: "INVALID_RESPONSE", error: "El Banco Mundial devolvió JSON inválido." }
      : { ok: false, code: "NETWORK", error: "No se pudo consultar al Banco Mundial." };
  }
}

export async function getCountryInfo(input: unknown): Promise<CountryResult> {
  const parsedInput = CountryInputSchema.safeParse(input);
  if (!parsedInput.success) {
    return { ok: false, code: "INVALID_INPUT", error: "Elegí argentina, canada o japan." };
  }

  const { country } = parsedInput.data;
  const mode = process.env.COUNTRY_DATA_MODE || "live";
  if (mode === "fixture") {
    return { ok: true, data: CountryOutputSchema.parse({ ...fixtures[country], source: "fixture" }) };
  }
  if (mode === "worldbank") return getWorldBankCountry(country);
  const apiKey = process.env.REST_COUNTRIES_API_KEY?.trim();
  if (mode !== "live" || !apiKey) {
    return { ok: false, code: "CONFIGURATION", error: "Revisá COUNTRY_DATA_MODE y la configuración de REST Countries." };
  }

  const url = API + "/names.common/" + encodeURIComponent(country)
    + "?response_fields=names.common,capitals,population,region";
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Authorization: "Bearer " + apiKey, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000)
    });
    if (response.status === 404) {
      return { ok: false, code: "NOT_FOUND", error: "REST Countries no encontró el país." };
    }
    if (!response.ok) {
      return { ok: false, code: "HTTP", error: "REST Countries respondió HTTP " + response.status + "." };
    }

    const envelope = ApiEnvelope.safeParse(await response.json());
    if (!envelope.success) {
      return { ok: false, code: "INVALID_RESPONSE", error: "El JSON de REST Countries no cumple el contrato." };
    }
    const record = envelope.data.data.objects.find(
      item => item.names.common.trim().toLowerCase() === country
    );
    if (!record) {
      return { ok: false, code: "NOT_FOUND", error: "No se devolvió el país exacto pedido." };
    }
    const normalized = CountryOutputSchema.safeParse({
      name: record.names.common,
      capital: record.capitals[0]?.name,
      population: record.population,
      region: record.region,
      source: "rest-countries-v5"
    });
    if (!normalized.success) {
      return { ok: false, code: "INVALID_RESPONSE", error: "La respuesta carece de campos geográficos válidos." };
    }
    return { ok: true, data: normalized.data };
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { ok: false, code: "INVALID_RESPONSE", error: "REST Countries devolvió JSON inválido." };
    }
    return { ok: false, code: "NETWORK", error: "No se pudo solicitar la información a REST Countries." };
  }
}
