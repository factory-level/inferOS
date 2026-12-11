import type { ClassifierContext, ClassifierResult } from "@earendil-works/pi-ai";
import type { UserAiModelRecord } from "./storage-schema/user-storage.js";

export function localSubscription(env: Cloudflare.Env) {
  const url = env.INFERLAB_SUBSCRIPTION_URL;
  const token = env.INFERLAB_SUBSCRIPTION_TOKEN;
  if (env.WORKSHOP_ENVIRONMENT !== "development" || (!url && !token)) return null;
  if (!url || !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(url) ||
      !token || !/^[a-zA-Z0-9_-]{32,}$/.test(token)) {
    throw new Error("Invalid local subscription gateway configuration.");
  }
  return {url, token};
}

export const subscriptionModelIds = ["claude", "codex"] as const;

export function localSubscriptionModel(id: string): UserAiModelRecord {
  const providerId = id.endsWith("codex") ? "codex" : "claude";
  return {
    profile: {
      type: "agent",
      id: id.startsWith("decision-") ? `decision-${providerId}` : providerId,
      name: providerId === "claude" ? "Claude (host subscription)" : "Codex (host subscription)",
      description: "Local development subscription",
    },
    config: {
      provider: "ollama",
      model: providerId,
      apiToken: "",
      contextWindow: 64_000,
      outputLimit: 4096,
    },
  };
}

export async function localSubscriptionDecision(
    gateway: NonNullable<ReturnType<typeof localSubscription>>, provider: string,
    context: ClassifierContext): Promise<ClassifierResult> {
  const model = provider.endsWith("codex") ? "codex" : "claude";
  const result = {api: "openai-decisions", provider: "local-subscription", model,
    timestamp: Date.now()} as const;
  const number = {type: "number"};
  const object = (properties: Record<string, unknown>) => ({
    type: "object", additionalProperties: false, required: Object.keys(properties), properties,
  });
  const questions = Object.entries(context.questions);
  try {
    if (context.images?.length) throw new Error("Local decision model does not accept images.");
    const schema = object(Object.fromEntries(questions.map(([id, question]) => {
      if (question.type === "bool") return [id, object({probability: number})];
      if (question.type === "score") return [id, object({score: number, confidence: number})];
      return [id, object({
        choice: {type: "string", enum: Object.keys(question.criteria)},
        probabilities: object(Object.fromEntries(Object.keys(question.criteria).map(key => [key, number]))),
        confidence: number,
      })];
    })));
    const response = await fetch(`${gateway.url}/structured`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(90_000),
      headers: {authorization: `Bearer ${gateway.token}`, "content-type": "application/json"},
      body: JSON.stringify({provider: model, schema, prompt:
        `Answer each typed question about the state. Use confidence and probabilities from 0 to 1. Data follows.\n${JSON.stringify(context)}`}),
    });
    if (!response.ok) throw new Error(`Local decision gateway answered ${response.status}.`);
    const body = await response.json<{result: Record<string, Record<string, unknown>>}>();
    const valueInRange = (value: unknown, max = 1): value is number =>
      typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max;
    const answers: ClassifierResult["answers"] = {};
    for (const [id, question] of questions) {
      const entry = body.result?.[id];
      if (!entry) throw new Error("Local decision output omitted a question.");
      if (question.type === "bool" && valueInRange(entry.probability)) {
        answers[id] = {type: "bool", probability: entry.probability};
      } else if (question.type === "score" && valueInRange(entry.score, question.criteria.length - 1)
          && valueInRange(entry.confidence)) {
        answers[id] = {type: "score", score: entry.score, confidence: entry.confidence};
      } else if (question.type === "choice" && typeof entry.choice === "string" &&
          Object.hasOwn(question.criteria, entry.choice) && valueInRange(entry.confidence)) {
        const probabilities = entry.probabilities as Record<string, unknown> | null;
        const values: Record<string, number> = {};
        for (const key of Object.keys(question.criteria)) {
          const value = probabilities?.[key];
          if (!valueInRange(value)) throw new Error("Invalid local decision probabilities.");
          values[key] = value;
        }
        answers[id] = {type: "choice", choice: entry.choice, probabilities: values, confidence: entry.confidence};
      } else throw new Error("Local decision output did not match its question.");
    }
    return {...result, stopReason: "stop", answers};
  } catch {
    return {...result, stopReason: "error", answers: {}, errorMessage: "Local subscription decision failed."};
  }
}
