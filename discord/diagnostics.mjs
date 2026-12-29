const from = "@absolutejs/meeting-discord";
const targets = [
  {
    from,
    name: "createDiscordMeetingSource",
    methods: ["on", "speak", "sendChat", "stop", "setLeaveWhenAloneMs"],
  },
  { from, name: "createDiscordMeetingSourceFactory" },
  { from, name: "stereoToMono" },
];
function inspectMeetingDiscord(r, { unknown, absent }) {
  const { call: c, get, errors, warnings, pending, prod } = r;
  const input = get("$self");
  const timer = (k, value, min = 1) => {
    if (value === unknown) pending.add(k);
    else if (!Number.isSafeInteger(value) || value < min || value > 2147483647)
      errors.add(
        "Set " + k + " to an integer from " + min + " through 2147483647",
      );
  };
  if (c.name === "stereoToMono") {
    if (input === unknown && !r.structured("$self"))
      pending.add("stereo PCM buffer");
    else errors.add("Supply a Buffer of complete stereo PCM frames");
    return;
  }
  switch (c.method) {
    case "on": {
      if (input === unknown) pending.add("event");
      else if (
        !["participant", "audio", "chat", "end", "error"].includes(input)
      )
        errors.add("Use a meeting source event");
      const handler = c.argumentCallback(1);
      if (handler === unknown) pending.add("handler");
      else if (handler !== true) errors.add("Supply a handler");
      return;
    }
    case "speak":
      for (const [k, allowed] of [
        ["format", ["pcm"]],
        ["channels", [1, 2]],
        ["sampleRateHz", [48000]],
      ]) {
        const value = get(k);
        if (value === unknown) pending.add(k);
        else if (!allowed.includes(value))
          errors.add("Use 48 kHz mono or stereo PCM for " + k);
      }
      r.required("data");
      return;
    case "sendChat":
      r.text("$self");
      if (typeof input === "string" && input.length > 2000)
        errors.add("Shorten the Discord message to 2000 characters");
      return;
    case "stop":
      r.optionalText("$self");
      return;
    case "setLeaveWhenAloneMs":
      timer("leaveWhenAloneMs", input, 0);
      return;
  }
  const direct = c.name === "createDiscordMeetingSource";
  for (const k of direct ? ["guildId", "channelId"] : ["guildId"]) {
    r.text(k);
    const v = get(k);
    if (typeof v === "string" && !/^[1-9][0-9]{0,19}$/.test(v))
      errors.add("Use the numeric Discord ID string for " + k);
  }
  if (!direct && get("channelId") !== absent && get("channelId") !== unknown)
    warnings.add("The meeting target overrides channelId");
  if (
    direct &&
    typeof get("guildId") === "string" &&
    get("guildId") === get("channelId")
  )
    errors.add("Use distinct guild and channel IDs");
  const token = get("token"),
    client = get("client");
  if (client === absent && token === absent)
    errors.add("Supply a bot token or a logged-in client");
  r.optionalText("token");
  if (client !== absent) {
    if (r.object("client")) {
      r.callback("client.on");
      r.callback("client.off");
      r.methods("client.channels", "fetch");
      r.methods("client.channels.cache", "get");
    }
    if (token !== absent && token !== unknown)
      warnings.add("A supplied client takes precedence over token");
  }
  if (prod && typeof token === "string")
    warnings.add("Load the bot token from a secret source");
  for (const key of [
    "readyTimeoutMs",
    "reconnectWithinMs",
    "leaveWhenAloneMs",
  ]) {
    const v = get(key);
    if (v !== absent) timer(key, v, key === "leaveWhenAloneMs" ? 0 : 1);
  }
  if (prod && get("leaveWhenAloneMs") === 0)
    warnings.add(
      "Set an explicit stop policy when automatic leave is disabled",
    );
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "meeting-discord diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectMeetingDiscord);
  },
};
