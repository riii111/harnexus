import { isClaudeModel } from "../../infra/claude/models.ts";

export const isCursorModel = (model: unknown): model is string =>
  typeof model === "string" && model.startsWith("cursor-");

export const isBridgeModel = (model: unknown): model is string =>
  isClaudeModel(model) || isCursorModel(model);
