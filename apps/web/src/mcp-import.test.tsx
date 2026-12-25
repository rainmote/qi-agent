import assert from "node:assert/strict";
import test from "node:test";
import { previewCodexMcp } from "./mcp-import";

const table = '[mcp_servers.local]\nurl = "http://127.0.0.1:32000/mcp"';
test("Codex preview accepts only literal server endpoints and discards comments", () => {
  assert.deepEqual(previewCodexMcp(`# fixture\r\n${table}\n[mcp_servers.docs] # another server\nurl="https://docs.example/mcp" # discarded`),
    [{ id: "local", url: "http://127.0.0.1:32000/mcp" }, { id: "docs", url: "https://docs.example/mcp" }]);
  const batch = Array.from({ length: 32 }, (_, i) => table.replace("local", "server" + i)).join("\n");
  assert.equal(previewCodexMcp(batch).length, 32);
  assert.throws(() => previewCodexMcp(batch + "\n" + table));
});

test("Codex preview rejects the whole pasted fragment on ambiguity, execution or credentials", () => {
  for (const text of ["", "[mcp_servers.empty]", table.repeat(2), table + "\n" + table, " ".repeat(65537) + table,
    ...['command = "node"', 'args = ["-e"]', 'enabled = true', '[mcp_servers.local.env]', 'url="https://host/mcp"',
      'env={KEY="sample-secret"}', 'http_headers = {Authorization="sample-secret"}', 'bearer_token_env_var="TOKEN"',
      '[other]', 'unknown = 1'].map(s => table + "\n" + s),
    ...["http://example.com/mcp", "https://user:sample-secret@host/mcp", "https://host/mcp?token=sample-secret",
      "https://host/sample-secret/mcp", "https://host/mcp#sample-secret", "https://host/%6dcp", "https://host:70000/mcp",
      "https://${HOST}/mcp", "https://host\\evil/mcp"].map(url => `[mcp_servers.a]\nurl = "${url}"`)])
    assert.throws(() => previewCodexMcp(text), error => error instanceof Error && !String(error).includes("sample-secret"));
});
