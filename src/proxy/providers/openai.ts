/**
 * OpenAI-compatible Adapter
 *
 * The default adapter. Talks to any service that exposes an OpenAI-shaped
 * /chat/completions endpoint (DeepSeek, SiliconFlow, OpenAI, Groq, Mistral,
 * Ollama's /v1 mirror, etc.).
 *
 * This is intentionally a thin wrapper — the heavy translation work
 * (Responses -> Chat Completions) is done by proxy/translator.ts, and the
 * raw Chat Completions body is forwarded as-is.
 */

import type { ProviderAdapter, ProviderRequest } from "./types.js";

export class OpenAICompatibleAdapter implements ProviderAdapter {
  readonly name = "openai-compatible" as const;

  buildRequest(chatBody: any, apiKey: string): ProviderRequest {
    const baseUrl = this._baseUrl(chatBody);
    return {
      url: `${baseUrl}/chat/completions`,
      headers: {
        "Content-Type": "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
      },
      body: JSON.stringify(chatBody)
    };
  }

  async completeChat(chatBody: any, apiKey: string): Promise<any> {
    const req = this.buildRequest(chatBody, apiKey);
    const res = await fetch(req.url, { method: "POST", headers: req.headers, body: req.body });
    const text = await res.text();
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text.slice(0, 250) };
    }
    if (!res.ok) {
      // Bubble up error with status preserved.
      const err: any = new Error(typeof data === "object" && data?.error ? (data.error.message || data.error) : `HTTP ${res.status}`);
      err.status = res.status;
      err.body = data;
      throw err;
    }
    return data;
  }

  async streamChat(
    chatBody: any,
    apiKey: string,
    onChunk: (chunk: any) => Promise<void>
  ): Promise<void> {
    const req = this.buildRequest(chatBody, apiKey);
    const res = await fetch(req.url, { method: "POST", headers: req.headers, body: req.body });
    if (!res.ok) {
      const errorText = await res.text();
      throw new Error(`HTTP ${res.status}: ${errorText.slice(0, 250)}`);
    }
    if (!res.body) {
      throw new Error("Upstream returned no response body");
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || line === "data: [DONE]") continue;
          if (!line.startsWith("data: ")) continue;
          try {
            const chunk = JSON.parse(line.slice(6));
            await onChunk(chunk);
          } catch {
            // ignore malformed chunk
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  /**
   * Allows callers to override the base URL per-request by stashing it in
   * `_base_url` on the chat body. Falls back to the default.
   */
  private _baseUrl(chatBody: any): string {
    return (chatBody && chatBody._base_url) || (chatBody && chatBody.base_url) || "";
  }
}
