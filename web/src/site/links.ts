export const REPO = 'https://github.com/alshadnjr/agent-undo'
export const AUTHOR = 'https://alshadh-portfolio.vercel.app'
const ADDRESS = 'http://127.0.0.1:4280/mcp'

export const COMMANDS = {
  demo: 'npx github:alshadnjr/agent-undo demo',
  start: 'npx github:alshadnjr/agent-undo start --database postgres://localhost/shop',
}

export const AGENTS = [
  { name: 'Claude Code', how: 'Run this once:', text: `claude mcp add --transport http agent-undo ${ADDRESS}` },
  {
    name: 'Cursor',
    how: 'Add this to .cursor/mcp.json:',
    text: JSON.stringify({ mcpServers: { 'agent-undo': { url: ADDRESS } } }, null, 2),
  },
  { name: 'Another agent', how: 'Any agent that speaks MCP over HTTP can use this address:', text: ADDRESS },
]
