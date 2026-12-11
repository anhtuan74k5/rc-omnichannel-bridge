const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const conversationMemory = require('../src/knowledge/conversationMemory');

function cleanupSqliteFiles(dbFile) {
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(`${dbFile}${suffix}`); } catch { /* ignore */ }
  }
}

function saveEnv(keys) {
  const saved = {};
  for (const key of keys) saved[key] = process.env[key];
  return () => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
}

test('conversationMemory persists turns to SQLite across close() and reload()', (t) => {
  const dbFile = path.join(os.tmpdir(), `conv-mem-persist-${process.pid}-${Date.now()}.db`);
  const restoreEnv = saveEnv([
    'MAPPING_STORE', 'AI_HISTORY_STORE', 'AI_HISTORY_DB',
    'AI_HISTORY_MAX_TURNS', 'AI_HISTORY_TTL_MINUTES',
  ]);
  t.after(() => {
    conversationMemory.close();
    restoreEnv();
    cleanupSqliteFiles(dbFile);
  });

  delete process.env.AI_HISTORY_STORE;
  process.env.AI_HISTORY_DB = dbFile;
  process.env.AI_HISTORY_MAX_TURNS = '4';
  process.env.AI_HISTORY_TTL_MINUTES = '30';

  const t0 = 1_700_000_000_000;
  conversationMemory.recordTurn('telegram', '1001', 'AirPure Pro giá bao nhiêu?', 'AirPure Pro giá 6.490.000đ.\n\n• bang-gia.csv', t0);
  conversationMemory.recordTurn('telegram', '1001', 'Bảo hành bao lâu?', 'Bảo hành 36 tháng bạn nhé.', t0 + 10_000);
  conversationMemory.recordTurn('facebook', 'psid-2', 'Shop mở cửa mấy giờ?', 'Mở từ 8h đến 21h mỗi ngày.', t0 + 20_000);

  // Simulate bridge restart: close DB handle & clear RAM cache.
  conversationMemory.close();

  // Reload from disk and verify turns survived with citation footer stripped.
  const loadedCount = conversationMemory.load(t0 + 60_000);
  assert.equal(loadedCount, 2);
  assert.deepEqual(conversationMemory.getHistory('telegram', '1001', t0 + 60_000), [
    { role: 'user', content: 'AirPure Pro giá bao nhiêu?' },
    { role: 'assistant', content: 'AirPure Pro giá 6.490.000đ.' },
    { role: 'user', content: 'Bảo hành bao lâu?' },
    { role: 'assistant', content: 'Bảo hành 36 tháng bạn nhé.' },
  ]);
  assert.deepEqual(conversationMemory.getHistory('facebook', 'psid-2', t0 + 60_000), [
    { role: 'user', content: 'Shop mở cửa mấy giờ?' },
    { role: 'assistant', content: 'Mở từ 8h đến 21h mỗi ngày.' },
  ]);

  // Max-turn trimming persists across restart (AI_HISTORY_MAX_TURNS=4 keeps last 4 messages).
  conversationMemory.recordTurn('telegram', '1001', 'Có free ship không?', 'Đơn từ 1 triệu miễn phí ship.', t0 + 70_000);
  conversationMemory.close();
  assert.deepEqual(conversationMemory.getHistory('telegram', '1001', t0 + 80_000), [
    { role: 'user', content: 'Bảo hành bao lâu?' },
    { role: 'assistant', content: 'Bảo hành 36 tháng bạn nhé.' },
    { role: 'user', content: 'Có free ship không?' },
    { role: 'assistant', content: 'Đơn từ 1 triệu miễn phí ship.' },
  ]);

  // clear() removes only the targeted customer from SQLite across restart.
  conversationMemory.clear('telegram', '1001');
  conversationMemory.close();
  assert.deepEqual(conversationMemory.getHistory('telegram', '1001', t0 + 90_000), []);
  assert.equal(conversationMemory.getHistory('facebook', 'psid-2', t0 + 90_000).length, 2);

  // TTL expiry drops stale rows on reload after restart.
  conversationMemory.close();
  const afterTtl = t0 + 31 * 60 * 1000;
  assert.deepEqual(conversationMemory.getHistory('facebook', 'psid-2', afterTtl), []);
});

test('conversationMemory resolves SQLite path from MAPPING_STORE=sqlite and respects AI_HISTORY_STORE=memory', (t) => {
  const restoreEnv = saveEnv(['MAPPING_STORE', 'MAPPING_FILE', 'MAPPING_DB', 'AI_HISTORY_STORE', 'AI_HISTORY_DB']);
  t.after(() => {
    conversationMemory.close();
    restoreEnv();
  });

  delete process.env.AI_HISTORY_DB;
  delete process.env.AI_HISTORY_STORE;
  delete process.env.MAPPING_DB;
  process.env.MAPPING_FILE = path.join(os.tmpdir(), 'demo-mapping.json');

  process.env.MAPPING_STORE = 'json';
  assert.equal(conversationMemory.resolveSqlitePath(), null);

  process.env.MAPPING_STORE = 'sqlite';
  assert.equal(conversationMemory.resolveSqlitePath(), path.join(os.tmpdir(), 'demo-mapping-history.db'));

  process.env.AI_HISTORY_STORE = 'memory';
  assert.equal(conversationMemory.resolveSqlitePath(), null);
});
