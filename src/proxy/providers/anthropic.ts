/**
 * Anthropic Messages API Adapter
 *
 * Translates between OpenAI Chat Completions and Anthropic's /v1/messages.
 *
 *   OpenAI                                Anthropic
 *   ──────                                ─────────
 *   role:"system"                         system: "..." | [{type, text}, ...]
 *   role:"user", content:"hi"             role:"user", content:"hi"
 *   role:"user", content:[image,...]      role:"user", content:[{type:"image", source:...}, ...]
 *   role:"assistant", tool_calls:[...]    role:"assistant", content:[{type:"tool_use", id, name, input}]
 *   role:"tool", tool_call_id, content    role:"user", content:[{type:"tool_result", tool_use_id, content}]
 *
 *   tools:[{type:"function", function}]   tools:[{name, description, input_schema}]
 *
 * Streaming: Anthropic uses event-typed SSE (message_start, content_block_*,
 * message_delta, message_stop). We translate back to OpenAI Chat Completions
 * chunks so the rest of the proxy can stay protocol-agnostic.
 */

import type { ProviderAdapter, ProviderRequest } from "./types.js";

export class AnthropicAdapter implements ProviderAdapter {
  readonly name = "anthropic" as const;

  buildRequest(chatBody: any, apiKey: string): ProviderRequest {
    const body = this._translateRequest(chatBody);
    const baseUrl = (chatBody?._base_url || "").replace(/\/+$/, "");
    return {
      url: `${baseUrl}/v1/messages`,
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        // Anthropic requires this header to enable prompt caching for vision.
        ...(hasAnthropicBeta(chatBody) ? { "anthropic-beta": "prompt-caching-2024-07-31" } : {})
      },
      body: JSON.stringify(body)
    };
  }

  async completeChat(chatBody: any, apiKey: string): Promise<any> {
    const body = { ...this._translateRequest(chatBody), stream: false };
    const req: ProviderRequest = {
      url: this.buildRequest(chatBody, apiKey).url,
      headers: this.buildRequest(chatBody, apiKey).headers,
      body: JSON.stringify(body)
    };
    const res = await fetch(req.url, { method: "POST", headers: req.headers, body: req.body });
    const text = await res.text();
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text.slice(0, 250) };
    }
    if (!res.ok) {
      const err: any = new Error(data?.error?.message || `HTTP ${res.status}`);
      err.status = res.status;
      err.body = data;
      throw err;
    }
    return this._translateResponse(data, chatBody?.model || "anthropic");
  }

  async streamChat(
    chatBody: any,
    apiKey: string,
    onChunk: (chunk: any) => Promise<void>
  ): Promise<void> {
    const body = { ...this._translateRequest(chatBody), stream: true };
    const req: ProviderRequest = {
      url: this.buildRequest(chatBody, apiKey).url,
      headers: this.buildRequest(chatBody, apiKey).headers,
      body: JSON.stringify(body)
    };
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

    // Per-block state so we can stream tool_use incrementally
    type BlockState =
      | { kind: "text"; index: number }
      | { kind: "tool_use"; index: number; id: string; name: string; arguments: string };
    const blocks = new Map<number, BlockState>();
    const model = chatBody?.model || "anthropic";
    const requestId = `chatcmpl-${Date.now()}`;
    let sentRole = false;
    let finishReason: string | null = null;
    let usage: any = undefined;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        // Anthropic uses \r\n\r\n between events
        const events = buffer.split(/\r?\n\r?\n/);
        buffer = events.pop() || "";

        for (const evt of events) {
          if (!evt.trim()) continue;
          const parsed = this._parseSseEvent(evt);
          if (!parsed) continue;
          const { event, data } = parsed;
          if (!data || data.type === "ping") continue;

          if (event === "message_start") {
            const msg = data.message || {};
            if (!sentRole) {
              await onChunk({
                id: requestId,
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: msg.model || model,
                choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }]
              });
              sentRole = true;
            }
            if (msg.usage) usage = msg.usage;
          } else if (event === "content_block_start") {
            const cb = data.content_block || {};
            const idx = data.index;
            if (cb.type === "text") {
              blocks.set(idx, { kind: "text", index: idx });
            } else if (cb.type === "tool_use") {
              blocks.set(idx, { kind: "tool_use", index: idx, id: cb.id, name: cb.name, arguments: "" });
              await onChunk({
                id: requestId,
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model,
                choices: [{
                  index: 0,
                  delta: {
                    tool_calls: [{
                      index: idx,
                      id: cb.id,
                      type: "function",
                      function: { name: cb.name, arguments: "" }
                    }]
                  },
                  finish_reason: null
                }]
              });
            }
          } else if (event === "content_block_delta") {
            const delta = data.delta || {};
            const idx = data.index;
            if (delta.type === "text_delta") {
              await onChunk({
                id: requestId,
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model,
                choices: [{ index: 0, delta: { content: delta.text || "" }, finish_reason: null }]
              });
            } else if (delta.type === "input_json_delta") {
              const block = blocks.get(idx);
              if (block && block.kind === "tool_use") {
                block.arguments += delta.partial_json || "";
                await onChunk({
                  id: requestId,
                  object: "chat.completion.chunk",
                  created: Math.floor(Date.now() / 1000),
                  model,
                  choices: [{
                    index: 0,
                    delta: {
                      tool_calls: [{ index: idx, function: { arguments: delta.partial_json || "" } }]
                    },
                    finish_reason: null
                  }]
                });
              }
            }
          } else if (event === "content_block_stop") {
            // no-op; the block state has all the data we need
          } else if (event === "message_delta") {
            if (data.delta?.stop_reason) finishReason = data.delta.stop_reason;
            if (data.usage) usage = mergeUsage(usage, data.usage);
          } else if (event === "message_stop") {
            // Final chunk — emit finish_reason
            await onChunk({
              id: requestId,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [{
                index: 0,
                delta: {},
                finish_reason: this._mapStopReason(finishReason)
              }]
            });
          } else if (event === "error") {
            throw new Error(data.error?.message || "Anthropic stream error");
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    // If the stream ended without an explicit message_stop, emit one
    if (finishReason !== null) {
      // already sent
    }
  }

  // ──────────────────────────────────────────────────────────────
  //  Internal helpers
  // ──────────────────────────────────────────────────────────────

  private _parseSseEvent(evt: string): { event: string; data: any } | null {
    let event = "message";
    let dataLines: string[] = [];
    for (const line of evt.split(/\r?\n/)) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length === 0) return null;
    const dataStr = dataLines.join("\n");
    try {
      return { event, data: JSON.parse(dataStr) };
    } catch {
      return null;
    }
  }

  private _translateRequest(chatBody: any): any {
    const messages = Array.isArray(chatBody.messages) ? chatBody.messages : [];
    let systemPrompt: any = "";
    const out: any[] = [];

    for (const m of messages) {
      if (!m || !m.role) continue;
      if (m.role === "system") {
        // Anthropic supports a single system string OR an array of blocks.
        const text = typeof m.content === "string" ? m.content : extractText(m.content);
        if (text) {
          systemPrompt = systemPrompt ? `${systemPrompt}\n\n${text}` : text;
        }
        continue;
      }
      if (m.role === "tool") {
        out.push({
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: m.tool_call_id,
            content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
            ...(m.name ? { tool_name: m.name } : {})
          }]
        });
        continue;
      }
      if (m.role === "assistant") {
        const blocks: any[] = [];
        const text = typeof m.content === "string"
          ? m.content
          : (Array.isArray(m.content) ? extractText(m.content) : "");
        if (text) blocks.push({ type: "text", text });
        if (Array.isArray(m.tool_calls)) {
          for (const tc of m.tool_calls) {
            let input: any = {};
            const raw = tc.function?.arguments;
            if (typeof raw === "string" && raw) {
              try { input = JSON.parse(raw); } catch { input = { _raw: raw }; }
            } else if (typeof raw === "object" && raw !== null) {
              input = raw;
            }
            blocks.push({
              type: "tool_use",
              id: tc.id,
              name: tc.function?.name || tc.name || "",
              input
            });
          }
        }
        if (blocks.length > 0) {
          out.push({ role: "assistant", content: blocks });
        }
        continue;
      }
      if (m.role === "user") {
        out.push({ role: "user", content: this._convertUserContent(m.content) });
        continue;
      }
    }

    const req: any = {
      model: chatBody.model,
      messages: out,
      max_tokens: chatBody.max_tokens || chatBody.max_output_tokens || 8192
    };
    if (systemPrompt) req.system = systemPrompt;
    if (chatBody.temperature !== undefined) req.temperature = chatBody.temperature;
    if (chatBody.top_p !== undefined) req.top_p = chatBody.top_p;
    if (chatBody.stop) req.stop_sequences = Array.isArray(chatBody.stop) ? chatBody.stop : [chatBody.stop];
    if (chatBody.reasoning_effort) {
      // Map OpenAI reasoning_effort -> Anthropic thinking budget
      const effort = String(chatBody.reasoning_effort) as "low" | "medium" | "high";
      const budget = ({ low: 1024, medium: 4096, high: 8192 } as Record<string, number>)[effort] || 4096;
      req.thinking = { type: "enabled", budget_tokens: budget };
      // Anthropic requires temperature=1 with thinking
      delete req.temperature;
    }
    if (Array.isArray(chatBody.tools) && chatBody.tools.length > 0) {
      req.tools = chatBody.tools
        .map((t: any) => {
          if (t.type === "function") {
            const f = t.function || {};
            return {
              name: f.name,
              description: f.description || "",
              input_schema: f.parameters || { type: "object", properties: {} }
            };
          }
          return null;
        })
        .filter(Boolean);
    }

    return req;
  }

  private _convertUserContent(content: any): any {
    if (content === undefined || content === null) return "";
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content.map((part: any) => {
        if (!part) return null;
        if (typeof part === "string") return { type: "text", text: part };
        if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
          return { type: "text", text: String(part.text || "") };
        }
        if (part.type === "image_url" || part.type === "input_image") {
          const url = part.image_url?.url || part.source?.url || part.url || "";
          const m = typeof url === "string" ? url.match(/^data:(image\/\w+);base64,(.+)$/) : null;
          if (m) {
            return {
              type: "image",
              source: { type: "base64", media_type: m[1], data: m[2] }
            };
          }
          if (typeof url === "string" && /^https?:\/\//.test(url)) {
            return { type: "image", source: { type: "url", url } };
          }
          return { type: "text", text: `[unsupported image: ${String(url).slice(0, 50)}...]` };
        }
        if (part.type === "input_file" || part.type === "file") {
          return { type: "text", text: `[file: ${part.file_data ? "(binary)" : part.filename || ""}]` };
        }
        return { type: "text", text: String(part.text || part.content || JSON.stringify(part)) };
      }).filter(Boolean);
    }
    return String(content);
  }

  private _translateResponse(resp: any, requestedModel: string): any {
    const content = Array.isArray(resp?.content) ? resp.content : [];
    const textParts: string[] = [];
    const toolCalls: any[] = [];
    for (const block of content) {
      if (block.type === "text") {
        textParts.push(block.text || "");
      } else if (block.type === "tool_use") {
        toolCalls.push({
          id: block.id,
          type: "function",
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input || {})
          }
        });
      }
    }
    return {
      id: resp?.id || `chatcmpl-${Date.now()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: resp?.model || requestedModel,
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content: textParts.join("") || null,
          tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
          reasoning_content: extractReasoningFromResponse(resp)
        },
        finish_reason: this._mapStopReason(resp?.stop_reason)
      }],
      usage: resp?.usage
    };
  }

  private _mapStopReason(reason: string | null | undefined): string {
    switch (reason) {
      case "end_turn":
      case "stop_sequence":
        return "stop";
      case "tool_use":
        return "tool_calls";
      case "max_tokens":
        return "length";
      default:
        return "stop";
    }
  }
}

function hasAnthropicBeta(_chatBody: any): boolean {
  return false;
}

function mergeUsage(prev: any, next: any): any {
  if (!prev) return next;
  if (!next) return prev;
  return {
    input_tokens: prev.input_tokens || 0,
    output_tokens: next.output_tokens ?? prev.output_tokens,
    cache_read_input_tokens: prev.cache_read_input_tokens,
    cache_creation_input_tokens: prev.cache_creation_input_tokens
  };
}

function extractText(content: any): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((c: any) => {
      if (typeof c === "string") return c;
      if (c?.type === "text" || c?.type === "input_text" || c?.type === "output_text") return c.text || "";
      if (c?.text) return c.text;
      return "";
    }).filter(Boolean).join("");
  }
  return "";
}

function extractReasoningFromResponse(resp: any): string | undefined {
  if (!Array.isArray(resp?.content)) return undefined;
  for (const block of resp.content) {
    if (block?.type === "thinking" && typeof block.thinking === "string") {
      return block.thinking;
    }
  }
  return undefined;
}
