// DSH 0.3 / 0.4 的快照是 {status, value:{session, title:{title,...}}}。
// 同时兼容旧版和没有标题服务的 profile，不跨插件实例缓存日志或标题。
function snapshotTitle(entry) {
  const snapshot = entry?.value?.title ?? entry?.title;
  const title = typeof snapshot === 'string' ? snapshot : snapshot?.title;
  return typeof title === 'string' ? title.trim() : '';
}

async function fillTitles({ sessionQuery, persistence, idmap, params }, rows) {
  if (!rows.length) return;
  if (sessionQuery?.readTitleSnapshots) {
    // 宿主内部限制并发，每次调用都会重新列出持久化会话，一次交给它处理。
    try {
      const snapshots = await sessionQuery.readTitleSnapshots(rows.map(row => row.id));
      for (const [i, row] of rows.entries()) row.title = snapshotTitle(snapshots[i]);
    } catch { /* 没有可用的快照时读日志 */ }
  }
  const pending = rows.filter(row => !row.title);
  let cursor = 0;
  async function worker() {
    while (cursor < pending.length) {
      const row = pending[cursor++];
      if (persistence?.open && !row.migrationRequired) {
        try {
          const reader = await persistence.open(row.id, 'read');
          try {
            const { events } = await reader.read();
            row.blank = !events.some(e => e.type === 'user/message');
            row.title = snapshotTitle(events.findLast(e => e.type === 'session/title')?.data);
          } finally { await reader.close(); }
        } catch { /* 单个日志读不到不影响其它行 */ }
      }
      if (!row.title) row.title = idmap.bySession.get(row.id)?.title ?? '';
    }
  }
  await Promise.all(Array.from({ length: Math.min(params.concurrency, pending.length) }, worker));
}

export async function sessionTitle(services, id) {
  const row = { id, title: '' };
  await fillTitles(services, [row]);
  return row.title;
}

export async function sessionRows(services, { onlyImported = false } = {}) {
  const { sessionQuery, persistence, idmap } = services;
  if (onlyImported && !idmap.bySession.size) return [];
  // 0.4 的 ID 过滤只查指定的会话头；大批量仍走一次全库列表。
  let records;
  if (onlyImported && idmap.bySession.size <= 16 && sessionQuery?.filterSessions) {
    records = await sessionQuery.filterSessions([{ kind: 'id', values: [...idmap.bySession.keys()] }]);
  } else {
    records = sessionQuery?.listSessions
      ? await sessionQuery.listSessions()
      : await persistence?.list?.() ?? [];
  }
  const rows = [];
  for (const r of records) {
    const id = r.sessionId ?? r.header?.id;
    const imported = idmap.bySession.has(id);
    if (!id || (onlyImported && !imported)) continue;
    rows.push({
      id, imported, title: '', blank: false,
      updatedAt: r.updatedAt ?? r.header?.updatedAt ?? r.header?.createdAt ?? 0,
      migrationRequired: r.formatStatus === 'migration-required' || undefined,
    });
  }
  await fillTitles(services, rows);
  return rows;
}
