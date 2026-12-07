import { assert, test } from 'orca/testing'
import { createMcpHandler } from './mcp-server.mjs'

test('MCP server handles initialize, tools/list, list_grok_bots, and ask_grok_bot', async () => {
  let polls = 0
  const runner = async (args) => {
    if (args[0] === 'status') {
      return {
        ok: true,
        data: {
          ok: true,
          result: {
            connected: true,
            accounts: [
              {
                account: { id: 'acct-1', name: 'owner@test.com' },
                connected: true,
                runtime: { mainAgentId: 'bot-1', pinnedAgentIds: ['bot-1'] },
              },
            ],
          },
        },
      }
    }
    if (args[0] === 'bots') {
      return {
        ok: true,
        data: {
          ok: true,
          result: {
            bots: [
              { id: 'bot-1', name: 'Alpha Bot', description: 'Main Bot', accountId: 'acct-1' },
              { id: 'bot-2', name: 'Design Assistant', description: 'UI design advisor', accountId: 'acct-1' },
            ],
          },
        },
      }
    }
    if (args[0] === 'send') {
      return {
        ok: true,
        data: {
          ok: true,
          result: {
            receipt: { id: 'rcpt-mcp', status: 'sent', phase: 'done', replies: [] },
          },
        },
      }
    }
    if (args[0] === 'inbox' && args[1] === 'get') {
      polls += 1
      return {
        ok: true,
        data: {
          ok: true,
          result: {
            receipt: {
              id: 'rcpt-mcp',
              status: 'sent',
              phase: 'done',
              replies: polls >= 2 ? [{ id: 'r1', text: '推荐奶油白配石墨黑' }] : [],
            },
          },
        },
      }
    }
    return { ok: false, code: 'UNEXPECTED' }
  }

  const handle = createMcpHandler(runner, { pollMs: 10 }, async () => null)

  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  assert.equal(init.result.serverInfo.name, 'grok-bot')

  const listedTools = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(listedTools.result.tools.length, 6)
  assert.equal(listedTools.result.tools.some((t) => t.name === 'list_grok_bot_files'), true)
  assert.equal(listedTools.result.tools.some((t) => t.name === 'list_grok_bot_skills'), true)

  const listBots = await handle({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'list_grok_bots', arguments: { query: 'Design' } },
  })
  const parsedList = JSON.parse(listBots.result.content[0].text)
  assert.equal(parsedList.total, 1)
  assert.equal(parsedList.bots[0].id, 'bot-2')

  const ask = await handle({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'ask_grok_bot', arguments: { bot: 'Design Assistant', message: 'Suggest a color palette', timeoutSec: 5 } },
  })
  const parsedAsk = JSON.parse(ask.result.content[0].text)
  assert.equal(parsedAsk.ok, true)
  assert.equal(parsedAsk.replyText, '推荐奶油白配石墨黑')
})

test('MCP server supports SDK-backed list_grok_bot_files and list_grok_bot_skills', async () => {
  const offlineRunner = async () => ({ ok: false, code: 'APP_NOT_RUNNING' })
  const mockSdk = {
    async listBots() {
      return {
        bots: [
          { id: 'bot-design', name: 'Design Assistant', description: 'UI design advisor', sessionId: '' },
        ],
      }
    },
    async listAgentFiles({ botId }) {
      return {
        files: [{ name: 'brand-guide.md', size: 2048, botId }],
        nextPageToken: '',
      }
    },
    async listAgentSkills(botId) {
      assert.equal(typeof botId, 'string')
      return {
        skills: [{ id: 'sk-1', name: 'UI Review', description: '检查视觉层级', botId }],
      }
    },
  }

  const handle = createMcpHandler(offlineRunner, { pollMs: 10 }, async () => mockSdk)

  const filesRes = await handle({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'list_grok_bot_files', arguments: { bot: 'Design Assistant' } },
  })
  const parsedFiles = JSON.parse(filesRes.result.content[0].text)
  assert.equal(parsedFiles.botId, 'bot-design')
  assert.equal(parsedFiles.files.length, 1)
  assert.equal(parsedFiles.files[0].name, 'brand-guide.md')

  const skillsRes = await handle({
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { name: 'list_grok_bot_skills', arguments: { bot: 'Design Assistant' } },
  })
  const parsedSkills = JSON.parse(skillsRes.result.content[0].text)
  assert.equal(parsedSkills.botId, 'bot-design')
  assert.equal(parsedSkills.skills.length, 1)
  assert.equal(parsedSkills.skills[0].name, 'UI Review')
})
