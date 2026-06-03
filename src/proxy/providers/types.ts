/**
 * OpenCodex Provider Adapter Interface
 *
 * The proxy layer converts Codex's Anthropic-style Responses API into
 * OpenAI Chat Completions format (see proxy/translator.ts). The result is
 * then handed to a Provider Adapter which knows how to talk to the
 * upstream service — be it OpenAI-compatible, Anthropic Messages, Gemini
 * generateContent, or Ollama.
 *
 * All adapters present the same surface to the proxy:
 *   - completeChat(chatBody, apiKey) -> Promise<OpenAIChatResponse>
 *   - streamChat(chatBody, apiKey, onChunk) -> Promise<void>
 *
 * The Chat Completions body shape is identical for every adapter. Each
 * adapter is responsible for protocol translation in both directions.
 */

export type ProviderProtocol = "openai-compatible" | "anthropic" | "gemini" | "ollama";

export interface ProviderConfig {
  name: string;
  base_url: string;
  api_key: string;
  /** Defaults to "openai-compatible" when omitted. */
  protocol?: ProviderProtocol;
  vision_model?: string;
}

export interface ProviderRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export interface ChatChunk {
  /** OpenAI Chat Completions delta format, ready to be forwarded. */
  delta: any;
  /** True when the upstream has signalled end of stream. */
  done?: boolean;
}

export interface ProviderAdapter {
  readonly name: ProviderProtocol;
  /**
   * Translate an OpenAI Chat Completions body into a provider-specific
   * HTTP request. The returned `body` is a JSON string.
   */
  buildRequest(chatBody: any, apiKey: string): ProviderRequest;

  /**
   * Send a non-streaming chat completion. Returns a parsed OpenAI Chat
   * Completions response body.
   */
  completeChat(chatBody: any, apiKey: string): Promise<any>;

  /**
   * Send a streaming chat completion. Each OpenAI-format chunk is yielded
   * via `onChunk`. The caller is responsible for converting it to
   * Responses API events.
   */
  streamChat(
    chatBody: any,
    apiKey: string,
    onChunk: (chunk: any) => Promise<void>
  ): Promise<void>;
}

import { OpenAICompatibleAdapter } from "./openai.js";
import { AnthropicAdapter } from "./anthropic.js";
import { GeminiAdapter } from "./gemini.js";
import { OllamaAdapter } from "./ollama.js";

/** Pick the right adapter for a provider config. */
export function getAdapter(protocol?: string): ProviderAdapter {
  switch (protocol) {
    case "anthropic":
      return new AnthropicAdapter();
    case "gemini":
      return new GeminiAdapter();
    case "ollama":
      return new OllamaAdapter();
    case "openai-compatible":
    default:
      return new OpenAICompatibleAdapter();
  }
}
