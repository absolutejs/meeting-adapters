const from = "@absolutejs/meeting-recall";
const api = [
  "createBot",
  "listBots",
  "getBot",
  "deleteBot",
  "deleteBotMedia",
  "leaveBot",
  "outputAudioMp3",
  "stopOutputAudio",
  "sendChatMessage",
];
const targets = [
  { from, name: "createRecallClient", methods: api },
  {
    from,
    name: "createRecallMeetingSource",
    methods: [
      "notifySocketClosed",
      "on",
      "sendChat",
      "speak",
      "stop",
      "ingest",
    ],
  },
  { from, name: "createRecallMeetingSourceFactory" },
  { from, name: "estimateMp3DurationMs" },
];
function inspectMeetingRecall(r, { absent, unknown }) {
  const { get, call: c, pending, warnings, errors, prod } = r;
  const input = get("$self");
  function check(k, v, test, optional = false) {
    if (v === unknown) pending.add(k);
    else if (!(optional && v === absent) && !test(v)) errors.add("Check " + k);
  }
  const text = (x) => typeof x === "string" && !!x.trim();
  function url(v, protocol) {
    if (!text(v)) return false;
    try {
      const u = new URL(v);
      return u.protocol === protocol && !u.username && !u.password && !u.hash;
    } catch {
      return false;
    }
  }
  function checkUrl(k, protocol = "https:") {
    check(k, get(k), (v) => url(v, protocol));
  }
  function output(prefix) {
    check(
      prefix + ".in_call_recording.data.kind",
      get(prefix + ".in_call_recording.data.kind"),
      (v) => v === "mp3",
    );
    r.text(prefix + ".in_call_recording.data.b64_data");
  }
  function endpoints(key) {
    if (get(key) === absent) return;
    const entries = c.members(key, "list");
    if (!entries) {
      check(key, get(key), () => false);
      return;
    }
    for (const entry of entries) {
      check("endpoint type", entry.literal("type"), (x) => x === "websocket");
      check("endpoint URL", entry.literal("url"), (x) => url(x, "wss:"));
      const events = entry.items("events");
      if (!events) check("events", entry.literal("events"), () => false);
      else if (!events.length) errors.add("Select realtime events");
      else
        for (const event of events)
          check("event", event.literal("$self"), text);
    }
  }
  if (c.name === "estimateMp3DurationMs") {
    if (input === unknown && !r.structured("$self")) pending.add("MP3 bytes");
    else errors.add("Supply MP3 bytes");
    return;
  }
  if (c.method) {
    switch (c.method) {
      case "createBot":
        checkUrl("meeting_url");
        r.optionalText("bot_name");
        endpoints("recording_config.realtime_endpoints");
        if (get("automatic_audio_output") !== absent) {
          output("automatic_audio_output");
          if (get("output_media") !== absent && get("output_media") !== unknown)
            errors.add("Choose one output mode");
        }
        return;
      case "listBots":
        if (input !== absent) r.object("$self");
        return;
      case "speak": {
        check("format", get("format"), (v) => v === "mp3");
        r.required("data");
        const enabled = c.receiverLiteral("enableSpeak");
        if (enabled === absent || enabled === false)
          errors.add("Set enableSpeak before playback");
        return;
      }
      case "on":
        check("source event", input, (x) =>
          ["chat", "audio", "participant", "error", "end"].includes(x),
        );
        check("handler", c.argumentCallback(1), (x) => x === true);
        return;
      case "notifySocketClosed":
        check(
          "close code",
          input,
          (x) => Number.isSafeInteger(x) && x >= 0 && x <= 65535,
          true,
        );
        return;
      case "stop":
        r.optionalText("$self");
        return;
      case "sendChat":
        r.text("$self");
        return;
      case "ingest":
        if (input === unknown && !c.objectLiteral("$self"))
          pending.add("socket frame");
        else if (typeof input === "string") {
          try {
            const frame = JSON.parse(input);
            if (!text(frame?.event)) errors.add("Include a frame event");
          } catch {
            errors.add("Pass a JSON socket frame");
          }
        } else r.text("event");
        return;
      default:
        check(
          "bot identifier",
          input,
          (x) => text(x) && /^[a-zA-Z0-9_-]+$/.test(x),
        );
        if (c.method === "outputAudioMp3" || c.method === "sendChatMessage")
          check("output", c.argumentLiteral(1), text);
        if (prod && ["deleteBot", "deleteBotMedia"].includes(c.method))
          warnings.add(
            "Confirm the target and retention policy before deletion",
          );
        return;
    }
  }
  const client = c.name === "createRecallClient";
  if (client || get("client") === absent) {
    r.text("apiKey");
    if (prod && typeof get("apiKey") === "string")
      warnings.add("Load apiKey from a secret source");
  } else {
    const f = c.factory("client");
    if (f?.name !== "createRecallClient" || f.from !== from)
      r.methods("client", ...api);
    if (get("apiKey") !== absent && get("apiKey") !== unknown)
      warnings.add("The injected client overrides inline configuration");
  }
  r.callback("fetchImpl", true);
  r.limit("requestTimeoutMs");
  r.range("requestTimeoutMs", 2147483647);
  check(
    "region",
    get("region"),
    (x) =>
      ["us-west-2", "us-east-1", "eu-central-1", "ap-northeast-1"].includes(x),
    true,
  );
  if (get("baseUrl") !== absent) {
    r.endpoint("baseUrl");
    const base = get("baseUrl");
    if (text(base)) {
      try {
        const u = new URL(base);
        if (u.search || u.hash)
          errors.add("Remove query and fragment from baseUrl");
        if (prod && !/\/api\/v1\/?$/.test(u.pathname))
          warnings.add("Confirm the Recall API base path");
      } catch {
        errors.add("Check baseUrl");
      }
    }
  }
  if (client) return;
  if (c.name === "createRecallMeetingSource") checkUrl("meetingUrl");
  else if (text(get("meetingUrl")))
    warnings.add("The session target overrides meetingUrl");
  checkUrl("websocketUrl", "wss:");
  r.optionalText("botId");
  r.optionalText("botName");
  check(
    "hearOwnAudio",
    get("hearOwnAudio"),
    (x) => typeof x === "boolean",
    true,
  );
  for (const k of ["reconnect.maxRetries", "reconnect.backoffMs"]) r.limit(k);
  const attempts = get("reconnect.maxRetries"),
    delay = get("reconnect.backoffMs");
  if (
    (attempts === absent ? 5 : typeof attempts === "number" ? attempts : 0) *
      (delay === absent ? 2000 : typeof delay === "number" ? delay : 0) >
    2147483647
  )
    errors.add("Keep heartbeat backoff within timer limits");
  const audio = get("enableSpeak");
  if (c.objectLiteral("enableSpeak")) output("enableSpeak");
  else check("enableSpeak", audio, (x) => typeof x === "boolean", true);
  if (get("outputMedia") !== absent && r.object("outputMedia")) {
    checkUrl("outputMedia.url");
    check(
      "outputMedia.variant",
      get("outputMedia.variant"),
      (x) => ["web", "web_4_core", "web_gpu"].includes(x),
      true,
    );
    if (audio === true || c.objectLiteral("enableSpeak"))
      errors.add("Choose outputMedia or enableSpeak");
  }
  endpoints("recordingConfig.realtime_endpoints");
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "meeting-recall diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectMeetingRecall);
  },
};
