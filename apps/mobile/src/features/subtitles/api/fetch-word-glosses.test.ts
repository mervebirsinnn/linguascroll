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
  mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ [segment]: { went: "gitti" } }) });
  expect(await fetchWordGlosses("video")).toEqual(dictionary);
  expect(mockFetch).toHaveBeenNthCalledWith(1, "https://api.example.test/words/glosses-v2?videoId=video");
});
it("v2 eski kayıt için lemma null olduğunda anlamı korur", async () => {
  const dictionary = { [segment]: { went: { lemma: null, gloss: "gitti" } } };
  mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => dictionary });
  mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ [segment]: { went: "gitti" } }) });
  expect(await fetchWordGlosses("video")).toEqual(dictionary);
});
it("v2 boş dönse de v1'deki eski anlamları tıklama için korur", async () => {
  mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) });
  mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ [segment]: { went: "gitti" } }) });
  expect(await fetchWordGlosses("video")).toEqual({ [segment]: { went: "gitti" } });
});
it("eski API 404 döndürürse lemma uydurmadan eski anlamları yükler", async () => {
  mockFetch.mockResolvedValueOnce({ ok: false, status: 404 });
  mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ [segment]: { went: "gitti" } }) });
  expect(await fetchWordGlosses("video")).toEqual({ [segment]: { went: "gitti" } });
  expect(mockFetch).toHaveBeenLastCalledWith("https://api.example.test/words/glosses?videoId=video");
});
it("v2 sunucu hatasında eski altyazı anlamlarını korur", async () => {
  mockFetch.mockResolvedValueOnce({ ok: false, status: 503, statusText: "Unavailable" });
  mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ [segment]: { went: "gitti" } }) });
  expect(await fetchWordGlosses("video")).toEqual({ [segment]: { went: "gitti" } });
  expect(mockFetch).toHaveBeenCalledTimes(2);
});
it("v2 ağ hatasında eski altyazı anlamlarını korur", async () => {
  mockFetch.mockRejectedValueOnce(new Error("network"));
  mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ [segment]: { went: "gitti" } }) });
  expect(await fetchWordGlosses("video")).toEqual({ [segment]: { went: "gitti" } });
});
it("bozuk v2 cevabında eski API'ye düşer", async () => {
  mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ [segment]: { went: { gloss: "gitti" } } }) });
  mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ [segment]: { went: "gitti" } }) });
  expect(await fetchWordGlosses("video")).toEqual({ [segment]: { went: "gitti" } });
});
it("iki API de başarısızsa hatayı gösterir", async () => {
  mockFetch.mockResolvedValueOnce({ ok: false, status: 503, statusText: "Unavailable" });
  mockFetch.mockResolvedValueOnce({ ok: false, status: 502, statusText: "Bad Gateway" });
  await expect(fetchWordGlosses("video")).rejects.toThrow("502");
});
