import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

import { Result } from "better-result";

export const readAutonomyRequest = (path: string) =>
  Result.try({
    try: () => {
      const fd = openSync(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = fstatSync(fd);
        if (
          !stat.isFile() ||
          stat.uid !== process.getuid?.() ||
          (stat.mode & 0o777) !== 0o600 ||
          stat.size > 131072
        )
          throw new Error(
            "request must be an owned 0600 regular file of at most 128 KiB",
          );
        const buffer = Buffer.alloc(131073);
        let count = 0;
        while (count < buffer.length) {
          const read = readSync(
            fd,
            buffer,
            count,
            buffer.length - count,
            count,
          );
          if (read === 0) break;
          count += read;
        }

        if (count > 131072) throw new Error("request exceeds 128 KiB");
        return buffer.subarray(0, count).toString("utf8");
      } finally {
        closeSync(fd);
      }
    },
    catch: () =>
      new Error(
        "request must be an owned 0600 regular file of at most 128 KiB to keep its contents private; create it with umask 077",
      ),
  });
