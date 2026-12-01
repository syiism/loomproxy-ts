// 数据源平台地址：面板「数据源列表」的地址栏读写这张表。
// 空串 = 删除该行（回落到源内置）。个人级地址已随待办移除，user_source_configs 表在 migrate 时清掉。
import { type Database, nowIso } from './sqlite.ts'

export class DbSourceConfigs {
  private readonly db: Database

  constructor(db: Database) {
    this.db = db
  }

  platform(): Record<string, string> {
    const rows = this.db.all<{ source_name: string; base_url: string }>('SELECT source_name, base_url FROM platform_source_configs')
    return Object.fromEntries(rows.map((r) => [r.source_name, r.base_url]))
  }

  setPlatform(source: string, baseUrl: string): void {
    if (!baseUrl) {
      this.db.run('DELETE FROM platform_source_configs WHERE source_name = ?', source)
      return
    }
    this.db.run(
      `INSERT INTO platform_source_configs (source_name, base_url, updated_at) VALUES (?,?,?)
       ON CONFLICT(source_name) DO UPDATE SET base_url = excluded.base_url, updated_at = excluded.updated_at`,
      source, baseUrl, nowIso(),
    )
  }
}
