/** 2.x 在解析代理模型时会拒绝目录中不存在的 variant。 */
export interface CatalogModelInfo {
  variants?: unknown;
  /** 原生模型可以覆盖 provider 的包。老版本目录使用 api.package。 */
  package?: string;
  api?: { package?: string };
}

interface ModelEditor {
  get?(providerID: string, modelID: string): CatalogModelInfo | undefined;
  update?(providerID: string, modelID: string, fn: (draft: CatalogModelInfo) => void): void;
  provider?: {
    get?(providerID: string): { provider?: { package?: string } } | undefined;
  };
}

/** ctx.model.transform 直接传入编辑器，旧 ctx.catalog.transform 使用 model 子对象。 */
export interface VariantBackfillCatalog extends ModelEditor {
  model?: ModelEditor;
}

export interface DeclaredVariant {
  providerID: string;
  modelID: string;
  variant: string;
}

/** 旧版 AI SDK 目录使用原始请求体。 */
export function buildVariantBody(
  apiPackage: string | undefined,
  variant: string,
): Record<string, unknown> {
  if (apiPackage === '@ai-sdk/openai-compatible') {
    return { reasoning_effort: variant };
  }
  if (apiPackage === '@ai-sdk/openai') {
    return { reasoning: { effort: variant } };
  }
  if (apiPackage === '@ai-sdk/anthropic') {
    return { output_config: { effort: variant } };
  }
  return {};
}

/** 原生 provider 由宿主把 settings 转为对应协议的请求体。 */
function variantOverlay(pkg: string | undefined, variant: string) {
  switch (pkg) {
    case '@opencode/ai/providers/openai':
    case '@opencode/ai/providers/openai-compatible':
      return { settings: { reasoningEffort: variant } };
    case '@opencode/ai/providers/anthropic':
      return { settings: { effort: variant } };
    default: {
      const body = buildVariantBody(pkg, variant);
      return Object.keys(body).length ? { body } : undefined;
    }
  }
}

function hasVariant(variants: unknown, id: string): boolean {
  return Array.isArray(variants) && variants.some((entry) => entry?.id === id);
}

export function backfillVariants(
  catalog: VariantBackfillCatalog,
  declared: DeclaredVariant[],
  onDiag?: (message: string) => void,
): void {
  const editor = catalog.get && catalog.update ? catalog : catalog.model;
  if (!editor?.get || !editor.update) {
    if (declared.length) onDiag?.('variant 补齐跳过，模型目录缺少 get/update');
    return;
  }

  for (const { providerID, modelID, variant } of declared) {
    const key = `${providerID}/${modelID}#${variant}`;
    try {
      // update 是 upsert。模型不存在时绝不能创建空条目。
      const existing = editor.get(providerID, modelID);
      if (!existing) {
        onDiag?.(`variant 补齐跳过（模型不在目录）: ${key}`);
        continue;
      }
      if (hasVariant(existing.variants, variant)) continue;

      const pkg = existing.package ?? existing.api?.package ?? editor.provider?.get?.(providerID)?.provider?.package;
      editor.update(providerID, modelID, (draft) => {
        if (hasVariant(draft.variants, variant)) return;
        const overlay = variantOverlay(draft.package ?? draft.api?.package ?? pkg, variant);
        if (!overlay) onDiag?.(`variant 补齐缺 api.package 或不支持该包，档位不会生效: ${key}`);
        const list = Array.isArray(draft.variants) ? draft.variants : [];
        draft.variants = [...list, { id: variant, headers: {}, body: {}, ...overlay }];
      });
    } catch (error) {
      onDiag?.(`variant 补齐失败 ${key}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
