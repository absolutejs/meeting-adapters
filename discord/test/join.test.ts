import { expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
let joined: any;
/* The status a dropped connection reaches next, and how soon; null means it
 * never starts again. */
let recovers: { status: string; afterMs: number } | null = null;
let connection: EventEmitter & {
  receiver: { speaking: { on(): void } };
  destroy(): void;
};
const newConnection = () =>
  Object.assign(new EventEmitter(), {
    receiver: { speaking: { on() {} } },
    destroy() {},
  });
mock.module("@discordjs/voice", () => ({
  AudioPlayerStatus: { Idle: "idle" },
  createAudioPlayer() {},
  createAudioResource() {},
  EndBehaviorType: { AfterSilence: 1 },
  entersState: async (_target: unknown, status: string, timeoutMs: number) => {
    if (status === "ready") return connection;
    if (
      recovers &&
      recovers.status === status &&
      recovers.afterMs < timeoutMs
    ) {
      await Bun.sleep(recovers.afterMs);
      return connection;
    }
    await Bun.sleep(timeoutMs);
    throw Object.assign(new Error("The operation was aborted"), {
      name: "AbortError",
    });
  },
  joinVoiceChannel: (options: any) => {
    joined = options;
    connection = newConnection();
    return connection;
  },
  StreamType: { Raw: "raw" },
  VoiceConnectionStatus: {
    Connecting: "connecting",
    Disconnected: "disconnected",
    Ready: "ready",
    Signalling: "signalling",
  },
}));
const { createDiscordMeetingSource } = await import("../src/source");

const start = async (reconnectWithinMs = 50) => {
  const channel = {
    isVoiceBased: () => true,
    guild: { id: "guild", voiceAdapterCreator: {} },
    members: { filter: () => ({ size: 1 }) },
  };
  const client = {
    channels: { fetch: async () => channel, cache: { get: () => channel } },
    on() {},
    off() {},
  };
  const source = createDiscordMeetingSource({
    client: client as never,
    guildId: "guild",
    channelId: "voice",
    leaveWhenAloneMs: 0,
    reconnectWithinMs,
  });
  const ends: string[] = [];
  const errors: string[] = [];
  source.on("end", ({ reason }) => void ends.push(reason ?? ""));
  source.on("error", ({ error }) => void errors.push(error.message));
  await source.start();
  return { ends, errors, source };
};

test("joining permits both receiving audio and requested playback", async () => {
  const { source } = await start();
  expect(joined.guildId).toBe("guild");
  expect(joined.channelId).toBe("voice");
  expect(joined.selfDeaf).toBe(false);
  expect(joined.selfMute).toBe(false);
  await source.stop();
});

test("a voice connection that reconnects on its own doesn't end the meeting", async () => {
  recovers = { status: "connecting", afterMs: 5 };
  const { ends, source } = await start();
  connection.emit("disconnected");
  await Bun.sleep(100);
  expect(ends).toEqual([]);
  await source.stop();
  expect(ends).toEqual(["stopped"]);
});

test("one that doesn't start again ends the meeting as disconnected", async () => {
  recovers = null;
  const { ends } = await start();
  connection.emit("disconnected");
  await Bun.sleep(20);
  expect(ends).toEqual([]);
  await Bun.sleep(100);
  expect(ends).toEqual(["disconnected"]);
});

test("a connection error reaches the meeting, not only the console", async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    const { errors, source } = await start();
    connection.emit("error", new Error("UDP send failed"));
    expect(errors).toEqual(["UDP send failed"]);
    await source.stop();
  } finally {
    console.error = quiet;
  }
});
function fixture(guildId = "guild") {
  const sent: string[] = [];
  const channel = {
    guild: { id: guildId, voiceAdapterCreator: {} },
    isVoiceBased: () => true,
    isTextBased: () => true,
    send: async (text: string) => {
      sent.push(text);
    },
  };
  const channels = {
    fetch: async () => channel,
    cache: { get: () => undefined },
  };
  const client = { channels, on() {}, off() {} };
  const source = createDiscordMeetingSource({
    client: client as never,
    guildId: "guild",
    channelId: "voice",
    leaveWhenAloneMs: 0,
  });
  return { channels, source, channel, sent };
}
test("refuse a channel from another guild", async () => {
  const { source } = fixture("other");
  await expect(source.start()).rejects.toThrow(/guild/);
});
test("stopping during channel fetch prevents a late join", async () => {
  const { channels, source, channel } = fixture();
  const gate = Promise.withResolvers<typeof channel>();
  channels.fetch = () => gate.promise;
  const before = connection;
  const pending = source.start();
  await source.stop();
  gate.resolve(channel);
  await expect(pending).rejects.toThrow();
  expect(connection).toBe(before);
});
test("chat requires a writable channel and cannot outlive the meeting", async () => {
  const { channels, source, channel, sent } = fixture();
  await source.start();
  await source.sendChat!("live");
  channel.isTextBased = () => false;
  await expect(source.sendChat!("unavailable")).rejects.toThrow();
  channel.isTextBased = () => true;
  const gate = Promise.withResolvers<typeof channel>();
  channels.fetch = () => gate.promise;
  const task = source.sendChat!("pending");
  await source.stop();
  gate.resolve(channel);
  await expect(task).rejects.toThrow();
  await expect(source.sendChat!("late")).rejects.toThrow();
  expect(sent).toEqual(["live"]);
});
