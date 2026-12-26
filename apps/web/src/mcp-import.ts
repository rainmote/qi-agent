export type McpEndpoint = { id: string; url: string };

// Deliberately parse only isolated, literal Codex MCP tables. No file lookup,
// interpolation, generic TOML object construction or raw input in diagnostics.
export function previewCodexMcp(source: string): McpEndpoint[] {
  const servers: McpEndpoint[] = [];
  let current: McpEndpoint | undefined;
  if (source.length > 65536) throw new Error("size");
  for (const line of source.split(/\r?\n/)) {
    if (/^[ \t]*(?:#.*)?$/.test(line)) continue;
    const table = /^[ \t]*\[mcp_servers\.([A-Za-z0-9_-]{1,20})\][ \t]*(?:#.*)?$/.exec(line);
    if (table) {
      if ((current && !current.url) || servers.length >= 32 || servers.some(s => s.id === table[1])) throw new Error("table");
      current = { id: table[1], url: "" };
      servers.push(current);
      continue;
    }
    const field = /^[ \t]*url[ \t]*=[ \t]*"((?:https:\/\/[A-Za-z0-9.-]+|http:\/\/(?:localhost|127\.0\.0\.1))(?::[1-9][0-9]{0,4})?\/mcp)"[ \t]*(?:#.*)?$/.exec(line);
    if (!current || current.url || !field || field[1].length > 300) throw new Error("field");
    const url = new URL(field[1]);
    if (url.hostname !== field[1].split("/")[2].split(":")[0].toLowerCase() ||
        !url.hostname.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) throw new Error("host");
    current.url = field[1];
  }
  if (!current?.url) throw new Error("missing");
  return servers;
}
