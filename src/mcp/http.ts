// M10 (R5-8, R9-15): the terminal MCP endpoint `/mcp` — stateless Streamable HTTP served by
// `@modelcontextprotocol/server` v2 (`createMcpHandler` + `McpServer`), mounted on the Specboard
// Fastify app. Host/Origin, auth (terminal tokens only), JSON-only POSTs and the per-token rate limit
// are enforced by the app's hooks before this handler runs (see app.ts).
import { McpServer, createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { TERMINAL_SHAPES, terminalToolset, type TerminalDeps, type TerminalIdentity } from './terminal.js';

export const MCP_SERVER_NAME = 'specboard';

/** One McpServer per request (stateless), bound to the token's identity. */
export function buildTerminalServer(deps: TerminalDeps, who: TerminalIdentity, version: string): McpServer {
  const server = new McpServer(
    { name: MCP_SERVER_NAME, version },
    {
      instructions:
        'Specboard: file requests and todos on the local Specboard board, read it, wait for your items and message them. Items wait for the user in Specboard (clarification, plans and merges are always the user\'s call).',
    },
  );
  for (const t of terminalToolset(deps, who)) {
    server.registerTool(t.name, { description: t.description, inputSchema: z.object(TERMINAL_SHAPES[t.name]!) }, async (args: unknown) => {
      const r = await t.handler(args);
      return { content: [{ type: 'text' as const, text: r.text }], isError: r.isError ?? false };
    });
  }
  return server;
}

export function createTerminalHandler(deps: TerminalDeps, version: string): McpHttpHandler {
  return createMcpHandler(
    (ctx) => {
      const extra = (ctx.authInfo?.extra ?? {}) as Partial<TerminalIdentity>;
      if (typeof extra.tokenId !== 'number') throw new Error('unauthenticated MCP request');
      return buildTerminalServer(deps, { tokenId: extra.tokenId, label: String(extra.label ?? ''), projectId: extra.projectId ?? null }, version);
    },
    { legacy: 'stateless', onerror: () => undefined },
  );
}

/** Serve one authenticated POST /mcp through the web-standard handler. */
export async function serveMcp(handler: McpHttpHandler, req: FastifyRequest, reply: FastifyReply, origin: string, who: TerminalIdentity): Promise<FastifyReply> {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || k === 'content-length' || k === 'host' || k === 'connection') continue;
    headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
  }
  const body = req.body === undefined ? '' : JSON.stringify(req.body);
  const webReq = new Request(`${origin}/mcp`, { method: 'POST', headers, body });
  const res = await handler.fetch(webReq, {
    parsedBody: req.body,
    authInfo: { token: 'terminal', clientId: `terminal-${who.tokenId}`, scopes: [], extra: { tokenId: who.tokenId, label: who.label, projectId: who.projectId } },
  });
  reply.code(res.status);
  res.headers.forEach((v, k) => {
    if (k === 'content-length' || k === 'transfer-encoding' || k === 'connection') return;
    reply.header(k, v);
  });
  const text = await res.text();
  return reply.send(text);
}
