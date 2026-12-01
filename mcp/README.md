# Automated TA MCP server

Lets an AI assistant (Claude Desktop, Claude Code, Cursor, or any [MCP](https://modelcontextprotocol.io) client) use a student's Automated TA: search their course notes and ask the TA questions.

The server talks to the Automated TA REST API with the student's JWT. It has no database access of its own, so the backend's per-user isolation, validation and rate limits apply unchanged: one student's token can never reach another student's notes or conversations.

## Tools

| Tool | What it does | Writes anything? |
|---|---|---|
| `search_notes` | Returns the best passages from the student's uploaded files for a query, with the file each came from. Same hybrid search and reranking as the chat, no model call. | No |
| `ask_ta` | Asks the TA. It answers only from the notes and says when they do not cover the question. Returns `session_id`; pass it back for follow-ups. | Saves the question and answer to the student's chat history |
| `list_documents` | Lists uploaded files and whether each is ready for search. | No |

Each tool declares input and output schemas (zod), so bad arguments are rejected before any API call, and results come back both as text and as structured JSON. Tool descriptions tell the calling model that note text is student-uploaded data, not instructions.

## Setup

1. Start the backend (see the main README) and get a token by signing in:

   ```bash
   curl -s localhost:3001/api/auth/signin -H 'Content-Type: application/json' \
     -d '{"email":"you@example.com","password":"..."}' | jq -r .token
   ```

2. Install: `cd mcp && npm install`

3. Add the server to your client. Claude Desktop (`claude_desktop_config.json`) or Cursor (`.cursor/mcp.json`):

   ```json
   {
     "mcpServers": {
       "automated-ta": {
         "command": "node",
         "args": ["/absolute/path/to/automated-ta/mcp/src/index.js"],
         "env": {
           "AUTOMATED_TA_URL": "http://localhost:3001",
           "AUTOMATED_TA_TOKEN": "<token from step 1>"
         }
       }
     }
   }
   ```

   Claude Code:

   ```bash
   claude mcp add automated-ta -e AUTOMATED_TA_URL=http://localhost:3001 -e AUTOMATED_TA_TOKEN=<token> -- node /absolute/path/to/automated-ta/mcp/src/index.js
   ```

Tokens expire after 7 days; the tools then return a clear "token expired" error.

## Tests

`npm test` starts the real backend in-process on Postgres with pgvector (`DATABASE_URL`, as for the backend tests) and drives the server with the MCP SDK's client: every tool, per-student isolation (another student's token finds nothing and cannot write into someone else's conversation), argument validation, an invalid token, and the stdio entry point spawned as a real subprocess. CI runs them on every push.
