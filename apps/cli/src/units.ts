import { Invalid } from "@gjermundgaraba/clankerbox-sdk";
import { DateTime, Duration, Effect } from "effect";

export const spans: ReadonlyArray<readonly [unit: string, seconds: number]> = [
  ["d", 86_400],
  ["h", 3600],
  ["m", 60],
  ["s", 1],
];

const durationPattern = new RegExp(
  `^${spans.map(([unit]) => `(?:(\\d+)${unit})?`).join("")}$`,
  "u"
);

export const parseSeconds = (
  flag: string,
  text: string
): Effect.Effect<number, Invalid> => {
  const amounts = durationPattern.exec(text)?.slice(1);

  if (
    amounts === undefined ||
    amounts.every((amount) => amount === undefined)
  ) {
    return Effect.fail(
      new Invalid({
        message: `${flag} ${JSON.stringify(text)} isn't a duration: write it in d, h, m and s, such as 90s or 1h30m`,
      })
    );
  }

  const seconds = spans.reduce(
    (sum, [, size], index) => sum + Number(amounts[index] ?? 0) * size,
    0
  );

  return Number.isSafeInteger(seconds) && seconds > 0
    ? Effect.succeed(seconds)
    : Effect.fail(
        new Invalid({
          message: `${flag} ${JSON.stringify(text)} is out of range: write at least 1s`,
        })
      );
};

export const formatSeconds = (seconds: number): string => {
  let left = seconds;
  let text = "";

  for (const [unit, size] of spans) {
    const amount = Math.floor(left / size);

    if (amount > 0) {
      text += `${amount}${unit}`;
      left -= amount * size;
    }
  }

  return text;
};

export const age = (createdAt: DateTime.Utc, now: DateTime.Utc): string => {
  const seconds = Math.max(
    0,
    Math.floor(Duration.toSeconds(DateTime.distance(createdAt, now)))
  );

  const [unit, size] = spans.find(([, span]) => seconds >= span) ?? ["s", 1];

  return `${Math.floor(seconds / size)}${unit}`;
};
