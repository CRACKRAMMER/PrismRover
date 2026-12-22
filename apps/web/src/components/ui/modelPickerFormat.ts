export interface ModelPickerChipInput {
  isApi: boolean;
  driver?: string;
  providerLabel: string;
  profileName?: string;
  instanceName?: string;
  /** True when this driver has multiple named instances or an explicit non-default instance. */
  useNamedInstanceFormat?: boolean;
  model?: string;
  supportsModel: boolean;
  effort?: string;
  fallbackModelLabel: string;
  /** Set when the selected provider/instance is temporarily unavailable or offline. */
  unavailable?: boolean;
}

export interface ModelPickerChipDisplay {
  prefix: string;
  modelSegment?: string;
  fullLabel: string;
  summary: string;
  unavailable: boolean;
}

/**
 * Formats the bottom-right ModelPicker chip display.
 *
 * - For API profiles (`isApi === true`):
 *   - Non-empty profile name -> `api/<name>/<model>`
 *   - Empty/missing profile name -> `api/<model>` (never `api//<model>`)
 * - For multi-instance / named CLI instances (`useNamedInstanceFormat === true` and `instanceName` non-empty):
 *   - `<driver>/<instanceName>/<model>` (e.g. `codex/公司/gpt-5.3-codex`)
 * - For single default CLI/ACP providers:
 *   - Preserves concise `<providerLabel>/<model>` (or `<providerLabel>` when model selection is unsupported).
 */
export function formatModelPickerChip(
  input: ModelPickerChipInput,
): ModelPickerChipDisplay {
  const cleanModel = (input.model ?? "").trim() || input.fallbackModelLabel;
  const unavailable = !!input.unavailable;
  if (input.isApi) {
    const cleanProfile = (input.profileName ?? "").trim();
    const prefix = cleanProfile ? `api/${cleanProfile}` : "api";
    const fullLabel = `${prefix}/${cleanModel}`;
    return {
      prefix,
      modelSegment: cleanModel,
      fullLabel,
      summary: input.effort ? `${fullLabel} ${input.effort}` : fullLabel,
      unavailable,
    };
  }
  const cleanInstance = (input.instanceName ?? "").trim();
  const cleanDriver = (input.driver ?? "").trim() || (input.providerLabel ?? "").trim();
  const prefix =
    input.useNamedInstanceFormat && cleanInstance
      ? `${cleanDriver}/${cleanInstance}`
      : (input.providerLabel ?? "").trim();
  const showModel = input.supportsModel || !!(input.model ?? "").trim();
  const modelSegment = showModel ? cleanModel : undefined;
  const fullLabel = modelSegment ? `${prefix}/${modelSegment}` : prefix;
  return {
    prefix,
    modelSegment,
    fullLabel,
    summary: input.effort ? `${fullLabel} ${input.effort}` : fullLabel,
    unavailable,
  };
}

/**
 * Implements T3 Code's `retainedModelWhileProviderLocked` semantics:
 * When the current thread's provider or named instance is temporarily missing/offline,
 * retains the selected model label instead of resetting or flickering blank, while
 * signaling `unavailable: true` so the chip can render a subtle status badge.
 */
export function resolveRetainedModelState(input: {
  provider: string;
  selectedModel?: string;
  selectedInstanceId?: string;
  providerAvailable: boolean;
  instanceExists: boolean;
  detectedDefault?: string;
  fallbackModelLabel: string;
}): { model: string; unavailable: boolean } {
  const explicit = (input.selectedModel ?? "").trim();
  const detected = (input.detectedDefault ?? "").trim();
  const hasExplicitInstance = !!(input.selectedInstanceId ?? "").trim();
  const unavailable =
    !input.providerAvailable || (hasExplicitInstance && !input.instanceExists);
  const model = explicit || detected || input.fallbackModelLabel;
  return { model, unavailable };
}

/**
 * Formats an API model option's compact display label for pickers and selectors.
 */
export function formatApiModelLabel(
  profileName: string | undefined,
  modelId: string,
): string {
  const cleanProfile = (profileName ?? "").trim();
  const cleanModel = modelId.trim();
  if (!cleanModel) {
    return cleanProfile ? `api/${cleanProfile}` : "api";
  }
  return cleanProfile ? `api/${cleanProfile}/${cleanModel}` : `api/${cleanModel}`;
}

/**
 * Matches a model dropdown option against the user's filter query, including the
 * composite `api/<name>/<model>` and `<driver>/<instance>/<model>` forms.
 */
export function matchesModelSearch(
  option: { id: string; name?: string; profileName?: string; instanceName?: string },
  query: string,
  isApi: boolean,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const parts = [
    option.id,
    option.name ?? "",
    option.profileName ?? "",
    option.instanceName ?? "",
  ];
  if (isApi) {
    parts.push("api", formatApiModelLabel(option.profileName, option.id));
    if (option.id.trim()) {
      parts.push(`api/${option.id.trim()}`);
    }
  }
  return parts.join(" ").toLowerCase().includes(needle);
}
