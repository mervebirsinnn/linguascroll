import { requestPlaybackAccess } from "./request-playback-access";
jest.mock("../../identity/auth-headers", () => ({ authHeaders: () => Promise.resolve({ Authorization: "Bearer token" }) }));

it("coalesces simultaneous access renewal only for the same user, video and scope", async () => {
  const originalFetch = global.fetch;
  const fetchMock = jest.fn(async () => ({ ok: true, json: async () => ({ status: "paywall" }) } as Response));
  global.fetch = fetchMock;
  try {
    const a = requestPlaybackAccess("video", "all", "user1");
    const b = requestPlaybackAccess("video", "all", "user1");
    expect(a).toBe(b);
    await Promise.all([a, b, requestPlaybackAccess("video", "all", "user2"), requestPlaybackAccess("other-video", "all", "user1"), requestPlaybackAccess("video", "cabincrew", "user1")]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await requestPlaybackAccess("video", "all", "user1");
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("/playback-access"), expect.objectContaining({ headers: { Authorization: "Bearer token" } }));
  } finally {
    global.fetch = originalFetch;
  }
});
