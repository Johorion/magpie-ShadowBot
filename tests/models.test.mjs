import assert from "node:assert/strict"
import test from "node:test"

import {
  MODEL_DEFS,
  MODEL_IDS,
  PROVIDER,
  PROVIDER_NAME,
  mergeModelRecord,
  modelsForCatalog,
  resolveModelId,
} from "../src/models.mjs"
import { SHADOWBOT_BASE_URL } from "../src/transport.mjs"

const EXPECTED_MODEL_IDS = ["deepseek-v4.1-flash", "glm-5.3-flash", "gpt-6-luna", "gpt-6.1-sol", "deepseek-v4.1-flash-1017", "deepseek-v4.1-flash-1017-magic"]
const RELAY_MODEL_IDS = ["deepseek-v4.1-flash", "glm-5.3-flash", "gpt-6-luna", "gpt-6.1-sol"]
const NATIVE_MODEL_IDS = ["deepseek-v4.1-flash-1017", "deepseek-v4.1-flash-1017-magic"]
const MODALITY_KEYS = ["text", "image", "audio", "video", "pdf"]

test("模型表就是 ShadowBot 云端的六个模型", () => {
  assert.deepEqual(
    MODEL_DEFS.map((modelDef) => modelDef.id),
    EXPECTED_MODEL_IDS,
  )
  assert.equal(PROVIDER, "shadowbot")
  assert.equal(PROVIDER_NAME, "影刀 ShadowBot")
  assert.equal(SHADOWBOT_BASE_URL, "https://api.winrobot360.com")
})

test("模型条目同时满足 config 与 provider 两种能力拼写", () => {
  const catalog = modelsForCatalog()
  assert.equal(Object.keys(catalog).length, EXPECTED_MODEL_IDS.length)
  for (const modelId of EXPECTED_MODEL_IDS) {
    const modelRecord = catalog[modelId]
    const modelDef = MODEL_DEFS.find((candidateModel) => candidateModel.id === modelId)
    assert.equal(modelRecord.id, modelId)
    assert.equal(modelRecord.api.id, modelId)
    assert.equal(modelRecord.api.url, SHADOWBOT_BASE_URL)
    assert.equal(modelRecord.api.npm, "@ai-sdk/openai-compatible")
    assert.equal("status" in modelRecord, false)
    assert.equal("cost" in modelRecord, false)
    assert.equal(modelRecord.tool_call, modelDef.toolcall)
    assert.equal(modelRecord.toolcall, modelDef.toolcall)
    assert.equal(modelRecord.temperature, modelDef.temperature)
    assert.equal(modelRecord.reasoning, modelDef.reasoning.length > 0)
    assert.equal(modelRecord.capabilities.toolcall, modelDef.toolcall)
    assert.equal(modelRecord.capabilities.temperature, modelDef.temperature)
    assert.equal(modelRecord.capabilities.reasoning, modelDef.reasoning.length > 0)
    assert.equal(modelRecord.capabilities.interleaved, false)
    assert.ok(Array.isArray(modelRecord.modalities.input))
    assert.ok(Array.isArray(modelRecord.modalities.output))
    for (const modalityKey of MODALITY_KEYS) {
      assert.equal(typeof modelRecord.capabilities.input[modalityKey], "boolean")
      assert.equal(typeof modelRecord.capabilities.output[modalityKey], "boolean")
    }
    assert.equal(modelRecord.capabilities.output.text, true)
    for (const disabledOutput of ["image", "audio", "video", "pdf"]) {
      assert.equal(modelRecord.capabilities.output[disabledOutput], false)
    }
  }
})

test("四个中转模型声明 tools 与 temperature，两个 native 模型如实降级", () => {
  const catalog = modelsForCatalog()
  for (const modelId of RELAY_MODEL_IDS) {
    const modelRecord = catalog[modelId]
    assert.equal(modelRecord.toolcall, true)
    assert.equal(modelRecord.tool_call, true)
    assert.equal(modelRecord.temperature, true)
    assert.notDeepEqual(modelRecord.variants, {})
  }
  for (const modelId of NATIVE_MODEL_IDS) {
    const modelRecord = catalog[modelId]
    assert.equal(modelRecord.toolcall, false)
    assert.equal(modelRecord.tool_call, false)
    assert.equal(modelRecord.temperature, false)
    assert.equal(modelRecord.reasoning, false)
    assert.equal(Object.hasOwn(modelRecord, "variants"), false)
  }
})

test("gpt-6-luna 的 none 推理档有对应 variant", () => {
  const catalog = modelsForCatalog()
  assert.deepEqual(catalog["gpt-6-luna"].variants.none, { reasoningEffort: "none" })
  assert.deepEqual(catalog["deepseek-v4.1-flash"].variants, {
    low: { reasoningEffort: "low" },
    high: { reasoningEffort: "high" },
    max: { reasoningEffort: "max" },
  })
})

test("图片能力按上游实测结果声明", () => {
  const catalog = modelsForCatalog()
  assert.equal(catalog["deepseek-v4.1-flash"].capabilities.input.image, true)
  assert.equal(catalog["glm-5.3-flash"].capabilities.input.image, true)
  assert.equal(catalog["gpt-6-luna"].capabilities.input.image, false)
  assert.equal(catalog["gpt-6.1-sol"].capabilities.input.image, false)
  assert.equal(catalog["gpt-6-luna"].capabilities.input.pdf, false)
})

test("modelsForCatalog 每次返回独立目录", () => {
  const firstCatalog = modelsForCatalog()
  const secondCatalog = modelsForCatalog()
  assert.notEqual(firstCatalog, secondCatalog)
  firstCatalog["deepseek-v4.1-flash"].name = "changed"
  assert.equal(secondCatalog["deepseek-v4.1-flash"].name, "DeepSeek V4.1 Flash")
})

test("mergeModelRecord 保留用户字段并补齐缺失字段", () => {
  const defaultModel = modelsForCatalog()["deepseek-v4.1-flash"]
  const mergedModel = mergeModelRecord(defaultModel, { name: "我的模型", limit: { context: 4096 } }, "deepseek-v4.1-flash")
  assert.equal(mergedModel.name, "我的模型")
  assert.equal(mergedModel.limit.context, 4096)
  assert.equal(mergedModel.limit.output, 384_000)
  assert.equal(mergedModel.tool_call, true)
  assert.equal(mergedModel.capabilities.input.image, true)
})

test("id 与显示名都能解析成真正的模型 id", () => {
  assert.deepEqual([...MODEL_IDS], MODEL_DEFS.map((modelDef) => modelDef.id))
  for (const modelDef of MODEL_DEFS) {
    assert.equal(resolveModelId(modelDef.id), modelDef.id)
    assert.equal(resolveModelId(modelDef.name), modelDef.id)
    assert.equal(resolveModelId(`shadowbot/${modelDef.id}`), modelDef.id)
  }
})

test("带中文全角括号与空格的显示名同样能解析", () => {
  assert.equal(resolveModelId("DeepSeek V4.1 Flash 1017（经典）"), "deepseek-v4.1-flash-1017")
  assert.equal(resolveModelId("deepseek-v4.1-flash-1017（经典）"), "deepseek-v4.1-flash-1017")
  assert.equal(resolveModelId("影刀指令助手（100 次额度）"), "deepseek-v4.1-flash-1017-magic")
  assert.equal(resolveModelId("影刀指令助手(100次额度)"), "deepseek-v4.1-flash-1017-magic")
  assert.equal(resolveModelId("  GLM 5.3 Flash  "), "glm-5.3-flash")
  assert.equal(resolveModelId("shadowbot/影刀指令助手（100 次额度）"), "deepseek-v4.1-flash-1017-magic")
})

test("未知模型名解析成空字符串，交给调用方报错", () => {
  assert.equal(resolveModelId("gpt-5-nonexistent"), "")
  assert.equal(resolveModelId(""), "")
  assert.equal(resolveModelId(undefined), "")
  assert.equal(resolveModelId("glm-9-ultra"), "")
})
