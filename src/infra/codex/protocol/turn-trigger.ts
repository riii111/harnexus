export const isManualTurnTrigger = (trigger: unknown): boolean =>
  trigger === "composer" ||
  trigger === "composer_queue" ||
  trigger === "composer_queue_run_now";

export const isAutomaticTurn = (params: Record<string, unknown>): boolean => {
  const trigger = params.turnTrigger;
  if (
    isManualTurnTrigger(trigger) ||
    (typeof trigger === "string" && /^(composer|remote)(_|$)/.test(trigger))
  )
    return false;
  return (
    (typeof params.parentTurnId === "string" &&
      params.parentTurnId.length > 0) ||
    (typeof params.toolOutput === "object" && params.toolOutput !== null) ||
    (typeof trigger === "string" && trigger.length > 0)
  );
};
