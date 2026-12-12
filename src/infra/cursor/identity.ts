export type CursorIdentity = {
  loginId: string;
  userId: number | null;
  teamId: number | null;
};

export const sameCursorIdentity = (a: CursorIdentity, b: CursorIdentity) =>
  a.loginId === b.loginId && a.userId === b.userId && a.teamId === b.teamId;
