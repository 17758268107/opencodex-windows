/**
 * Ollama Adapter
 *
 * Talks to a local Ollama instance over its native /api/chat endpoint
 * (as opposed to the OpenAI-compatible /v1/chat/completions mirror).
 *
 *   OpenAI                              Ollama
 *   ──────                              ──────
 *   messages: [...], stream:true        messages: [...], stream:true
 *   temperature / top_p                 options: { temperature, top_p, num_predict }
 *   tools: [{type, function}]          tools: [{type, function}]   (same shape)
 *   response.choices[0].message.*       response.message.*
 *   tool_calls[].function.arguments     tool_calls[].function.arguments (object, not string)
 *
 * No authentication is required when Ollama is on localhost.
 */

import type { ProviderAdapter, ProviderRequest } from "./types.js";

export class OllamaAdapter implements ProviderAdapter {
  readonly name = "ollama" as const;

  buildRequest(chatBody: any, apiKey: string): ProviderRequest {
    const body = this._translateRequest(chatBody);
    const baseUrl = (chatBody?._base_url || "http://localhost:11434").replace(/\/+$/, "");
    return {
      url: `${baseUrl}/api/chat`,
      headers: {
        "Content-Type": "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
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
      const err: any = new Error(data?.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.body = data;
      throw err;
    }
    return this._translateResponse(data, chatBody?.model || "ollama");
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
    const requestId = `chatcmpl-${Date.now()}`;
    let sentRole = false;
    let finishReason: string = "stop";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          let data: any;
          try {
            data = JSON.parse(line);
          } catch {
            continue;
          }

          if (!sentRole) {
            await onChunk({
              id: requestId,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: data.model || chatBody?.model || "ollama",
              choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }]
            });
            sentRole = true;
          }

          const message = data.message || {};
          if (message.content) {
            await onChunk({
              id: requestId,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: data.model || chatBody?.model || "ollama",
              choices: [{ index: 0, delta: { content: message.content }, finish_reason: null }]
            });
          }
          if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
            for (let i = 0; i < message.tool_calls.length; i++) {
              const tc = message.tool_calls[i];
              const argsObj = tc.function?.arguments;
              const argsStr = typeof argsObj === "string"
                ? argsObj
                : JSON.stringify(argsObj ?? {});
              await onChunk({
                id: requestId,
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: data.model || chatBody?.model || "ollama",
                choices: [{
                  index: 0,
                  delta: {
                    tool_calls: [{
                      index: i,
                      id: `call_${Date.now()}_${i}`,
                      type: "function",
                      function: {
                        name: tc.function?.name || "",
                        arguments: argsStr
                      }
                    }]
                  },
                  finish_reason: null
                }]
              });
            }
          }

          if (data.done) {
            finishReason = data.done_reason || "stop";
            await onChunk({
              id: requestId,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: data.model || chatBody?.model || "ollama",
              choices: [{ index: 0, delta: {}, finish_reason: finishReason }]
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
    const out: any = {
      model: chatBody.model,
      messages
    };

    const options: any = {};
    if (chatBody.temperature !== undefined) options.temperature = chatBody.temperature;
    if (chatBody.top_p !== undefined) options.top_p = chatBody.top_p;
    if (chatBody.max_tokens || chatBody.max_output_tokens) {
      options.num_predict = chatBody.max_tokens || chatBody.max_output_tokens;
    }
    if (chatBody.stop) {
      options.stop = Array.isArray(chatBody.stop) ? chatBody.stop : [chatBody.stop];
    }
    if (Object.keys(options).length > 0) out.options = options;

    if (Array.isArray(chatBody.tools) && chatBody.tools.length > 0) {
      out.tools = chatBody.tools;
    }

    return out;
  }

  private _translateResponse(resp: any, requestedModel: string): any {
    const message = resp?.message || {};
    const toolCalls: any[] = [];
    if (Array.isArray(message.tool_calls)) {
      for (let i = 0; i < message.tool_calls.length; i++) {
        const tc = message.tool_calls[i];
        const argsObj = tc.function?.arguments;
        const argsStr = typeof argsObj === "string" ? argsObj : JSON.stringify(argsObj ?? {});
        toolCalls.push({
          id: `call_${Date.now()}_${i}`,
          type: "function",
          function: {
            name: tc.function?.name || "",
            arguments: argsStr
          }
        });
      }
    }
    return {
      id: `chatcmpl-${Date.now()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: resp?.model || requestedModel,
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content: message.content || null,
          tool_calls: toolCalls.length > 0 ? toolCalls : undefined
        },
        finish_reason: resp?.done_reason || "stop"
      }],
      usage: {
        prompt_tokens: resp?.prompt_eval_count || 0,
        completion_tokens: resp?.eval_count || 0,
        total_tokens: (resp?.prompt_eval_count || 0) + (resp?.eval_count || 0)
      }
    };
  }
}
