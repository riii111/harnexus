export const reservationKey = (raw: string): string | null => {
  if (raw !== raw.trim()) return null;
  const manual = /^manual:([a-z0-9-]+)$/i.exec(raw);
  if (manual) return `manual:${manual[1]!.toLowerCase()}`;
  const issue =
    /^(?:gh:)?([a-z0-9-]+)\/([a-z0-9_.-]+)#([1-9][0-9]*)$/i.exec(raw) ??
    /^https:\/\/github\.com\/([a-z0-9-]+)\/([a-z0-9_.-]+)\/issues\/([1-9][0-9]*)\/?$/i.exec(
      raw,
    );
  if (!issue) return null;
  return `gh:${issue[1]!.toLowerCase()}/${issue[2]!.toLowerCase()}#${issue[3]}`;
};

export const reservationTaskId = (key: string): string | null => {
  const canonical = reservationKey(key);
  if (canonical === null) return null;
  return canonical.startsWith("gh:")
    ? canonical.slice(3)
    : `manual/${canonical.slice(7)}`;
};
