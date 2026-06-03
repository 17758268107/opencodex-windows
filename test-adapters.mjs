// End-to-end test for the 4 provider adapters.
// We don't have real API keys, so we use mock servers via Node's http module
// to validate that each adapter generates the right URL / headers / body and
// correctly parses responses.

import http from "node:http";
import { getAdapter } from "./dist/proxy/providers/types.js";

function startMockServer(handler) {
  return new Promise((resolve) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        let json = null;
        try { json = JSON.parse(body); } catch {}
        requests.push({ method: req.method, url: req.url, headers: req.headers, body, json });
        handler(req, res, body, json);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({ server, port, requests });
    });
  });
}

const chatBody = {
  model: "test-model",
  messages: [
    { role: "system", content: "You are helpful." },
    { role: "user", content: "Hi" }
  ],
  temperature: 0.5,
  max_tokens: 100
};

async function testOpenAI() {
  console.log("\n=== OpenAI-Compatible Adapter ===");
  const { server, port, requests } = await startMockServer((req, res, body, json) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion",
      created: 123,
      model: "test-model",
      choices: [{ index: 0, message: { role: "assistant", content: "Hello!" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    }));
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const adapter = getAdapter("openai-compatible");
  const result = await adapter.completeChat({ ...chatBody, _base_url: baseUrl }, "sk-test");
  console.log("URL hit:", requests[0].url);
  console.log("Headers:", { Authorization: requests[0].headers.authorization, "Content-Type": requests[0].headers["content-type"] });
  console.log("Response:", result.choices[0].message.content);
  server.close();
  if (requests[0].url !== "/chat/completions") throw new Error("Wrong URL: " + requests[0].url);
  if (!requests[0].headers.authorization?.startsWith("Bearer ")) throw new Error("Missing auth");
  if (result.choices[0].message.content !== "Hello!") throw new Error("Bad response");
  console.log("PASS");
}

async function testAnthropic() {
  console.log("\n=== Anthropic Adapter ===");
  const { server, port, requests } = await startMockServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-test",
      content: [{ type: "text", text: "Hi from Claude" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 5 }
    }));
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const adapter = getAdapter("anthropic");
  const result = await adapter.completeChat({ ...chatBody, model: "claude-test", _base_url: baseUrl }, "sk-ant-test");
  console.log("URL hit:", requests[0].url);
  console.log("x-api-key:", requests[0].headers["x-api-key"]);
  console.log("anthropic-version:", requests[0].headers["anthropic-version"]);
  console.log("Translated request model:", requests[0].json.model);
  console.log("Translated system:", requests[0].json.system);
  console.log("Translated messages:", JSON.stringify(requests[0].json.messages));
  console.log("Translated response:", result.choices[0].message.content);
  server.close();
  if (requests[0].url !== "/v1/messages") throw new Error("Wrong URL: " + requests[0].url);
  if (requests[0].headers["x-api-key"] !== "sk-ant-test") throw new Error("Missing x-api-key");
  if (requests[0].headers["anthropic-version"] !== "2023-06-01") throw new Error("Missing version");
  if (requests[0].json.system !== "You are helpful.") throw new Error("System not translated");
  if (result.choices[0].message.content !== "Hi from Claude") throw new Error("Bad response");
  console.log("PASS");
}

async function testGemini() {
  console.log("\n=== Gemini Adapter ===");
  const { server, port, requests } = await startMockServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      candidates: [{
        content: { parts: [{ text: "Hi from Gemini" }], role: "model" },
        finishReason: "STOP"
      }],
      modelVersion: "gemini-test",
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }
    }));
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const adapter = getAdapter("gemini");
  const result = await adapter.completeChat({ ...chatBody, model: "gemini-test", _base_url: baseUrl }, "goog-test-key");
  console.log("URL hit:", requests[0].url);
  console.log("x-goog-api-key:", requests[0].headers["x-goog-api-key"]);
  console.log("Translated contents:", JSON.stringify(requests[0].json.contents));
  console.log("Translated systemInstruction:", JSON.stringify(requests[0].json.systemInstruction));
  console.log("Translated response:", result.choices[0].message.content);
  server.close();
  if (!requests[0].url.includes("/v1beta/models/gemini-test:generateContent")) throw new Error("Wrong URL: " + requests[0].url);
  if (requests[0].headers["x-goog-api-key"] !== "goog-test-key") throw new Error("Missing key");
  if (requests[0].json.systemInstruction?.parts?.[0]?.text !== "You are helpful.") throw new Error("System not translated");
  if (result.choices[0].message.content !== "Hi from Gemini") throw new Error("Bad response");
  console.log("PASS");
}

async function testOllama() {
  console.log("\n=== Ollama Adapter ===");
  const { server, port, requests } = await startMockServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      model: "llama3-test",
      message: { role: "assistant", content: "Hi from Ollama" },
      done: true,
      done_reason: "stop",
      prompt_eval_count: 10,
      eval_count: 5
    }));
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const adapter = getAdapter("ollama");
  const result = await adapter.completeChat({ ...chatBody, model: "llama3-test", _base_url: baseUrl }, "");
  console.log("URL hit:", requests[0].url);
  console.log("Translated body:", JSON.stringify(requests[0].json));
  console.log("Translated response:", result.choices[0].message.content);
  console.log("Usage:", result.usage);
  server.close();
  if (requests[0].url !== "/api/chat") throw new Error("Wrong URL: " + requests[0].url);
  if (requests[0].json.model !== "llama3-test") throw new Error("Model not passed");
  if (result.choices[0].message.content !== "Hi from Ollama") throw new Error("Bad response");
  console.log("PASS");
}

async function testDefault() {
  console.log("\n=== Default (no protocol) → openai-compatible ===");
  const adapter = getAdapter(undefined);
  if (adapter.name !== "openai-compatible") throw new Error("Default should be openai-compatible");
  console.log("PASS, name=" + adapter.name);
}

async function testToolUseAnthropic() {
  console.log("\n=== Anthropic tool_use translation ===");
  const { server, port, requests } = await startMockServer((req, res, body) => {
    const reqJson = JSON.parse(body);
    if (reqJson.stream) {
      // SSE
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("event: message_start\ndata: " + JSON.stringify({ message: { model: "claude-test", usage: { input_tokens: 5 } } }) + "\n\n");
      res.write("event: content_block_start\ndata: " + JSON.stringify({ index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "get_weather" } }) + "\n\n");
      res.write("event: content_block_delta\ndata: " + JSON.stringify({ index: 0, delta: { type: "input_json_delta", partial_json: '{"city":' } }) + "\n\n");
      res.write("event: content_block_delta\ndata: " + JSON.stringify({ index: 0, delta: { type: "input_json_delta", partial_json: '"SF"}' } }) + "\n\n");
      res.write("event: content_block_stop\ndata: " + JSON.stringify({ index: 0 }) + "\n\n");
      res.write("event: message_delta\ndata: " + JSON.stringify({ delta: { stop_reason: "tool_use" } }) + "\n\n");
      res.write("event: message_stop\ndata: " + JSON.stringify({}) + "\n\n");
      res.end();
    } else {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "should be stream" }));
    }
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const adapter = getAdapter("anthropic");
  const chunks = [];
  await adapter.streamChat(
    { model: "claude-test", stream: true, _base_url: baseUrl,
      messages: [{ role: "user", content: "weather?" }],
      tools: [{ type: "function", function: { name: "get_weather", description: "Get weather", parameters: { type: "object", properties: { city: { type: "string" } } } } }] },
    "sk-ant",
    async (chunk) => { chunks.push(chunk); }
  );
  server.close();
  // Collect tool_call arguments
  const tcs = [];
  for (const c of chunks) {
    for (const tc of (c.choices?.[0]?.delta?.tool_calls || [])) tcs.push(tc);
  }
  const fullArgs = tcs.map(t => t.function?.arguments || "").join("");
  console.log("Streamed tool call chunks:", tcs.length);
  console.log("Reassembled args:", fullArgs);
  console.log("Final finish_reason:", chunks[chunks.length - 1].choices[0].finish_reason);
  if (fullArgs !== '{"city":"SF"}') throw new Error("Tool args not streamed correctly: " + fullArgs);
  if (chunks[chunks.length - 1].choices[0].finish_reason !== "tool_calls") throw new Error("Wrong finish reason");
  console.log("PASS");
}

async function main() {
  try {
    await testDefault();
    await testOpenAI();
    await testAnthropic();
    await testGemini();
    await testOllama();
    await testToolUseAnthropic();
    console.log("\n=== ALL TESTS PASSED ===");
  } catch (err) {
    console.error("\n!!! TEST FAILED:", err.message);
    process.exit(1);
  }
}

main();
