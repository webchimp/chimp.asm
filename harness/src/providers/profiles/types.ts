// Perfil de un proveedor compatible con OpenAI (spec SP5 §5.4): lo que cambia de un proveedor a otro y que el cliente
// genérico (providers/openai-compat.ts) consulta. Un perfil no hace red: recibe `get` para /models y /key.
import type { ErrorClass, GenRequest, ModelInfo, PrivacyLevel } from "../types"

export interface ProviderProfile {
  /** Id estable del proveedor ("openrouter"): va en origin, en extras.key y en el consentimiento. */
  id: string
  /** URL base de la API (sin la diagonal final); su host es el único al que viaja la llave. */
  baseUrl: string
  /** Encabezados fijos de cada petición (atribución, versión de la API). */
  headers?: Record<string, string>
  /** Política de datos de un modelo según el nivel del proyecto (el proveedor puede prometer no entrenar). */
  dataPolicy(model: string, level: PrivacyLevel): "no-train" | "trains"
  /** Parámetros del cuerpo que este proveedor rechaza: se quitan antes de mandar. */
  dropParams: string[]
  /** Cómo se pide el razonamiento y qué campos del mensaje hay que regresarle intactos (extras). `aux`: el razonamiento
   * más bajo que acepta el proveedor, para los pedidos auxiliares (el resumen tiene 1,024 tokens de salida y un modelo que
   * razona puede gastarlos todos antes de escribirlo); sin él, los de `params` apagado. `info`: lo que se sabe del modelo
   * (/models o el catálogo), p. ej. reasoningMandatory. */
  reasoning: {
    params?: (on: boolean, model: string, info?: Partial<ModelInfo>) => Record<string, unknown>
    aux?: (model: string, info?: Partial<ModelInfo>) => Record<string, unknown>
    extrasFields: string[]
  }
  /** Límites publicados del plan gratuito (para el limitador). */
  limits: { rpm?: number; rpd?: number; tpmPerRequest?: number; rpdByModel?: Record<string, number> }
  /** Clasifica una respuesta de error (status, encabezados, cuerpo ya parseado si era JSON). */
  parseError(status: number, headers: Headers, body: unknown, now: number): ErrorClass
  /** Modelos usables (con `get` relativo a baseUrl, por la salida única con purpose "catalog"). */
  catalog(get: (path: string) => Promise<unknown>): Promise<ModelInfo[]>
  /** Campos extra del cuerpo según la petición y el nivel (p. ej. data_collection: "deny" en no-train). */
  requestExtras?(req: GenRequest, level: PrivacyLevel): Record<string, unknown>
  /** Firma de relleno para las llamadas de otro modelo en el turno en curso (TranslateOptions.fillerSignature); sin
   * ella, ante el 400 de historial ajeno se aplana (spec §4.4). Solo Gemini. */
  fillerSignature?: string
  /** Formato de ids de llamada que exige el proveedor (la conversación guarda los suyos). */
  idFormat?: (n: number) => string
  /** parallel_tool_calls para este modelo; undefined = no mandar el parámetro. */
  parallelToolCalls?: (model: string) => boolean | undefined
  /** Momento (ms epoch) en que se reinicia la cuota diaria, si el proveedor no lo dice en el error. */
  dailyResetAt?: (now: number) => number
  /** Cuota diaria restante de la llave (GET /key en OpenRouter). */
  keyInfo?(get: (path: string) => Promise<unknown>): Promise<{ rpdLimit?: number; rpdRemaining?: number }>
}
