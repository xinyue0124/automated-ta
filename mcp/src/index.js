#!/usr/bin/env node
// Runs the Automated TA MCP server over stdio. stdout carries the protocol, so log to stderr only.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createClient } from './client.js';
import { createServer } from './server.js';

try {
  const client = createClient({
    baseUrl: process.env.AUTOMATED_TA_URL || 'http://localhost:3001',
    token: process.env.AUTOMATED_TA_TOKEN
  });
  await createServer(client).connect(new StdioServerTransport());
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
