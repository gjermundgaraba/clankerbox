const mode = () => {
  if (process.env["CLANKERBOX_LIVE"] !== "1") {
    return "off";
  }

  return process.env["CLANKERBOX_LIVE_LIST_ONLY"] === "1"
    ? "inventory"
    : "full";
};

export const liveMode = mode();
