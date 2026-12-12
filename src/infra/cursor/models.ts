import type { ModelSelection } from "@cursor/sdk";

import type { CursorCatalogModel } from "./sdk.boundary.ts";

export type CursorModel = {
  id: string;
  displayName: string;
  selection: ModelSelection | null;
  efforts: readonly string[];
  unavailable: string | null;
};

export const cursorModels = (
  models: readonly CursorCatalogModel[],
): CursorModel[] => {
  const groups = new Map<string, CursorCatalogModel[]>();
  for (const model of models) {
    const group = groups.get(model.id) ?? [];
    group.push(model);
    groups.set(model.id, group);
  }

  return [...groups.values()].flatMap((group) => {
    const first = group[0];
    return first ? [toModel(first, group.length > 1)] : [];
  });
};

export const selectCursorModel = (
  models: readonly CursorCatalogModel[],
  id: string,
  effort?: string,
):
  | { selection: ModelSelection; reason: null }
  | { selection: null; reason: string } => {
  const entry = cursorModels(models).find((model) => model.id === id);
  if (!entry) return { selection: null, reason: "unknown_model" };
  if (!entry.selection)
    return { selection: null, reason: entry.unavailable ?? "unavailable" };
  if (effort === undefined) return { selection: entry.selection, reason: null };
  if (!entry.efforts.includes(effort))
    return { selection: null, reason: "unsupported_effort" };
  const model = models.find((candidate) => `cursor-${candidate.id}` === id);
  const selection = model && selectionForEffort(model, entry.selection, effort);
  return selection
    ? { selection, reason: null }
    : { selection: null, reason: "unsupported_effort" };
};

const toModel = (
  model: CursorCatalogModel,
  duplicate: boolean,
): CursorModel => {
  const id = `cursor-${model.id}`;
  if (duplicate)
    return {
      id,
      displayName: model.displayName,
      selection: null,
      efforts: [],
      unavailable: "duplicate_id",
    };
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(model.id))
    return {
      id,
      displayName: model.displayName,
      selection: null,
      efforts: [],
      unavailable: "invalid_id",
    };

  const defaults = (model.variants ?? []).filter(
    (variant) => variant.isDefault,
  );
  const params =
    defaults.length === 1
      ? (defaults[0]?.params.map((param) => ({ ...param })) ?? [])
      : [];
  if (
    defaults.length > 1 ||
    new Set(params.map((param) => param.id)).size !== params.length
  )
    return {
      id,
      displayName: model.displayName,
      selection: null,
      efforts: [],
      unavailable: "ambiguous_default",
    };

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
        id,
        displayName: model.displayName,
        selection: null,
        efforts: [],
        unavailable: "cost_unavailable",
      };
    const rest = params.filter((param) => param.id !== "optimize_for");
    rest.push({ id: "optimize_for", value: "cost" });
    const selection = { id: model.id, params: rest };
    return {
      id,
      displayName: `${model.displayName} (Cost)`,
      selection,
      efforts: availableEfforts(model, selection),
      unavailable: null,
    };
  }

  const selection: ModelSelection = {
    id: model.id,
    ...(params.length > 0 ? { params } : {}),
    ...(defaults[0]?.isMaxMode ? { maxMode: true } : {}),
  };
  return {
    id,
    displayName: model.displayName,
    selection,
    efforts: availableEfforts(model, selection),
    unavailable: null,
  };
};

const availableEfforts = (
  model: CursorCatalogModel,
  selection: ModelSelection,
) => {
  const parameters = (model.parameters ?? []).filter(
    (parameter) => parameter.id === "reasoning_effort",
  );
  const values =
    parameters.length === 1
      ? (parameters[0]?.values.map((value) => value.value) ?? [])
      : [];
  return values.filter(
    (value) =>
      EFFORTS.has(value) &&
      values.indexOf(value) === values.lastIndexOf(value) &&
      selectionForEffort(model, selection, value) !== null,
  );
};

const selectionForEffort = (
  model: CursorCatalogModel,
  selection: ModelSelection,
  effort: string,
): ModelSelection | null => {
  const params = (selection.params ?? []).filter(
    (param) => param.id !== "reasoning_effort",
  );
  params.push({ id: "reasoning_effort", value: effort });
  const variants = model.variants ?? [];
  if (variants.length === 0) {
    // Without variants, only a lone reasoning parameter has a supported combination.
    return params.length === 1 &&
      (model.parameters ?? []).every(
        (parameter) => parameter.id === "reasoning_effort",
      )
      ? { id: selection.id, params }
      : null;
  }

  const matches = variants.filter(
    (variant) =>
      variant.params.length === params.length &&
      params.every((param) =>
        variant.params.some(
          (candidate) =>
            candidate.id === param.id && candidate.value === param.value,
        ),
      ) &&
      new Set(variant.params.map((param) => param.id)).size ===
        variant.params.length,
  );
  if (matches.length !== 1) return null;
  return {
    id: selection.id,
    params,
    ...(matches[0]?.isMaxMode ? { maxMode: true } : {}),
  };
};

const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
