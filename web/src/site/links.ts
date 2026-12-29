export const REPO = 'https://github.com/alshadnjr/undomino'
export const AUTHOR = 'https://alshadh-portfolio.vercel.app'
const ADDRESS = 'http://127.0.0.1:4280/mcp'

export const COMMANDS = {
  demo: 'npx github:alshadnjr/undomino demo',
  start: 'npx github:alshadnjr/undomino start --database postgres://localhost/shop',
}

export const AGENTS = [
  { name: 'Claude Code', how: 'Run this once:', text: `claude mcp add --transport http undomino ${ADDRESS}` },
  {
    name: 'Cursor',
    how: 'Add this to .cursor/mcp.json:',
    text: JSON.stringify({ mcpServers: { undomino: { url: ADDRESS } } }, null, 2),
  },
  { name: 'Another agent', how: 'Any agent that speaks MCP over HTTP can use this address:', text: ADDRESS },
]
