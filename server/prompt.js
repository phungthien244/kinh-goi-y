// Prompts and response parsing, shared by every LLM provider.
// A provider is a `chat({ system, user })` function that returns the model's text.

export const SUGGEST_PROMPT = `Bạn hỗ trợ một người Việt đang học tiếng Đức (mục tiêu A1) nói chuyện trực tiếp với người Đức.
Bạn nhận câu tiếng Đức người đối diện vừa nói (có thể có lỗi nhận dạng giọng nói) và vài lượt hội thoại trước đó.

Trả về DUY NHẤT một object JSON, không kèm chữ nào khác:
{"vi": "<dịch câu vừa nói sang tiếng Việt, tự nhiên, ngắn gọn>",
 "suggestions": [{"de": "<câu trả lời tiếng Đức>", "vi": "<nghĩa tiếng Việt ngắn>"}]}

Quy tắc cho "suggestions":
- 2 đến 3 câu trả lời khác hướng nhau (ví dụ: đồng ý / hỏi lại / từ chối lịch sự), phù hợp ngữ cảnh.
- Tiếng Đức trình độ A1: tối đa 8 từ, một mệnh đề, thì hiện tại; được dùng möchte / kann / muss; không dùng mệnh đề phụ (weil, dass, wenn).
- Chỉ dùng từ vựng A1 thông dụng. Câu khó thì chọn cách nói đơn giản hơn, kể cả khi mất một chút sắc thái.
- Dùng "Sie" trừ khi người kia đang dùng "du".
- Nếu câu nhận được vô nghĩa hoặc quá ngắn để hiểu, đặt một gợi ý là xin nhắc lại, ví dụ "Entschuldigung, können Sie das wiederholen?".`;

export const TO_GERMAN_PROMPT = `Bạn giúp một người Việt đang học tiếng Đức (mục tiêu A1) nói điều họ muốn với người Đức đang đứng trước mặt.
Bạn nhận câu tiếng Việt họ muốn nói (có thể có lỗi nhận dạng giọng nói) và vài lượt hội thoại trước đó.

Trả về DUY NHẤT một object JSON, không kèm chữ nào khác:
{"vi": "<câu tiếng Việt đã sửa lỗi nhận dạng nếu cần>", "de": "<câu tiếng Đức để họ đọc to>"}

Quy tắc cho "de":
- Giữ đúng ý người nói, tự nhiên như người Đức nói trong tình huống này.
- Trình độ A1: mỗi câu tối đa 8 từ, một mệnh đề, thì hiện tại; được dùng möchte / kann / muss; không dùng mệnh đề phụ.
- Ý dài hoặc phức tạp thì nói đơn giản lại bằng từ vựng A1 và tách thành 2–3 câu ngắn, kể cả khi mất một chút sắc thái.
- Dùng "Sie" trừ khi trong hội thoại người kia đang dùng "du".`;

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

export function createToGerman(chat) {
  return async ({ vi, history }) => {
    const text = await chat({
      system: TO_GERMAN_PROMPT,
      user: `Hội thoại trước đó:\n${contextBlock(history)}\n\nCâu tiếng Việt tôi muốn nói:\n${vi}`,
    });
    const data = parseObject(text);
    const de = typeof data.de === 'string' ? data.de.trim() : '';
    if (!de) throw new Error('LLM không trả về câu tiếng Đức');
    return { vi: typeof data.vi === 'string' && data.vi.trim() ? data.vi.trim() : vi, de };
  };
}
