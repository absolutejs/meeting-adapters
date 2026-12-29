import { describe, expect, test } from "bun:test";
import {
  createRecallClient,
  createRecallMeetingSource,
  createRecallMeetingSourceFactory,
  RECALL_AUDIO_FORMAT,
  estimateMp3DurationMs,
} from "../src/index";

describe("createRecallMeetingSource ingest", () => {
  test("decodes an audio_separate_raw frame into a diarized audio chunk", () => {
    const pcm = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const frame = JSON.stringify({
      data: {
        data: { buffer: Buffer.from(pcm).toString("base64") },
        participant: { id: 42, name: "Alice" },
      },
      event: "audio_separate_raw.data",
    });
    const source = createRecallMeetingSource({
      apiKey: "x",
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      websocketUrl: "wss://example/ws",
    });

    const audio: number[][] = [];
    const speakers: string[] = [];
    let participantName: unknown;
    source.on("audio", ({ chunk, participant }) => {
      audio.push(Array.from(new Uint8Array(chunk as ArrayBufferLike)));
      if (participant) speakers.push(participant);
    });
    source.on("participant", ({ participant }) => {
      participantName = participant.name;
    });

    source.ingest(frame);

    expect(audio).toEqual([[1, 2, 3, 4, 5, 6, 7, 8]]);
    expect(speakers).toEqual(["42"]);
    expect(participantName).toBe("Alice");
  });

  test("announces each speaker exactly once", () => {
    const source = createRecallMeetingSource({
      apiKey: "x",
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      websocketUrl: "wss://example/ws",
    });
    let participantEvents = 0;
    source.on("participant", () => {
      participantEvents += 1;
    });
    const frame = (id: number) =>
      JSON.stringify({
        data: {
          data: { buffer: Buffer.from([0, 0]).toString("base64") },
          participant: { id },
        },
        event: "audio_separate_raw.data",
      });
    source.ingest(frame(1));
    source.ingest(frame(1));
    source.ingest(frame(2));
    expect(participantEvents).toBe(2);
  });

  test("emits end on a terminal bot event", () => {
    const source = createRecallMeetingSource({
      apiKey: "x",
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      websocketUrl: "wss://example/ws",
    });
    let endReason: string | undefined;
    source.on("end", ({ reason }) => {
      endReason = reason;
    });
    source.ingest(JSON.stringify({ event: "bot.done" }));
    expect(endReason).toBe("bot.done");
  });

  test("exposes Recall's mono 16-bit 16 kHz PCM format", () => {
    expect(RECALL_AUDIO_FORMAT).toEqual({
      channels: 1,
      container: "raw",
      encoding: "pcm_s16le",
      sampleRateHz: 16000,
    });
  });
});

describe("createRecallMeetingSource start", () => {
  test("factory binds provider configuration but receives each meeting URL dynamically", async () => {
    let meetingUrl = "";
    const factory = createRecallMeetingSourceFactory({
      apiKey: "secret-key",
      fetchImpl: (async (_url: string, init: RequestInit) => {
        meetingUrl = (JSON.parse(String(init.body)) as { meeting_url: string })
          .meeting_url;
        return new Response(JSON.stringify({ id: "bot_123" }), {
          headers: { "content-type": "application/json" },
          status: 201,
        });
      }) as unknown as typeof fetch,
      websocketUrl: "wss://pub.example/recall",
    });
    const source = await factory({
      sessionId: "session-one",
      target: "https://meet.google.com/dynamic-target",
    });

    await source.start();

    expect(meetingUrl).toBe("https://meet.google.com/dynamic-target");
  });

  test("resumes an existing bot without creating another", async () => {
    let calls = 0;
    const client = createRecallClient({
      apiKey: "secret-key",
      fetchImpl: (async () => {
        calls += 1;

        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
      region: "us-west-2",
    });
    const source = createRecallMeetingSource({
      botId: "bot_existing",
      client,
      enableSpeak: true,
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      websocketUrl: "wss://pub.example/recall",
    });

    await source.start();

    expect(calls).toBe(0);
    expect(source.botId).toBe("bot_existing");
    expect(source.capabilities?.canSpeak).toBe(true);
  });

  test("creates a bot whose realtime endpoint points at the websocket URL", async () => {
    let body: Record<string, unknown> | null = null;
    let calledUrl = "";
    let method = "";
    const client = createRecallClient({
      apiKey: "secret-key",
      fetchImpl: (async (url: string, init: RequestInit) => {
        calledUrl = String(url);
        method = String(init.method);
        body = JSON.parse(String(init.body));

        return new Response(JSON.stringify({ id: "bot_123" }), {
          headers: { "content-type": "application/json" },
          status: 201,
        });
      }) as unknown as typeof fetch,
      region: "us-west-2",
    });
    const source = createRecallMeetingSource({
      botName: "Deal Referee",
      client,
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      websocketUrl: "wss://pub.example/recall",
    });

    await source.start();

    expect(calledUrl).toBe("https://us-west-2.recall.ai/api/v1/bot/");
    expect(method).toBe("POST");
    expect(source.botId).toBe("bot_123");
    const config = (
      body as unknown as { recording_config: Record<string, unknown> }
    ).recording_config;
    expect(config.audio_separate_raw).toEqual({});
    expect(config.realtime_endpoints).toEqual([
      {
        events: [
          "audio_separate_raw.data",
          "participant_events.join",
          "participant_events.leave",
          "participant_events.chat_message",
        ],
        type: "websocket",
        url: "wss://pub.example/recall",
      },
    ]);
  });
});

describe("createRecallMeetingSource stop", () => {
  const buildSource = async (
    leaveResponse: () => Response = () =>
      new Response(JSON.stringify({ id: "bot_123" }), { status: 200 }),
  ) => {
    let leaveCalls = 0;
    const client = createRecallClient({
      apiKey: "secret-key",
      fetchImpl: (async (url: string, init: RequestInit) => {
        if (String(url).endsWith("/leave_call/")) {
          leaveCalls += 1;

          return leaveResponse();
        }

        return new Response(JSON.stringify({ id: "bot_123" }), {
          headers: { "content-type": "application/json" },
          status: 201,
        });
      }) as unknown as typeof fetch,
      region: "us-west-2",
    });
    const source = createRecallMeetingSource({
      client,
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      websocketUrl: "wss://pub.example/recall",
    });
    await source.start();

    return { getLeaveCalls: () => leaveCalls, source };
  };

  test("does not command a bot that Recall already reported terminal", async () => {
    const { getLeaveCalls, source } = await buildSource();
    let endEvents = 0;
    let errors = 0;
    source.on("end", () => {
      endEvents += 1;
    });
    source.on("error", () => {
      errors += 1;
    });

    source.ingest(JSON.stringify({ event: "bot.done" }));
    await source.stop("finalize");

    expect(getLeaveCalls()).toBe(0);
    expect(endEvents).toBe(1);
    expect(errors).toBe(0);
  });

  test("coalesces concurrent and repeated stop calls into one leave", async () => {
    const { getLeaveCalls, source } = await buildSource();
    let endEvents = 0;
    source.on("end", () => {
      endEvents += 1;
    });

    await Promise.all([source.stop("first"), source.stop("second")]);
    await source.stop("third");

    expect(getLeaveCalls()).toBe(1);
    expect(endEvents).toBe(1);
  });

  test("continues to report unexpected failures from a valid leave", async () => {
    const { getLeaveCalls, source } = await buildSource(
      () => new Response("provider unavailable", { status: 503 }),
    );
    const errors: Error[] = [];
    source.on("error", ({ error }) => {
      errors.push(error);
    });

    await source.stop("operator-requested");

    expect(getLeaveCalls()).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain("failed: 503 provider unavailable");
  });
});

describe("speak queue", () => {
  const FRAME_HEADER = [0xff, 0xfb, 0x90, 0x00]; // MPEG-1 L3, 128 kbps

  test("estimateMp3DurationMs counts past the last readable frame at its bitrate", () => {
    const bytes = new Uint8Array(16_000);
    bytes.set(FRAME_HEADER, 0);
    // One frame, then 16000 bytes in all at 128 kbps ≈ 1000 ms (frame
    // lengths round, so within a few ms).
    expect(estimateMp3DurationMs(bytes)).toBeCloseTo(1000, -1);
    // No header → 128 kbps fallback.
    expect(estimateMp3DurationMs(new Uint8Array(1600))).toBe(100);
  });

  const buildSpeakingSource = async () => {
    const sends: number[] = [];
    const client = createRecallClient({
      apiKey: "secret-key",
      fetchImpl: (async (url: string) => {
        if (String(url).includes("output_audio")) sends.push(Date.now());

        return new Response(JSON.stringify({ id: "bot_123" }), {
          headers: { "content-type": "application/json" },
          status: 201,
        });
      }) as unknown as typeof fetch,
      region: "us-west-2",
    });
    const source = createRecallMeetingSource({
      botName: "Deal Referee",
      client,
      enableSpeak: true,
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      websocketUrl: "wss://pub.example/recall",
    });
    await source.start();

    return { sends, source };
  };

  test("concurrent speaks serialize on estimated playback", async () => {
    const { sends, source } = await buildSpeakingSource();
    // ~100 ms each at the 128 kbps fallback.
    const clip = new Uint8Array(1600);
    await Promise.all([
      source.speak({ data: clip, format: "mp3" }),
      source.speak({ data: clip, format: "mp3" }),
    ]);
    expect(sends).toHaveLength(2);
    const gap = (sends[1] ?? 0) - (sends[0] ?? 0);
    expect(gap).toBeGreaterThanOrEqual(80);
  });

  test("stopSpeaking drops the queued send and releases the wait", async () => {
    const { sends, source } = await buildSpeakingSource();
    const clip = new Uint8Array(160_000); // ~10 s estimated
    const first = source.speak({ data: clip, format: "mp3" });
    const second = source.speak({ data: clip, format: "mp3" });
    const started = Date.now();
    await source.stopSpeaking();
    await Promise.all([first, second]);
    // Only the first clip was ever sent; the queued one no-oped, and nothing
    // waited out the 10 s estimate.
    expect(sends).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("output media", () => {
  const build = (extra: Record<string, unknown>) => {
    const bodies: Record<string, unknown>[] = [];
    const client = createRecallClient({
      apiKey: "secret-key",
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        if (init?.body) bodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ id: "bot_123" }), {
          headers: { "content-type": "application/json" },
          status: 201,
        });
      }) as unknown as typeof fetch,
      region: "us-west-2",
    });
    const source = createRecallMeetingSource({
      client,
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      websocketUrl: "wss://pub.example/recall",
      ...extra,
    });
    return { bodies, source };
  };

  test("creates the bot with the webpage as its camera and the chosen variant", async () => {
    const { bodies, source } = build({
      outputMedia: {
        url: "https://app.example/voice/1",
        variant: "web_4_core",
      },
    });
    await source.start();
    expect(bodies[0]?.output_media).toEqual({
      camera: {
        config: { url: "https://app.example/voice/1" },
        kind: "webpage",
      },
    });
    expect(bodies[0]?.variant).toEqual({
      google_meet: "web_4_core",
      microsoft_teams: "web_4_core",
      zoom: "web_4_core",
    });
    expect(bodies[0]?.automatic_audio_output).toBeUndefined();
  });

  test("refuses to combine output media with output audio", async () => {
    const { source } = build({
      enableSpeak: true,
      outputMedia: { url: "https://app.example/voice/1" },
    });
    await expect(source.start()).rejects.toThrow(/mutually exclusive/);
  });
});

describe("the bot's own audio", () => {
  const frame = (name: string, id: number) => ({
    data: {
      data: { buffer: Buffer.from([1, 2]).toString("base64") },
      participant: { id, name },
    },
    event: "audio_separate_raw.data",
  });

  test("is dropped, so the bot never transcribes itself", () => {
    const source = createRecallMeetingSource({
      apiKey: "x",
      botName: "Juniper (recording)",
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      websocketUrl: "wss://example/ws",
    });
    const speakers: string[] = [];
    source.on("audio", ({ participant }) => {
      if (participant) speakers.push(participant);
    });
    source.ingest(frame("Juniper (recording)", 1));
    source.ingest(frame("Alice", 2));
    expect(speakers).toEqual(["2"]);
  });

  test("passes through when asked for", () => {
    const source = createRecallMeetingSource({
      apiKey: "x",
      botName: "Juniper (recording)",
      hearOwnAudio: true,
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      websocketUrl: "wss://example/ws",
    });
    const speakers: string[] = [];
    source.on("audio", ({ participant }) => {
      if (participant) speakers.push(participant);
    });
    source.ingest(frame("Juniper (recording)", 1));
    expect(speakers).toEqual(["1"]);
  });
});
const localOptions = {
  apiKey: "fixture",
  meetingUrl: "https://meet.test/demo",
  websocketUrl: "wss://app.test/stream",
};
test("inline Recall requests inherit cancellation and deadlines", async () => {
  const abort = new AbortController();
  abort.abort();
  for (const opts of [{ signal: abort.signal }, { requestTimeoutMs: 1 }]) {
    let aborted = false;
    const source = createRecallMeetingSource({
      ...localOptions,
      ...opts,
      fetchImpl: (async (_url, init) => {
        await Bun.sleep(10);
        aborted = !!init?.signal?.aborted;
        return Response.json({ id: "bot" });
      }) as typeof fetch,
    });
    await source.start();
    expect(aborted).toBe(true);
  }
});
test("stop retires a bot created after the stop request exactly once", async () => {
  const gate = Promise.withResolvers<Response>();
  const requests: string[] = [];
  const source = createRecallMeetingSource({
    ...localOptions,
    fetchImpl: (async (url) => {
      requests.push(String(url));
      return String(url).endsWith("/bot/")
        ? gate.promise
        : Response.json({ id: "late" });
    }) as typeof fetch,
  });
  const joining = source.start();
  const stopped = Promise.all([source.stop(), source.stop()]);
  gate.resolve(Response.json({ id: "late" }));
  const [result] = await Promise.allSettled([joining, stopped]);
  expect(requests.filter((x) => x.endsWith("/late/leave_call/"))).toHaveLength(
    1,
  );
  expect(result.status).toBe("rejected");
  await expect(source.sendChat!("late")).rejects.toThrow();
});
test("a stale status response cannot end a resumed socket", async () => {
  const gate = Promise.withResolvers<Response>();
  const pending = Promise.withResolvers<void>();
  const source = createRecallMeetingSource({
    ...localOptions,
    botId: "bot",
    reconnect: { backoffMs: 1 },
    fetchImpl: (async () => {
      pending.resolve();
      return gate.promise;
    }) as typeof fetch,
  });
  let ends = 0;
  source.on("end", () => {
    ends++;
  });
  await source.start();
  source.notifySocketClosed();
  await pending.promise;
  source.notifySocketOpen();
  gate.resolve(
    Response.json({ id: "bot", status_changes: [{ code: "done" }] }),
  );
  await Bun.sleep(10);
  expect(ends).toBe(0);
});
test("concurrent starts share one create and terminal events cancel queued speech", async () => {
  const requests: string[] = [];
  const source = createRecallMeetingSource({
    ...localOptions,
    enableSpeak: true,
    fetchImpl: (async (url) => {
      requests.push(String(url));
      return Response.json({ id: "bot" });
    }) as typeof fetch,
  });
  await Promise.all([source.start(), source.start()]);
  const task = source.speak!({ format: "mp3", data: new Uint8Array(8) });
  source.ingest({ event: "bot.done" });
  await task;
  await expect(source.sendChat!("late")).rejects.toThrow();
  expect(requests).toHaveLength(1);
});
