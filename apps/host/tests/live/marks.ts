export const liveHostId = (run: string) => `0live-${run}`;

export const liveRun = (run: string | undefined): boolean =>
  run !== undefined && /^0live-[0-9a-f]+$/u.test(run);

export const runOfLabel = (host: string | undefined): string | undefined =>
  liveRun(host) ? host : undefined;
