// Any OpenAI-compatible chat server, e.g. llama.cpp's `llama-server` running on the phone.

export function createOpenAiChat({
  baseUrl, apiKey = '', model = 'local', timeoutMs = 30000, maxTokens = 300, temperature = 0.2,
}) {
  const url = `${baseUrl.replace(/\/+$/, '')}/v1/chat/completions`;
  return async function chat({ system, user, json = true }) {
    const res = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        model,
        temperature,
        max_tokens: maxTokens,
        ...(json ? { response_format: { type: 'json_object' } } : {}),
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Local LLM ${res.status}: ${body.slice(0, 200)}`);
    }
    const data = await res.json();
    return data.choices?.[0]?.message?.content || '';
  };
}
