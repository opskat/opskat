// frontend/src/extension/configSchema.ts
//
// manifest configSchema 的前端读法。后端 pkg/extension/config_schema.go 有同一份契约的
// Go 侧读法（属性名 / 必填项 / format:"password" 字段），两侧都只读 manifest，不各自
// 引入额外约定。

import type { ExtAuth } from "./types";

export interface ExtensionConfigProperty {
  type?: string;
  format?: string;
  enum?: string[];
  /** 与 enum 一一对应的显示标签（后端已按扩展语言翻译）；缺省时显示原值。 */
  enumLabels?: string[];
  /** 新建资产时预选的值。 */
  default?: string;
  title?: string;
  description?: string;
  placeholder?: string;
}

export interface ExtensionConfigSchema {
  type?: string;
  properties?: Record<string, ExtensionConfigProperty>;
  required?: string[];
  propertyOrder?: string[];
}

/**
 * 表单呈现的字段及其顺序：有 propertyOrder 时按它，只取其中已声明的属性；否则按声明顺序。
 * 保存校验的逐字段错误也按它判断能否落到字段上——没呈现的字段无处显示错误。
 */
export function formFields(schema?: ExtensionConfigSchema): [string, ExtensionConfigProperty][] {
  const properties = schema?.properties ?? {};
  const order = schema?.propertyOrder;
  if (!order) return Object.entries(properties);
  return order.filter((k) => Object.prototype.hasOwnProperty.call(properties, k)).map((k) => [k, properties[k]]);
}

/**
 * formFields 里当前该呈现的那些：属于某种认证方式的字段，只在 auth.selector 那个下拉选中
 * 该方式时呈现；不属于任何认证方式的字段始终呈现。没有 selector 的类型只有一种认证方式，
 * 字段全部呈现。
 */
export function visibleFields(
  schema: ExtensionConfigSchema | undefined,
  auth: ExtAuth | undefined,
  config: Record<string, unknown>
): [string, ExtensionConfigProperty][] {
  const fields = formFields(schema);
  if (!auth?.selector) return fields;
  const selected = String(config[auth.selector] ?? "");
  const ofAnyMethod = new Set(auth.groups.flatMap((g) => g.fields));
  const ofSelected = new Set(auth.groups.filter((g) => g.when === selected).flatMap((g) => g.fields));
  return fields.filter(([key]) => !ofAnyMethod.has(key) || ofSelected.has(key));
}

/** 返回 format:"password" 的属性名——它们保存前要经后端加密，展示时要打码。 */
export function passwordFields(schema?: ExtensionConfigSchema): string[] {
  const props = schema?.properties ?? {};
  return Object.entries(props)
    .filter(([, prop]) => prop.format === "password")
    .map(([name]) => name);
}

/** 声明了 default 的属性的默认值：新建资产的表单以它起步。 */
export function defaultValues(schema?: ExtensionConfigSchema): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, prop] of Object.entries(schema?.properties ?? {})) {
    if (prop.default !== undefined) out[name] = prop.default;
  }
  return out;
}

/** format:"model" 字段的值：供应商 ID 与模型 ID，与后端 extwire.ModelRef 的写法一致。 */
export function modelRef(providerId: number, model: string): string {
  return `${providerId}:${model}`;
}

/** modelRef 的反解：模型 ID 自身可以含冒号（如 qwen2.5:7b），只在第一个冒号处切开。 */
export function parseModelRef(ref: string): { providerId: number; model: string } | null {
  const i = ref.indexOf(":");
  if (i <= 0) return null;
  const providerId = Number(ref.slice(0, i));
  const model = ref.slice(i + 1);
  if (!Number.isInteger(providerId) || model === "") return null;
  return { providerId, model };
}

/** format:"model" 字段可选的一个 AI 供应商（AI store 里的供应商信息的子集）。 */
export interface ModelProvider {
  id: number;
  name: string;
  model?: string;
  models?: Array<{ id: string; displayName?: string }>;
}
