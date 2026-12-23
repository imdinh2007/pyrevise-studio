/* Lightweight API wrapper for PyRevise Studio backend. */

async function request(url, options = {}) {
  const resp = await fetch(url, options);
  const contentType = resp.headers.get("content-type") || "";
  let data = null;
  if (contentType.includes("application/json")) {
    data = await resp.json();
  } else {
    data = await resp.text();
  }
  if (!resp.ok) {
    const msg = (data && typeof data === "object" && (data.detail || data.message)) || `HTTP ${resp.status}`;
    const err = new Error(String(msg));
    err.status = resp.status;
    err.data = data;
    throw err;
  }
  return data;
}

export const api = {
  getDecks: () => request("/api/decks"),
  getChapters: (deckId) => request(`/api/decks/${encodeURIComponent(deckId)}/chapters`),
  deleteDeck: (deckId) => request(`/api/decks/${encodeURIComponent(deckId)}`, { method: "DELETE" }),
  getChapter: (chapterId) => request(`/api/chapters/${encodeURIComponent(chapterId)}`),

  getMcqs: (params = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
    }
    return request(`/api/mcqs?${qs.toString()}`);
  },
  answerMcq: (mcqId, selectedIndex, mode = "practice") =>
    request(`/api/mcqs/${encodeURIComponent(mcqId)}/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ selected_index: selectedIndex, mode }),
    }),
  deleteMcq: (mcqId) => request(`/api/mcqs/${encodeURIComponent(mcqId)}`, { method: "DELETE" }),

  getCodingList: (params = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
    }
    return request(`/api/coding?${qs.toString()}`);
  },
  getCodingProblem: (problemId) => request(`/api/coding/${encodeURIComponent(problemId)}`),
  runCoding: (problemId, code, customInput = null) =>
    request(`/api/coding/${encodeURIComponent(problemId)}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, custom_input: customInput }),
    }),
  submitCoding: (problemId, code) =>
    request(`/api/coding/${encodeURIComponent(problemId)}/submit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    }),
  getSubmissions: (problemId) => request(`/api/coding/${encodeURIComponent(problemId)}/submissions`),
  deleteCoding: (problemId) => request(`/api/coding/${encodeURIComponent(problemId)}`, { method: "DELETE" }),

  getMistakes: (deckId) => request(`/api/mistakes${deckId ? `?deck_id=${encodeURIComponent(deckId)}` : ""}`),

  startMockExam: (payload) =>
    request("/api/mock-exam/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  finishMockExam: (payload) =>
    request("/api/mock-exam/finish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  getMockExamHistory: () => request("/api/mock-exam/history"),

  aiGenerate: (payload) =>
    request("/api/ai/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),

  analyzePdf: (file) => {
    const fd = new FormData();
    fd.append("file", file);
    return request("/api/pdf/analyze", { method: "POST", body: fd });
  },
  importPdf: (formData) => request("/api/pdf/import", { method: "POST", body: formData }),

  getSettings: () => request("/api/settings"),
  saveSettings: (payload) =>
    request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  getModels: (refresh = false) => request(`/api/opencode/models?refresh=${refresh ? "true" : "false"}`),
  getUsage: () => request("/api/opencode/usage"),
  testConnection: (payload = {}) =>
    request("/api/opencode/test-connection", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),

  importBackup: (file) => {
    const fd = new FormData();
    fd.append("file", file);
    return request("/api/backup/import", { method: "POST", body: fd });
  },
  clearProgress: () => request("/api/progress", { method: "DELETE" }),

  // Pixel RPG API
  getRpgState: () => request("/api/rpg/state"),
  createRpgHero: (hero_name, hero_class) =>
    request("/api/rpg/hero", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hero_name, hero_class }),
    }),
  setRpgAudio: (payload) =>
    request("/api/rpg/audio", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  resetRpgHero: (keep_class = false) =>
    request("/api/rpg/reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keep_class }),
    }),
  rpgMcqEvent: (payload) =>
    request("/api/rpg/event/mcq", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  rpgCodingEvent: (payload) =>
    request("/api/rpg/event/coding", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  rpgExamEvent: (payload) =>
    request("/api/rpg/event/exam", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  rpgClaimChest: (chest_id, chapter_id = "") =>
    request("/api/rpg/chest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chest_id, chapter_id }),
    }),
  rpgBuyItem: (item_id) =>
    request("/api/rpg/shop/buy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ item_id }),
    }),
  rpgEquipItem: (item_id) =>
    request("/api/rpg/equip", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ item_id }),
    }),
  rpgSetTitle: (title) =>
    request("/api/rpg/title", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title }),
    }),
  rpgUseItem: (item_id) =>
    request("/api/rpg/item/use", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ item_id }),
    }),
};
