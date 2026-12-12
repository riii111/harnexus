import type { ModelListItem, ModelSelection } from "@cursor/sdk";

export type CursorModel = {
  id: string;
  displayName: string;
  selection: ModelSelection | null;
  efforts: readonly string[];
  unavailable: string | null;
};

export const cursorModels = (
  models: readonly ModelListItem[],
): CursorModel[] => {
  const counts = new Map<string, number>();
  for (const model of models)
    counts.set(model.id, (counts.get(model.id) ?? 0) + 1);
  return models.map((model) => toModel(model, counts.get(model.id) !== 1));
};

export const selectCursorModel = (
  models: readonly ModelListItem[],
  id: string,
  effort?: string,
):
  | { selection: ModelSelection; reason: null }
  | { selection: null; reason: string } => {
  const entries = cursorModels(models);
  const index = entries.findIndex((entry) => entry.id === id);
  const entry = entries[index];
  if (!entry) return { selection: null, reason: "unknown_model" };
  if (!entry.selection)
    return { selection: null, reason: entry.unavailable ?? "unavailable" };
  if (effort === undefined) return { selection: entry.selection, reason: null };
  if (!entry.efforts.includes(effort))
    return { selection: null, reason: "unsupported_effort" };
  const model = models[index];
  if (!model) return { selection: null, reason: "unknown_model" };
  const params = (entry.selection.params ?? []).filter(
    (param) => param.id !== "reasoning_effort",
  );
  params.push({ id: "reasoning_effort", value: effort });
  const { maxMode: _maxMode, ...base } = entry.selection;
  return { selection: { ...base, params }, reason: null };
};

const toModel = (model: ModelListItem, duplicate: boolean): CursorModel => {
  const unavailable = duplicate
    ? "duplicate_id"
    : !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(model.id)
      ? "invalid_id"
      : null;
  const defaults = (model.variants ?? []).filter(
    (variant) => variant.isDefault,
  );
  const params =
    defaults.length === 1
      ? (defaults[0]?.params.map((param) => ({ ...param })) ?? [])
      : [];
  const ambiguous =
    defaults.length > 1 ||
    new Set(params.map((param) => param.id)).size !== params.length;
  const effortParams = (model.parameters ?? []).filter(
    (parameter) => parameter.id === "reasoning_effort",
  );
  const values =
    effortParams.length === 1
      ? (effortParams[0]?.values.map((value) => value.value) ?? [])
      : [];
  const efforts = values.filter(
    (value) =>
      EFFORTS.has(value) && values.indexOf(value) === values.lastIndexOf(value),
  );
  if (model.id === "auto-smart") {
    const parameters = (model.parameters ?? []).filter(
      (parameter) => parameter.id === "optimize_for",
    );
    const costs =
      parameters.length === 1
        ? parameters[0]?.values.filter((value) => value.value === "cost").length
        : 0;
    if (costs !== 1)
      return {
        id: `cursor-${model.id}`,
        displayName: model.displayName,
        selection: null,
        efforts: [],
        unavailable: "cost_unavailable",
      };
    const rest = params.filter((param) => param.id !== "optimize_for");
    rest.push({ id: "optimize_for", value: "cost" });
    return {
      id: `cursor-${model.id}`,
      displayName: `${model.displayName} (Cost)`,
      selection:
        unavailable || ambiguous ? null : { id: model.id, params: rest },
      efforts,
      unavailable: unavailable ?? (ambiguous ? "ambiguous_default" : null),
    };
  }

  return {
    id: `cursor-${model.id}`,
    displayName: model.displayName,
    selection:
      unavailable || ambiguous
        ? null
        : {
            id: model.id,
            ...(params.length > 0 ? { params } : {}),
            ...(defaults[0]?.isMaxMode ? { maxMode: true } : {}),
          },
    efforts,
    unavailable: unavailable ?? (ambiguous ? "ambiguous_default" : null),
  };
};

const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
