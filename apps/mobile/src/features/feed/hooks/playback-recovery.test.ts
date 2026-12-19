import { PlaybackRecovery, STALL_TIMEOUT_MS, MAX_RECOVERY_ATTEMPTS, REPLACE_TIMEOUT_MS, isPlaybackUrlExpired } from "./playback-recovery";

function scenario(url = "https://media.example.com/file.mp4") {
  let now = 100_000;
  const player = { currentTime: 7, status: "readyToPlay", play: jest.fn(), pause: jest.fn(), replaceAsync: jest.fn(async (_source: string) => { player.currentTime = 0; }) };
  const renew = jest.fn(async (): Promise<string | null> => "https://media.example.com/file.mp4?exp=1000");
  const exhausted = jest.fn();
  const recovery = new PlaybackRecovery(player, url, renew, exhausted, () => now);
  recovery.start();
  return { player, renew, exhausted, recovery, advance: (ms: number) => { now += ms; } };
}

it("recovers a stall only after the timeout and resumes the last position", async () => {
  const s = scenario();
  s.advance(STALL_TIMEOUT_MS - 1);
  await s.recovery.tick();
  expect(s.player.replaceAsync).not.toHaveBeenCalled();
  s.advance(1);
  await s.recovery.tick();
  expect(s.player.replaceAsync).toHaveBeenCalledTimes(1);
  expect(s.player.currentTime).toBe(7);
  expect(s.player.play).toHaveBeenCalledTimes(1);
});

it("renews an expired signed URL before replacing the native source", async () => {
  const s = scenario("https://media.example.com/file.mp4?exp=100");
  expect(isPlaybackUrlExpired("https://media.example.com/file.mp4?exp=100", 100_000)).toBe(true);
  await s.recovery.tick();
  expect(s.renew).toHaveBeenCalledTimes(1);
  expect(s.player.replaceAsync).toHaveBeenCalledWith("https://media.example.com/file.mp4?exp=1000");
  expect(s.player.currentTime).toBe(7);
});

it("does not apply an old renewal after deactivation, background or pause", async () => {
  const s = scenario("https://media.example.com/file.mp4?exp=100");
  let finish!: (value: string) => void;
  s.renew.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const inFlight = s.recovery.tick();
  s.recovery.cancel();
  finish("https://media.example.com/file.mp4?exp=1000");
  await inFlight;
  s.advance(STALL_TIMEOUT_MS);
  await s.recovery.tick();
  expect(s.player.replaceAsync).not.toHaveBeenCalled();
  expect(s.player.play).not.toHaveBeenCalled();
});

it("does not seek or resume after a native replacement finishes late", async () => {
  const s = scenario();
  let finish!: () => void;
  s.player.replaceAsync.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  s.advance(STALL_TIMEOUT_MS);
  const inFlight = s.recovery.tick();
  s.recovery.cancel();
  finish();
  await inFlight;
  expect(s.player.play).not.toHaveBeenCalled();
});

it("prevents overlapping recovery, bounds automatic attempts and permits manual retry", async () => {
  const s = scenario();
  s.player.replaceAsync.mockRejectedValue(new Error("failed"));
  for (let i = 0; i < MAX_RECOVERY_ATTEMPTS; i++) {
    s.advance(STALL_TIMEOUT_MS);
    await Promise.all([s.recovery.tick(), s.recovery.tick()]);
  }
  s.advance(STALL_TIMEOUT_MS);
  await s.recovery.tick();
  expect(s.player.replaceAsync).toHaveBeenCalledTimes(MAX_RECOVERY_ATTEMPTS);
  expect(s.exhausted).toHaveBeenCalledTimes(1);
  s.recovery.retry();
  await s.recovery.tick();
  expect(s.player.replaceAsync).toHaveBeenCalledTimes(MAX_RECOVERY_ATTEMPTS + 1);
});

it("stops immediately when renewal returns paywall", async () => {
  const s = scenario("https://media.example.com/file.mp4?exp=100");
  s.renew.mockResolvedValueOnce(null);
  await s.recovery.tick();
  expect(s.exhausted).toHaveBeenCalledTimes(1);
  expect(s.player.replaceAsync).not.toHaveBeenCalled();
});

it("a hung native replacement stops recovery and requests a fresh player for manual retry", async () => {
  jest.useFakeTimers();
  try {
    const s = scenario();
    s.player.replaceAsync.mockImplementationOnce(() => new Promise(() => {}));
    s.advance(STALL_TIMEOUT_MS);
    const pending = s.recovery.tick();
    await jest.advanceTimersByTimeAsync(REPLACE_TIMEOUT_MS);
    await pending;
    expect(s.exhausted).toHaveBeenCalledTimes(1);
    expect(s.player.pause).toHaveBeenCalledTimes(1);
    expect(s.recovery.retry()).toBe(false);
    await s.recovery.tick();
    expect(s.player.replaceAsync).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});
