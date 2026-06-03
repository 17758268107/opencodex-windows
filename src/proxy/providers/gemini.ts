/**
 * Google Gemini generateContent Adapter
 *
 * Translates between OpenAI Chat Completions and Gemini's
 * /v1beta/models/{model}:generateContent (or :streamGenerateContent).
 *
 *   OpenAI                              Gemini
 *   ──────                              ──────
 *   role:"system"                       systemInstruction.parts[].text
 *   role:"user", content:"hi"           contents[{role:"user", parts:[{text:"hi"}]}]
 *   role:"user", content:[image]        contents[{role:"user", parts:[{inlineData:{mimeType,data}}]}]
 *   role:"assistant", tool_calls        contents[{role:"model", parts:[{functionCall:{name,args}}]}]
 *   role:"tool", tool_call_id, content  contents[{role:"user", parts:[{functionResponse:{name,response}}]}]
 *
 *   tools:[{type:"function", function}] tools:[{functionDeclarations:[{name,description,parameters}]}]
 *
 * Streaming: Gemini emits one JSON object per SSE message; the `parts` are
 * appended incrementally. We translate to OpenAI Chat Completions deltas.
 */

import type { ProviderAdapter, ProviderRequest } from "./types.js";

export class GeminiAdapter implements ProviderAdapter {
  readonly name = "gemini" as const;

  buildRequest(chatBody: any, apiKey: string): ProviderRequest {
    const body = this._translateRequest(chatBody);
    const model = encodeURIComponent(chatBody?.model || "gemini-1.5-pro");
    const baseUrl = (chatBody?._base_url || "").replace(/\/+$/, "");
    return {
      url: `${baseUrl}/v1beta/models/${model}:generateContent`,
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey
      },
      body: JSON.stringify(body)
    };
  }

  async completeChat(chatBody: any, apiKey: string): Promise<any> {
    const body = this._translateRequest(chatBody);
    const model = encodeURIComponent(chatBody?.model || "gemini-1.5-pro");
    const baseUrl = (chatBody?._base_url || "").replace(/\/+$/, "");
    const url = `${baseUrl}/v1beta/models/${model}:generateContent`;

    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(body)
    });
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
    return this._translateResponse(data, chatBody?.model || "gemini");
  }

  async streamChat(
    chatBody: any,
    apiKey: string,
    onChunk: (chunk: any) => Promise<void>
  ): Promise<void> {
    const body = this._translateRequest(chatBody);
    const model = encodeURIComponent(chatBody?.model || "gemini-1.5-pro");
    const baseUrl = (chatBody?._base_url || "").replace(/\/+$/, "");
    const url = `${baseUrl}/v1beta/models/${model}:streamGenerateContent?alt=sse`;

    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(body)
    });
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
    const requestId = `chatcmpl-${Date.now()}`;
    let sentRole = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split(/\r?\n\r?\n/);
        buffer = events.pop() || "";

        for (const evt of events) {
          if (!evt.trim()) continue;
          const dataLines: string[] = [];
          for (const line of evt.split(/\r?\n/)) {
            if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trim());
            }
          }
          if (dataLines.length === 0) continue;
          const dataStr = dataLines.join("\n");
          let data: any;
          try {
            data = JSON.parse(dataStr);
          } catch {
            continue;
          }
          const candidate = data?.candidates?.[0];
          if (!candidate) continue;
          const parts = candidate?.content?.parts || [];

          if (!sentRole) {
            await onChunk({
              id: requestId,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: chatBody?.model || "gemini",
              choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }]
            });
            sentRole = true;
          }

          for (let i = 0; i < parts.length; i++) {
            const part = parts[i];
            if (part.text) {
              await onChunk({
                id: requestId,
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: chatBody?.model || "gemini",
                choices: [{ index: 0, delta: { content: part.text }, finish_reason: null }]
              });
            } else if (part.functionCall) {
              const fc = part.functionCall;
              // Use the part index as a stable tool_call slot
              const toolId = `call_${i}_${Date.now()}`;
              await onChunk({
                id: requestId,
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: chatBody?.model || "gemini",
                choices: [{
                  index: 0,
                  delta: {
                    tool_calls: [{
                      index: i,
                      id: toolId,
                      type: "function",
                      function: {
                        name: fc.name || "",
                        arguments: JSON.stringify(fc.args || {})
                      }
                    }]
                  },
                  finish_reason: null
                }]
              });
            }
          }

          if (candidate.finishReason) {
            const mapped = this._mapFinishReason(candidate.finishReason);
            await onChunk({
              id: requestId,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: chatBody?.model || "gemini",
              choices: [{ index: 0, delta: {}, finish_reason: mapped }]
            });
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  // ──────────────────────────────────────────────────────────────
  //  Internal helpers
  // ──────────────────────────────────────────────────────────────

  private _translateRequest(chatBody: any): any {
    const messages = Array.isArray(chatBody.messages) ? chatBody.messages : [];
    let systemText = "";
    const contents: any[] = [];

    for (const m of messages) {
      if (!m || !m.role) continue;
      if (m.role === "system") {
        const text = typeof m.content === "string" ? m.content : extractText(m.content);
        if (text) {
          systemText = systemText ? `${systemText}\n\n${text}` : text;
        }
        continue;
      }
      if (m.role === "tool") {
        // Collect any preceding tool messages into a single user turn
        const last = contents[contents.length - 1];
        const newPart: any = {
          functionResponse: {
            name: m.name || m.tool_call_id || "",
            response: parseToolContent(m.content)
          }
        };
        if (last && last.role === "user" && Array.isArray(last.parts) && last.parts.some((p: any) => p.functionResponse)) {
          last.parts.push(newPart);
        } else {
          contents.push({ role: "user", parts: [newPart] });
        }
        continue;
      }
      if (m.role === "assistant") {
        const parts: any[] = [];
        const text = typeof m.content === "string"
          ? m.content
          : (Array.isArray(m.content) ? extractText(m.content) : "");
        if (text) parts.push({ text });
        if (Array.isArray(m.tool_calls)) {
          for (const tc of m.tool_calls) {
            let args: any = {};
            const raw = tc.function?.arguments;
            if (typeof raw === "string" && raw) {
              try { args = JSON.parse(raw); } catch { args = { _raw: raw }; }
            } else if (typeof raw === "object" && raw !== null) {
              args = raw;
            }
            parts.push({ functionCall: { name: tc.function?.name || tc.name || "", args } });
          }
        }
        if (parts.length > 0) contents.push({ role: "model", parts });
        continue;
      }
      if (m.role === "user") {
        contents.push({ role: "user", parts: this._convertUserContent(m.content) });
        continue;
      }
    }

    const out: any = { contents };
    if (systemText) {
      out.systemInstruction = { parts: [{ text: systemText }] };
    }

    const genConfig: any = {};
    if (chatBody.temperature !== undefined) genConfig.temperature = chatBody.temperature;
    if (chatBody.top_p !== undefined) genConfig.topP = chatBody.top_p;
    if (chatBody.max_tokens || chatBody.max_output_tokens) {
      genConfig.maxOutputTokens = chatBody.max_tokens || chatBody.max_output_tokens;
    }
    if (chatBody.stop) {
      genConfig.stopSequences = Array.isArray(chatBody.stop) ? chatBody.stop : [chatBody.stop];
    }
    if (Object.keys(genConfig).length > 0) {
      out.generationConfig = genConfig;
    }

    if (Array.isArray(chatBody.tools) && chatBody.tools.length > 0) {
      const declarations = chatBody.tools
        .map((t: any) => {
          if (t.type === "function") {
            const f = t.function || {};
            return {
              name: f.name,
              description: f.description || "",
              parameters: cleanSchemaForGemini(f.parameters)
            };
          }
          return null;
        })
        .filter(Boolean);
      if (declarations.length > 0) {
        out.tools = [{ functionDeclarations: declarations }];
      }
    }

    return out;
  }

  private _convertUserContent(content: any): any[] {
    if (content === undefined || content === null) return [{ text: "" }];
    if (typeof content === "string") return [{ text: content }];
    if (Array.isArray(content)) {
      const out: any[] = [];
      for (const part of content) {
        if (!part) continue;
        if (typeof part === "string") {
          out.push({ text: part });
          continue;
        }
        if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
          out.push({ text: String(part.text || "") });
        } else if (part.type === "image_url" || part.type === "input_image") {
          const url = part.image_url?.url || part.source?.url || part.url || "";
          const m = typeof url === "string" ? url.match(/^data:(image\/\w+);base64,(.+)$/) : null;
          if (m) {
            out.push({ inlineData: { mimeType: m[1], data: m[2] } });
          } else if (typeof url === "string" && /^https?:\/\//.test(url)) {
            out.push({ fileData: { mimeType: "image/jpeg", fileUri: url } });
          } else {
            out.push({ text: `[unsupported image]` });
          }
        } else if (part.type === "input_file") {
          // Gemini does not support arbitrary files in the chat API; fall back to text
          out.push({ text: `[file: ${part.filename || "binary"}]` });
        } else if (part.text) {
          out.push({ text: String(part.text) });
        }
      }
      if (out.length === 0) out.push({ text: "" });
      return out;
    }
    return [{ text: String(content) }];
  }

  private _translateResponse(resp: any, requestedModel: string): any {
    const candidate = resp?.candidates?.[0] || {};
    const parts = candidate?.content?.parts || [];
    const textParts: string[] = [];
    const toolCalls: any[] = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (p.text) textParts.push(p.text);
      if (p.functionCall) {
        toolCalls.push({
          id: `call_${i}_${Date.now()}`,
          type: "function",
          function: {
            name: p.functionCall.name,
            arguments: JSON.stringify(p.functionCall.args || {})
          }
        });
      }
    }
    const usage = resp?.usageMetadata ? {
      prompt_tokens: resp.usageMetadata.promptTokenCount,
      completion_tokens: resp.usageMetadata.candidatesTokenCount,
      total_tokens: resp.usageMetadata.totalTokenCount
    } : undefined;
    return {
      id: `chatcmpl-${Date.now()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: resp?.modelVersion || requestedModel,
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content: textParts.join("") || null,
          tool_calls: toolCalls.length > 0 ? toolCalls : undefined
        },
        finish_reason: this._mapFinishReason(candidate.finishReason)
      }],
      usage
    };
  }

  private _mapFinishReason(reason: string | null | undefined): string {
    switch (reason) {
      case "STOP":
        return "stop";
      case "MAX_TOKENS":
        return "length";
      case "SAFETY":
      case "RECITATION":
      case "BLOCKLIST":
        return "content_filter";
      default:
        return "stop";
    }
  }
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

function parseToolContent(content: any): any {
  if (typeof content === "string") {
    try { return JSON.parse(content); } catch { return { result: content }; }
  }
  if (typeof content === "object" && content !== null) return content;
  return { result: String(content) };
}

/**
 * Gemini's function-declaring parameters don't support the `additionalProperties`,
 * `default`, or `$schema` keywords that OpenAI-style JSON schemas often include.
 * We strip the ones that Gemini rejects hard.
 */
function cleanSchemaForGemini(schema: any): any {
  if (!schema || typeof schema !== "object") return schema;
  if (Array.isArray(schema)) return schema.map(cleanSchemaForGemini);
  const out: any = {};
  for (const k of Object.keys(schema)) {
    if (k === "additionalProperties" || k === "default" || k === "$schema" || k === "title") continue;
    out[k] = cleanSchemaForGemini(schema[k]);
  }
  return out;
}
