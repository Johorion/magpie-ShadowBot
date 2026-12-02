import { SHADOWBOT_BASE_URL } from "./transport.mjs"

export const PROVIDER = "shadowbot"
export const PROVIDER_NAME = "影刀 ShadowBot"
export const PROVIDER_SDK = "@ai-sdk/openai-compatible"

const MODEL_DEFINITIONS = [
  {
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    context: 1_000_000,
    output: 384_000,
    reasoning: ["low", "high", "max"],
    temperature: true,
    toolcall: true,
    image: true,
    video: false,
    pdf: false,
    native: false,
  },
  {
    id: "glm-5.3-flash",
    name: "GLM 5.3 Flash",
    context: 1_000_000,
    output: 131_072,
    reasoning: ["low", "high", "max"],
    temperature: true,
    toolcall: true,
    image: true,
    video: true,
    pdf: false,
    native: false,
  },
  {
    id: "gpt-6-luna",
    name: "GPT6 Luna",
    context: 1_050_000,
    output: 128_000,
    reasoning: ["none", "low", "medium", "high", "xhigh", "max"],
    temperature: true,
    toolcall: true,
    image: false,
    video: false,
    pdf: false,
    native: false,
  },
  {
    id: "gpt-6.1-sol",
    name: "GPT6.1 Sol",
    context: 1_050_000,
    output: 128_000,
    reasoning: ["low", "medium", "high", "xhigh", "max"],
    temperature: true,
    toolcall: true,
    image: false,
    video: false,
    pdf: false,
    native: false,
  },
  {
    id: "deepseek-v4.1-flash-1017",
    name: "DeepSeek V4.1 Flash 1017（经典）",
    context: 1_000_000,
    output: 384_000,
    reasoning: [],
    temperature: false,
    toolcall: false,
    image: false,
    video: false,
    pdf: false,
    native: true,
  },
  {
    id: "deepseek-v4.1-flash-1017-magic",
    name: "影刀指令助手（100 次额度）",
    context: 1_000_000,
    output: 384_000,
    reasoning: [],
    temperature: false,
    toolcall: false,
    image: false,
    video: false,
    pdf: false,
    native: true,
  },
]

export const MODEL_DEFS = Object.freeze(
  MODEL_DEFINITIONS.map((modelDef) => Object.freeze({ ...modelDef, reasoning: Object.freeze([...modelDef.reasoning]) })),
)

const BRACKET_PATTERN = /[（(][^）)]*[）)]/gu
const MODEL_KEY_STRIPPER = /[\s()（）[\]【】·.,:：/\\_]+/gu

export function modelKeyOf(rawModelId) {
  return String(rawModelId ?? "")
    .trim()
    .replace(/^[a-z0-9_-]+\//iu, "")
    .toLowerCase()
    .replace(MODEL_KEY_STRIPPER, "")
}

function modelAliasKeys(modelDef) {
  const aliasKeys = new Set([modelDef.id, modelDef.name])
  for (const aliasText of [...aliasKeys]) aliasKeys.add(aliasText.replace(BRACKET_PATTERN, "").trim())
  return [...aliasKeys].filter(Boolean)
}

const MODEL_ALIAS_MAP = new Map()
for (const modelDef of MODEL_DEFS) {
  for (const aliasKey of modelAliasKeys(modelDef)) {
    const normalizedKey = modelKeyOf(aliasKey)
    if (normalizedKey && !MODEL_ALIAS_MAP.has(normalizedKey)) MODEL_ALIAS_MAP.set(normalizedKey, modelDef.id)
  }
}

export const MODEL_IDS = Object.freeze(MODEL_DEFS.map((modelDef) => modelDef.id))

export function resolveModelId(rawModelId) {
  const rawText = String(rawModelId ?? "").trim()
  if (!rawText) return ""
  if (MODEL_IDS.includes(rawText)) return rawText
  const directHit = MODEL_ALIAS_MAP.get(modelKeyOf(rawText))
  if (directHit) return directHit
  const withoutBrackets = rawText.replace(BRACKET_PATTERN, "").trim()
  return MODEL_ALIAS_MAP.get(modelKeyOf(withoutBrackets)) || ""
}

function variantsOf(reasoningLevels) {
  const variants = {}
  for (const effort of reasoningLevels) variants[effort] = { reasoningEffort: effort }
  return variants
}

function inputModalitiesOf({ image, video, pdf }) {
  return ["text", ...(image ? ["image"] : []), ...(video ? ["video"] : []), ...(pdf ? ["pdf"] : [])]
}

function modelEntry({
  id,
  name,
  context = 0,
  output = 0,
  reasoning = [],
  temperature = false,
  toolcall = false,
  image = false,
  video = false,
  pdf = false,
}) {
  const variants = variantsOf(reasoning)
  const supportsAttachments = image || video || pdf
  const supportsReasoning = reasoning.length > 0
  return {
    id,
    name: name || id,
    api: { id, url: SHADOWBOT_BASE_URL, npm: PROVIDER_SDK },
    status: "active",
    ...(Object.keys(variants).length > 0 ? { variants } : {}),
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context, output },
    modalities: { input: inputModalitiesOf({ image, video, pdf }), output: ["text"] },
    reasoning: supportsReasoning,
    attachment: supportsAttachments,
    tool_call: toolcall,
    toolcall,
    temperature,
    capabilities: {
      temperature,
      reasoning: supportsReasoning,
      toolcall,
      attachment: supportsAttachments,
      input: { text: true, image, audio: false, video, pdf },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
  }
}

export function modelsForCatalog() {
  const catalog = {}
  for (const modelDef of MODEL_DEFS) catalog[modelDef.id] = modelEntry(modelDef)
  return catalog
}

export function mergeModelRecord(defaultModel, userModel, modelId) {
  const mergedVariants = userModel?.variants ?? defaultModel?.variants ?? {}
  const mergedModel = {
    ...defaultModel,
    ...userModel,
    id: modelId,
    api: { ...defaultModel.api, ...userModel?.api },
    cost: {
      ...defaultModel.cost,
      ...userModel?.cost,
      cache: { ...defaultModel.cost.cache, ...userModel?.cost?.cache },
    },
    limit: { ...defaultModel.limit, ...userModel?.limit },
    modalities: { ...defaultModel.modalities, ...userModel?.modalities },
    capabilities: {
      ...defaultModel.capabilities,
      ...userModel?.capabilities,
      input: { ...defaultModel.capabilities.input, ...userModel?.capabilities?.input },
      output: { ...defaultModel.capabilities.output, ...userModel?.capabilities?.output },
    },
  }
  if (Object.keys(mergedVariants).length > 0) mergedModel.variants = mergedVariants
  else delete mergedModel.variants
  return mergedModel
}
