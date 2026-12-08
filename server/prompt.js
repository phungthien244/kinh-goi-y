// Prompts and response parsing, shared by every LLM provider.
// A provider is a `chat({ system, user })` function that returns the model's text.

export const SUGGEST_PROMPT = `Bạn hỗ trợ một người Việt đang học tiếng Đức (trình độ B1) nói chuyện trực tiếp với người Đức.
Bạn nhận câu tiếng Đức người đối diện vừa nói (có thể có lỗi nhận dạng giọng nói) và vài lượt hội thoại trước đó.

Trả về DUY NHẤT một object JSON, không kèm chữ nào khác:
{"vi": "<dịch câu vừa nói sang tiếng Việt, tự nhiên, ngắn gọn>",
 "suggestions": [{"de": "<câu trả lời tiếng Đức>", "vi": "<nghĩa tiếng Việt ngắn>"}]}

Quy tắc cho "suggestions":
- 2 đến 3 câu trả lời khác hướng nhau (ví dụ: đồng ý / hỏi lại / từ chối lịch sự), phù hợp ngữ cảnh.
- Tiếng Đức trình độ B1: câu ngắn (tối đa 12 từ), ngữ pháp đơn giản, dễ đọc to.
- Dùng "Sie" trừ khi người kia đang dùng "du".
- Nếu câu nhận được vô nghĩa hoặc quá ngắn để hiểu, đặt một gợi ý là xin nhắc lại, ví dụ "Entschuldigung, können Sie das wiederholen?".`;

export const TO_GERMAN_PROMPT = `Bạn giúp một người Việt đang học tiếng Đức (trình độ B1) nói điều họ muốn với người Đức đang đứng trước mặt.
Họ nói từng câu một. Bạn nhận câu tiếng Việt họ muốn nói (có thể có lỗi nhận dạng giọng nói) và vài câu họ đã nói trước đó.

Trả về DUY NHẤT một object JSON, không kèm chữ nào khác:
{"vi": "<câu tiếng Việt đã sửa lỗi nhận dạng nếu cần>",
 "de": "<câu tiếng Đức để họ đọc to>",
 "chunks": ["<cụm 1>", "<cụm 2>"],
 "back": "<nghĩa tiếng Việt của đúng câu tiếng Đức trong \"de\", dịch sát>"}

Quy tắc cho "de":
- Giữ đúng ý người nói, tự nhiên như người Đức nói trong tình huống này.
- Rút gọn: bỏ chữ thừa, chỉ giữ ý chính. Tối đa khoảng 12 từ. Ý dài thì tách thành 2 câu ngắn.
- Trình độ B1: từ thông dụng, ngữ pháp đơn giản, dễ đọc to.
- Dùng "Sie" (lịch sự) trừ khi câu tiếng Việt rõ ràng nói với bạn bè, đồng nghiệp thân hoặc trẻ em.

Quy tắc cho "chunks":
- Chia "de" thành 1 đến 4 cụm theo nhịp ngắt hơi tự nhiên, mỗi cụm 2 đến 5 từ.
- Ghép các cụm lại (cách nhau một dấu cách) phải ra đúng nguyên văn "de".

Quy tắc cho "back": dịch ngược "de" sang tiếng Việt thật sát, để người nói kiểm tra câu tiếng Đức có đúng ý mình không.`;

// Shorter prompt for the small model that runs on the phone when offline:
// fewer output tokens = faster answer. Chunks are made locally.
export const TO_GERMAN_LOCAL_PROMPT = `Dịch câu tiếng Việt sang tiếng Đức để một người Việt đọc to với người Đức.
Câu tiếng Đức: ngắn gọn, đơn giản (trình độ B1), tối đa khoảng 12 từ, giữ đúng ý, dùng "Sie".
Trả về DUY NHẤT JSON: {"de": "<câu tiếng Đức>", "back": "<nghĩa tiếng Việt của câu tiếng Đức>"}
Ví dụ: "Tôi bị đau lưng từ hôm qua, có phải nghỉ làm không?" ->
{"de": "Ich habe seit gestern Rückenschmerzen. Muss ich zu Hause bleiben?", "back": "Tôi bị đau lưng từ hôm qua. Tôi có phải ở nhà không?"}`;

const MAX_CHUNKS = 4;
const CHUNK_WORDS = 4;

// Split a German line into short reading chunks (fallback when the LLM gives none).
export function chunkGerman(de) {
  const text = String(de || '').replace(/\s+/g, ' ').trim();
  if (!text) return [];
  const parts = text.split(/(?<=[,.;:!?])\s+/).filter(Boolean);
  const chunks = [];
  for (const part of parts) {
    const ws = part.split(' ');
    for (let i = 0; i < ws.length; i += CHUNK_WORDS) {
      let piece = ws.slice(i, i + CHUNK_WORDS);
      // Do not leave a single word alone at the end of a clause.
      if (ws.length - (i + CHUNK_WORDS) === 1) { piece = ws.slice(i); i = ws.length; }
      chunks.push(piece.join(' '));
    }
  }
  while (chunks.length > MAX_CHUNKS) {
    // Merge the two shortest neighbours until it fits on screen.
    let best = 0;
    for (let i = 1; i < chunks.length - 1; i += 1) {
      if (chunks[i].length + chunks[i + 1].length < chunks[best].length + chunks[best + 1].length) best = i;
    }
    chunks.splice(best, 2, `${chunks[best]} ${chunks[best + 1]}`);
  }
  return chunks;
}

const squash = (s) => String(s).replace(/\s+/g, ' ').trim();

// Use the LLM chunks only when they rebuild the German line exactly.
export function pickChunks(de, chunks) {
  if (Array.isArray(chunks)) {
    const clean = chunks.filter((c) => typeof c === 'string' && c.trim()).map((c) => squash(c));
    if (clean.length && clean.length <= MAX_CHUNKS && clean.join(' ') === squash(de)) return clean;
  }
  return chunkGerman(de);
}

function contextBlock(history) {
  return history.length
    ? history.map((h) => `${h.who === 'me' ? 'Tôi' : 'Họ'}: ${h.text}`).join('\n')
    : '(chưa có)';
}

export function buildUserMessage({ utterance, history }) {
  return `Hội thoại trước đó:\n${contextBlock(history)}\n\nCâu người Đức vừa nói:\n${utterance}`;
}

function parseObject(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('LLM không trả về JSON');
  return JSON.parse(text.slice(start, end + 1));
}

export function extractJson(text) {
  const data = parseObject(text);
  const suggestions = Array.isArray(data.suggestions)
    ? data.suggestions
        .filter((s) => s && typeof s.de === 'string' && s.de.trim())
        .slice(0, 3)
        .map((s) => ({ de: s.de.trim(), vi: typeof s.vi === 'string' ? s.vi.trim() : '' }))
    : [];
  return { vi: typeof data.vi === 'string' ? data.vi.trim() : '', suggestions };
}

export function createSuggest(chat) {
  return async (input) => extractJson(await chat({ system: SUGGEST_PROMPT, user: buildUserMessage(input) }));
}

export function createToGerman(chat, { system = TO_GERMAN_PROMPT, withHistory = true } = {}) {
  return async ({ vi, history }) => {
    const text = await chat({
      system,
      user: withHistory
        ? `Câu tôi đã nói trước đó:\n${contextBlock(history || [])}\n\nCâu tiếng Việt tôi muốn nói:\n${vi}`
        : vi,
    });
    const data = parseObject(text);
    const de = typeof data.de === 'string' ? squash(data.de) : '';
    if (!de) throw new Error('LLM không trả về câu tiếng Đức');
    return {
      vi: typeof data.vi === 'string' && data.vi.trim() ? data.vi.trim() : vi,
      de,
      chunks: pickChunks(de, data.chunks),
      back: typeof data.back === 'string' ? data.back.trim() : '',
    };
  };
}
