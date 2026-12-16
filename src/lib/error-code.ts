export const errorCode = (value: unknown) =>
  typeof value === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value)
    ? value
    : null;

export const leadingErrorCode = (text: string | null | undefined) =>
  errorCode(/^\[([^\]]{1,64})\]/.exec(text ?? "")?.[1]);
