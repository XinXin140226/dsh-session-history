// 自包含测试包：官方格式与插件格式各一份，不依赖本机残留文件。
// 用法：node scripts/fixtures.mjs   生成到 /tmp/session-history-fixtures
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildZip } from '../lib/report/markdown.mjs';

export const FIXTURE_DIR = process.env.FIXTURE_DIR ?? '/tmp/session-history-fixtures';
export const OFFICIAL_ZIP = join(FIXTURE_DIR, 'deepseek_data-fixture.zip');
export const PLUGIN_ZIP = join(FIXTURE_DIR, 'plugin-export-fixture.zip');
export const OFFICIAL_COUNT = 40;

const iso = (ms) => new Date(ms).toISOString();
const BASE_MS = Date.parse('2026-01-05T08:00:00.000Z');

function officialSession(i) {
  const id = '1000000' + (i % 10) + '-aaaa-bbbb-cccc-' + String(i).padStart(12, '0');
  const title = '样例会话 ' + (i + 1);
  const inserted = BASE_MS + i * 86400000;
  const messages = [];
  for (let t = 0; t < 2; t += 1) {
    messages.push({
      role: 'USER',
      inserted_at: iso(inserted + t * 60000),
      fragments: [{ type: 'REQUEST', content: '第 ' + (t + 1) + ' 个问题：能接着聊吗？' }],
    });
    messages.push({
      role: 'ASSISTANT',
      inserted_at: iso(inserted + t * 60000 + 30000),
      fragments: [
        { type: 'THINK', content: '想一下' },
        { type: 'RESPONSE', content: '能。这是第 ' + (t + 1) + ' 条回答。' },
      ],
    });
  }
  return {
    index: { id, title, pinned: false, message_count: messages.length, inserted_at: iso(inserted), updated_at: iso(inserted + 120000) },
    file: { name: 'chat_sessions/' + id + '.json', data: JSON.stringify({ id, title, pinned: false, inserted_at: iso(inserted), updated_at: iso(inserted + 120000), messages }) },
  };
}

export function ensureFixtures() {
  mkdirSync(FIXTURE_DIR, { recursive: true });
  const index = [];
  const files = [];
  for (let i = 0; i < OFFICIAL_COUNT; i += 1) {
    const one = officialSession(i);
    index.push(one.index);
    files.push(one.file);
  }
  writeFileSync(OFFICIAL_ZIP, buildZip([{ name: 'chat_session_index.json', data: JSON.stringify(index) }, ...files]));

  const exchange = {
    schema: 'dsh-session-history/exchange',
    version: 1,
    origin: { sessionId: 'session-fixture', imported: false },
    title: '插件包样例',
    createdAt: BASE_MS,
    turns: [
      {
        index: 1,
        at: BASE_MS,
        model: 'deepseek',
        user: [{ kind: 'text', text: '插件包里的问题' }],
        assistant: [{ kind: 'reasoning', text: '想一下' }, { kind: 'text', text: '插件包里的回答' }],
      },
    ],
  };
  writeFileSync(PLUGIN_ZIP, buildZip([
    {
      name: 'manifest.json',
      data: JSON.stringify({
        schema: 'dsh-session-history/export',
        version: 2,
        exportedAt: iso(BASE_MS),
        sessions: [],
        data: ['data/插件包样例.json'],
        failed: 0,
      }),
    },
    { name: 'data/插件包样例.json', data: JSON.stringify(exchange) },
  ]));
  return { official: OFFICIAL_ZIP, plugin: PLUGIN_ZIP, count: OFFICIAL_COUNT };
}

if (import.meta.filename === process.argv[1]) {
  console.log('FIXTURES_OK', JSON.stringify(ensureFixtures()));
}
