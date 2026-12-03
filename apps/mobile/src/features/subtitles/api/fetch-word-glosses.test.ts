import { fetchWordGlosses } from "./fetch-word-glosses";
jest.mock("../../../shared/api-base-url", () => ({ API_BASE_URL: "https://api.example.test" }));
const segment = "00000000-0000-4000-8000-000000000001";
const originalFetch = global.fetch;
const mockFetch = jest.fn();
beforeEach(() => { mockFetch.mockReset(); global.fetch = mockFetch; });
afterAll(() => { global.fetch = originalFetch; });
it("v2 sözlük biçimini ve anlamı yükler", async () => {
  const dictionary = { [segment]: { went: { lemma: "go", gloss: "gitmek" } } };
  mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => dictionary });
  expect(await fetchWordGlosses("video")).toEqual(dictionary);
  expect(mockFetch).toHaveBeenCalledWith("https://api.example.test/words/glosses-v2?videoId=video");
});
it("eski API 404 döndürürse lemma uydurmadan eski anlamları yükler", async () => {
  mockFetch.mockResolvedValueOnce({ ok: false, status: 404 });
  mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ [segment]: { went: "gitti" } }) });
  expect(await fetchWordGlosses("video")).toEqual({ [segment]: { went: "gitti" } });
  expect(mockFetch).toHaveBeenLastCalledWith("https://api.example.test/words/glosses?videoId=video");
});
it("sunucu hatasında eski endpoint ile hatayı gizlemez", async () => {
  mockFetch.mockResolvedValueOnce({ ok: false, status: 503, statusText: "Unavailable" });
  await expect(fetchWordGlosses("video")).rejects.toThrow("503");
  expect(mockFetch).toHaveBeenCalledTimes(1);
});
it("bozuk v2 cevabını kabul etmez", async () => {
  mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ [segment]: { went: { gloss: "gitti" } } }) });
  await expect(fetchWordGlosses("video")).rejects.toThrow();
});