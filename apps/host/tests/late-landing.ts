import { Effect } from "effect";

export const lateLandings = () => {
  const armed: Array<(land: () => unknown) => void> = [];

  return {
    arm: Effect.sync(() => {
      let pending: (() => unknown) | undefined;
      armed.push((land) => {
        pending = land;
      });

      return Effect.promise(async () => {
        if (pending === undefined) {
          return false;
        }

        const land = pending;
        pending = undefined;
        await land();

        return true;
      });
    }),
    next: () => armed.shift(),
  };
};
