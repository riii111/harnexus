import type { EffortLevel } from "@anthropic-ai/claude-agent-sdk";

import {
  type ClaudeModel,
  type EffortRule,
  isClaudeModel,
  type ModelCatalog,
} from "../../infra/claude/models.ts";
import type { CursorModel } from "../../infra/cursor/models.ts";

export const withClaudeModels = (
  result: Record<string, unknown>,
  { offered, retired }: ReturnType<ModelCatalog["models"]>,
  rule: EffortRule,
) => {
  const data = result.data;
  // Claude models join the last page only, so a paging client sees each once.
  if (!Array.isArray(data) || (result.nextCursor ?? null) !== null) {
    return { result, collisions: [] };
  }

  const served: unknown[] = data;
  const listed = new Set(served.map((model) => modelId(model)));
  const models = [
    ...offered.map((model) => ({ model, hidden: false })),
    // A retired model is listed hidden, so the app can still name the model of a thread already on it.
    ...retired.map((model) => ({ model, hidden: true })),
  ];
  // A server id with the Claude prefix is reported, since requests for it go to Claude.
  const collisions = served
    .map((model) => modelId(model))
    .filter((id) => isClaudeModel(id));
  const added = models
    .filter(({ model }) => !listed.has(model.id))
    .map(({ model, hidden }) =>
      modelEntry(model, hidden, rule(model.id, null)),
    );
  return { result: { ...result, data: [...served, ...added] }, collisions };
};

export const shownEffort = (effort: EffortLevel | null) =>
  effort ?? NO_EFFORT_ENTRY;

export const withCursorModels = (
  result: Record<string, unknown>,
  models: readonly CursorModel[],
) => {
  if (!Array.isArray(result.data) || (result.nextCursor ?? null) !== null)
    return result;
  const served: unknown[] = result.data;
  const listed = new Set(served.map(modelId));
  const added = models
    .filter((model) => !listed.has(model.id))
    .map((model) => ({
      id: model.id,
      model: model.id,
      displayName: model.displayName.endsWith(" (Cursor)")
        ? model.displayName
        : `${model.displayName} (Cursor)`,
      description: "Cursor",
      upgrade: null,
      upgradeInfo: null,
      availabilityNux: null,
      modelSpecialty: null,
      hidden: model.selection === null,
      supportedReasoningEfforts:
        model.efforts.length === 0
          ? [
              {
                reasoningEffort: NO_EFFORT_ENTRY,
                description: `${model.displayName} does not use effort levels`,
              },
            ]
          : model.efforts.map((effort) => ({
              reasoningEffort: effort,
              description: effort,
            })),
      defaultReasoningEffort: defaultCursorEffort(model),
      inputModalities: ["text"],
      supportsPersonality: false,
      multiAgentVersion: null,
      additionalSpeedTiers: [],
      serviceTiers: [],
      defaultServiceTier: null,
      availableAccessPrograms: null,
      isDefault: false,
    }));

  // Cursor supplies no family field. Use the name before the first space or hyphen for display only.
  const families = new Map<string, typeof added>();
  for (const entry of added) {
    const family =
      entry.displayName.trimStart().split(/[\s-]/, 1)[0]?.toLowerCase() ?? "";
    const group = families.get(family);
    if (group) group.push(entry);
    else families.set(family, [entry]);
  }

  const grouped = [...families.values()].flat();
  return { ...result, data: [...served, ...grouped] };
};

const defaultCursorEffort = (model: CursorModel) => {
  const selected = model.selection?.params?.find(
    (param) => param.id === "reasoning_effort",
  )?.value;
  return selected !== undefined && model.efforts.includes(selected)
    ? selected
    : model.efforts.includes("medium")
      ? "medium"
      : (model.efforts[0] ?? NO_EFFORT_ENTRY);
};

const modelEntry = (
  { id, displayName, description, efforts }: ClaudeModel,
  hidden: boolean,
  defaultEffort: EffortLevel | null,
) => ({
  id,
  model: id,
  upgrade: null,
  upgradeInfo: null,
  availabilityNux: null,
  displayName,
  description,
  modelSpecialty: null,
  hidden,
  supportedReasoningEfforts: reasoningEfforts(displayName, efforts),
  defaultReasoningEffort: shownEffort(defaultEffort),
  // The app lets the user attach images only to a model that lists them; every Claude model reads images.
  inputModalities: ["text", "image"],
  supportsPersonality: false,
  multiAgentVersion: null,
  additionalSpeedTiers: [],
  serviceTiers: [],
  defaultServiceTier: null,
  availableAccessPrograms: null,
  isDefault: false,
});

const reasoningEfforts = (
  displayName: string,
  efforts: readonly EffortLevel[],
) =>
  // The app offers only listed levels, so a model without effort still lists one to keep the picker usable.
  efforts.length === 0
    ? [
        {
          reasoningEffort: NO_EFFORT_ENTRY,
          description: `${displayName} does not use effort levels`,
        },
      ]
    : efforts.map((effort) => ({
        reasoningEffort: effort,
        description: EFFORT_DESCRIPTIONS[effort],
      }));

const modelId = (model: unknown) =>
  typeof model === "object" && model !== null && "id" in model
    ? model.id
    : undefined;

const NO_EFFORT_ENTRY: EffortLevel = "medium";

// Worded after the SDK's EffortLevel documentation.
const EFFORT_DESCRIPTIONS: Record<EffortLevel, string> = {
  low: "Minimal thinking, fastest responses",
  medium: "Moderate thinking",
  high: "Deep reasoning",
  xhigh: "Deeper than high",
  max: "Maximum effort",
};
