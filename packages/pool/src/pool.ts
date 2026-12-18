// 通用「号池」运行时：与 Go 版 base/pool 同一套状态机，去掉 Go 那边的锁（单线程 + 内存态本身就够）。
//
// 框架只知道四件事：周期内可领次数、已领次数、资源到期时间、号现在能不能用。
// 「怎么建号 / 怎么查台账 / 怎么领取」由源的 Provider 提供（fq_novel 就是拿它做会话池）。
//
// 两种形态（Config.kind）：
//   · burn_wall_clock（默认）：资源按墙钟燃烧——框架定时 Refresh 台账、临期 Claim 续领、耗尽换号；
//   · spread（用量摊薄）：号不因时间失效，框架**不探活、不领取**，可用性由业务用 report()/cooldown() 上报。
//     spread 池要维持 targetDevices（缺省退到 maxDevices）台可用号：号失效/冷却后由 Provider.Create
//     从上游接口注册新设备补齐（批量上限受 maxDevices 与 dead 保留上限约束）。
import type {
  Device,
  DeviceInfo,
  DeviceStore,
  PoolConfig,
  PoolDeviceRow,
  PoolProvider,
  PoolStatus,
  PoolStatusSnapshot,
  Quota,
} from '@loomproxy/contract'
import { exhausted, remaining } from '@loomproxy/contract'
import type { Logger } from '@loomproxy/kernel'
import { nowIso } from './util.ts'

export const KIND_BURN_WALL_CLOCK = 'burn_wall_clock'
export const KIND_SPREAD = 'spread'

export const DEFAULT_CONFIG: PoolConfig = {
  coldSpares: 2,
  maxHot: 3,
  maxDead: 10,
  maxDevices: 0,
  kind: '',
  targetDevices: 0,
  cooldownDefaultMs: 10 * 60_000,
  renewBeforeMs: 5 * 60_000,
  intervalMs: 60_000,
  hookTimeoutMs: 30_000,
}

export type PoolEntry = { provider: PoolProvider; config?: Partial<PoolConfig> }

type Live = {
  ident: string
  row: PoolDeviceRow
}

/** 一次钩子调用必须带截止：不读信号的 Provider 拦不住一次挂住的上游 */
async function withDeadline<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), ms)
  timer.unref?.()
  try {
    return await fn(ac.signal)
  } finally {
    clearTimeout(timer)
  }
}

export class Pool {
  readonly name: string
  private readonly provider: PoolProvider
  private readonly cfg: PoolConfig
  private readonly store: DeviceStore
  private readonly logger: Logger
  private hot: Live[] = []
  private cold: Live[] = []
  private cooling: Live[] = []
  private spent: Live[] = []
  private dead: Live[] = []
  private cursor = 0
  private timer?: NodeJS.Timeout
  private running = false
  /** 连续失败计数（错误驱动扩容/退役的依据；成功一次就清零） */
  private fails = new Map<string, number>()
  /** 摊薄型补号并发合并：同一时刻只跑一条 fill，避免一个失效触发多轮注册 */
  private fillPromise?: Promise<Error | undefined>
  /** 容量被总上限判住时只记一条日志（状态变化才再说） */
  private capNoted = false

  constructor(input: { name: string; provider: PoolProvider; config: Partial<PoolConfig> | undefined; store: DeviceStore; logger: Logger }) {
    this.name = input.name
    this.provider = input.provider
    this.cfg = { ...DEFAULT_CONFIG, ...(input.config ?? {}) }
    this.store = input.store
    this.logger = input.logger.child(`pool:${input.name}`)
  }

  get kind(): string {
    return this.cfg.kind === KIND_SPREAD ? KIND_SPREAD : KIND_BURN_WALL_CLOCK
  }

  get isRunning(): boolean {
    return this.running
  }

  private spread(): boolean {
    return this.kind === KIND_SPREAD
  }

  /** 摊薄型目标可用号数：目标数优先，其次总号上限，最后 1（与面板口径一致） */
  private spreadTarget(): number {
    if (this.cfg.targetDevices > 0) return this.cfg.targetDevices
    if (this.cfg.maxDevices > 0) return this.cfg.maxDevices
    return 1
  }

  /** 这个池要维持的可用号数：spread 看轮询目标，燃烧型是 1 个活跃 + N 个冷备 */
  private usableTarget(): number {
    return this.spread() ? this.spreadTarget() : 1 + this.cfg.coldSpares
  }

  /** 实际生效的死号保留上限：先留得下可用号，再谈留档（同 Go deadRetention） */
  private deadRetention(): number {
    if (this.cfg.maxDevices <= 0) return this.cfg.maxDead
    const room = Math.max(0, this.cfg.maxDevices - this.usableTarget())
    return Math.min(this.cfg.maxDead, room)
  }

  /** 当前库内/内存登记的总号数（含冷却/耗尽/死号） */
  private countAll(): number {
    return this.hot.length + this.cold.length + this.cooling.length + this.spent.length + this.dead.length
  }

  /** 启动：从库里装载；spread 型不探活（探活本身就是风控成本） */
  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    const rows = this.store.load(this.name)
    if (this.spread()) {
      const now = Date.now()
      for (const row of rows) {
        const live: Live = { ident: row.ident, row }
        if (row.status === 'dead') {
          this.dead.push(live)
          continue
        }
        if (row.status === 'cooldown' && row.expire_at && new Date(row.expire_at).getTime() > now) {
          this.cooling.push(live)
          continue
        }
        // 摊薄型没有「周期额度」概念：旧 hot/cold/spent/到期 cooldown 一律回到可用轮询
        this.updateRow(live, { status: 'hot', note: '', expire_at: null })
        this.hot.push(live)
      }
      this.logger.info(`载入 ${this.hot.length} 可用 / ${this.cooling.length} 冷却 / ${this.dead.length} 死号（kind=${this.kind}）`)
      const cerr = await this.ensureSpreadFilled()
      if (cerr && this.hot.length < this.spreadTarget()) {
        this.logger.warn(`启动后可用号不足（${this.hot.length}/${this.spreadTarget()}）: ${cerr.message}`)
      }
    } else {
      for (const row of rows) {
        const live: Live = { ident: row.ident, row }
        switch (row.status) {
          case 'hot':
            this.hot.push(live)
            break
          case 'cold':
            this.cold.push(live)
            break
          case 'dead':
            this.dead.push(live)
            break
          case 'cooldown':
            this.updateRow(live, { status: 'cold', note: '', expire_at: null })
            this.cold.push(live)
            break
          default:
            this.spent.push(live)
        }
      }
      this.logger.info(`载入 ${this.hot.length} 活跃 / ${this.cold.length} 冷备 / ${this.spent.length} 耗尽 / ${this.dead.length} 死号（kind=${this.kind}）`)
      await this.topUp()
    }
    this.timer = setInterval(() => {
      void this.maintain().catch((e: unknown) => this.logger.error(`巡检失败: ${errText(e)}`))
    }, this.cfg.intervalMs)
    this.timer.unref?.()
  }

  async stop(): Promise<void> {
    this.running = false
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  // ---------- 取号 ----------

  /** 取一个可用号；没有可用号时报错（调用方决定是带内错误还是 503） */
  async acquire(): Promise<Device> {
    if (this.spread()) {
      // 摊薄型：全部可用号轮询；冷却/失效腾出的名额先由 fillSpread 补回来
      this.reapCooldowns()
      const cerr = await this.ensureSpreadFilled()
      if (this.hot.length === 0) {
        const parts: string[] = []
        if (this.cooling.length > 0) parts.push(`${this.cooling.length} 个号全部在冷却`)
        if (cerr) parts.push(`补号失败: ${cerr.message}`)
        if (parts.length === 0) parts.push('池内没有可用号')
        throw new Error(`号池 ${this.name} 无可用号（${parts.join('；')}）`)
      }
      this.cursor = (this.cursor + 1) % this.hot.length
      return toDevice(this.hot[this.cursor]!)
    }
    if (this.hot.length === 0) {
      const promoted = await this.promote()
      if (!promoted) throw new Error(`号池 ${this.name} 无可用号`)
      return toDevice(promoted)
    }
    this.cursor = (this.cursor + 1) % this.hot.length
    return toDevice(this.hot[this.cursor]!)
  }

  /** 摊薄型补号串行化：并发失效上报共享同一轮补号，避免重复注册超量设备 */
  private ensureSpreadFilled(): Promise<Error | undefined> {
    if (this.fillPromise) return this.fillPromise
    const run = this.fillSpread()
    this.fillPromise = run
    void run.finally(() => {
      if (this.fillPromise === run) this.fillPromise = undefined
    })
    return run
  }

  /**
   * 摊薄型补齐可用号：hot 少于 target 时先把冷备转正，冷备也没有就调 Provider.Create
   * 从上游接口注册新设备（每台新号都受 maxDevices 总闸门约束）。
   */
  private async fillSpread(): Promise<Error | undefined> {
    const target = this.spreadTarget()
    while (this.hot.length < target) {
      if (this.cold.length === 0) {
        const err = await this.createDevice()
        if (err) return err
      }
      if (this.cold.length === 0) return undefined
      const live = this.cold.shift()!
      this.updateRow(live, { status: 'hot' })
      this.hot.push(live)
      this.logger.info(`转正 ${short(live.ident)}（可用 ${this.hot.length}/${target}）`)
    }
    return undefined
  }

  /** 冷却到期的号放回可用集合（spread 回 hot，燃烧型回 cold） */
  private reapCooldowns(): void {
    const now = Date.now()
    const keep: Live[] = []
    for (const live of this.cooling) {
      const until = live.row.expire_at ? new Date(live.row.expire_at).getTime() : 0
      if (until > now) {
        keep.push(live)
        continue
      }
      const status: PoolStatus = this.spread() ? 'hot' : 'cold'
      this.updateRow(live, { status, note: '', expire_at: null })
      if (this.spread()) this.hot.push(live)
      else this.cold.push(live)
      this.logger.info(`冷却到期 ${short(live.ident)}`)
    }
    this.cooling = keep
  }

  /** 燃烧型冷备转正：先 Refresh + 临期 Claim */
  private async promote(): Promise<Live | undefined> {
    while (this.cold.length > 0) {
      const live = this.cold.shift()!
      if (this.provider.refresh) {
        try {
          const q = await withDeadline(this.cfg.hookTimeoutMs, (s) => this.provider.refresh(s, toDevice(live)))
          applyQuota(live, q)
          if (exhausted(q)) {
            this.markSpent(live)
            continue
          }
          if (remaining(q) <= this.cfg.renewBeforeMs) {
            await withDeadline(this.cfg.hookTimeoutMs, (s) => this.provider.claim(s, toDevice(live)))
          }
        } catch (e) {
          this.logger.warn(`转正前刷新失败，判死: ${live.ident.slice(0, 8)} ${errText(e)}`)
          this.markDead(live, errText(e))
          continue
        }
      }
      this.updateRow(live, { status: 'hot' })
      this.hot.push(live)
      this.cursor = 0
      this.logger.info(`转正 ${short(live.ident)}（活跃 ${this.hot.length}）`)
      return live
    }
    return undefined
  }

  // ---------- 业务反馈 ----------

  /** 上游成功的票：清掉失败计数（错误驱动扩容只看"连续失败"） */
  success(ident?: string): void {
    if (ident) this.fails.delete(ident)
    else this.fails.clear()
  }

  /**
   * 上游失败的票。spread 型：
   *   · 资源失效（isResourceExpired：正文 Invalid / 401 / 403）→ 判死并立刻补号（由接口注册新设备）
   *   · 其余风控/超时 → 本设备进冷却（记录 expire_at，到期自动回可用轮询）
   * 墙钟型：资源失效走补领自愈，连续失败 3 次判死。
   * ident 指定实际失败的那台号；不传时兜底取当前 hot/cold 第一台（兼容旧调用）。
   */
  report(err: unknown, ident?: string): void {
    if (!err) {
      this.success(ident)
      return
    }
    const expired = this.provider.isResourceExpired?.(err) ?? false
    // 带 ident 的失败只认那台号：已被并发请求退役/清理时直接丢弃，不能误伤别的设备
    const live = ident !== undefined ? this.find(ident) : (this.hot[0] ?? this.cold[0])
    if (!live || live.row.status === 'dead') return
    const n = (this.fails.get(live.ident) ?? 0) + 1
    this.fails.set(live.ident, n)
    if (this.spread()) {
      if (expired) {
        this.logger.warn(`设备失效 ${short(live.ident)}（${errText(err)}），退役并补号`)
        this.markDead(live, errText(err))
      } else {
        this.cooldown(live.ident, undefined, errText(err))
      }
      if (this.running) {
        void this.ensureSpreadFilled().then((e) => {
          if (e && this.hot.length === 0) this.logger.warn(`补号失败: ${e.message}`)
        })
      }
      return
    }
    if (expired) {
      void this.reauthorize(toDevice(live))
      return
    }
    if (n >= 3) this.markDead(live, errText(err))
  }

  /** 业务侧主动冷却（spread 型的唯一可用性上报口）；expire_at 承载冷却截止时间 */
  cooldown(ident: string, until?: number, note = ''): void {
    const live = this.find(ident)
    if (!live) {
      this.logger.warn(`冷却失败：池里没有号 ${short(ident)}`)
      return
    }
    this.detach(live)
    const target = until ?? Date.now() + this.cfg.cooldownDefaultMs
    const clipped = clipNote(note)
    if (target <= Date.now()) {
      const status: PoolStatus = this.spread() ? 'hot' : 'cold'
      this.updateRow(live, { status, note: clipped, expire_at: null })
      if (this.spread()) this.hot.push(live)
      else this.cold.push(live)
      return
    }
    this.updateRow(live, { status: 'cooldown', note: clipped, expire_at: new Date(target).toISOString() })
    this.cooling.push(live)
    this.logger.warn(`冷却 ${short(ident)} 至 ${new Date(target).toISOString()}${clipped ? `（${clipped}）` : ''}`)
  }

  /** 资源到期：补领（叠加无损）；补领失败判耗尽并转正下一个 */
  async reauthorize(dev: Device): Promise<Device | undefined> {
    const live = this.find(dev.ident)
    if (!live) return undefined
    try {
      await withDeadline(this.cfg.hookTimeoutMs, (s) => this.provider.claim(s, dev))
      this.updateRow(live, { status: 'hot' })
      this.logger.info(`补领成功 ${short(live.ident)}`)
      return toDevice(live)
    } catch (e) {
      this.logger.warn(`补领失败，判耗尽 ${short(live.ident)}: ${errText(e)}`)
      this.markSpent(live)
      const next = await this.promote()
      return next ? toDevice(next) : undefined
    }
  }

  // ---------- 维护 ----------

  /** 一拍：spread 放行到期冷却/清理死号/补齐目标；燃烧型刷台账、续期、补冷备 */
  async maintain(): Promise<void> {
    if (this.spread()) {
      this.reapCooldowns()
      this.purgeDead()
      const err = await this.ensureSpreadFilled()
      if (err && this.hot.length === 0) {
        this.logger.warn(`可用号不足（${this.hot.length}/${this.spreadTarget()}）: ${err.message}`)
      }
      return
    }
    for (const live of [...this.hot]) {
      try {
        const q = await withDeadline(this.cfg.hookTimeoutMs, (s) => this.provider.refresh(s, toDevice(live)))
        applyQuota(live, q)
        if (exhausted(q)) {
          this.markSpent(live)
          continue
        }
        if (remaining(q) <= this.cfg.renewBeforeMs) {
          await withDeadline(this.cfg.hookTimeoutMs, (s) => this.provider.claim(s, toDevice(live)))
        }
      } catch (e) {
        this.logger.warn(`刷新失败 ${short(live.ident)}: ${errText(e)}`)
      }
    }
    // 活跃号不够时从冷备补
    while (this.hot.length < 1 && this.cold.length > 0) {
      const promoted = await this.promote()
      if (!promoted) break
    }
    this.reapCooldowns()
    this.purgeDead()
    await this.topUp()
  }

  /** 死号只留实际保留上限（物理删除，腾出建号名额） */
  private purgeDead(): void {
    const max = this.deadRetention()
    while (this.dead.length > max) {
      const live = this.dead.shift()!
      this.store.remove(this.name, live.ident)
      this.logger.info(`清理死号 ${short(live.ident)}（保留上限 ${max}）`)
    }
  }

  /**
   * 调 Provider.Create 建一台新号（建号对上游是不可逆增长，先过 MaxDevices 总闸门）。
   * 名额被死号占满时先按 deadRetention 清一次死号再判——否则失效号会让池永远补不出新设备。
   */
  private async createDevice(): Promise<Error | undefined> {
    this.purgeDead()
    if (this.cfg.maxDevices > 0 && this.countAll() >= this.cfg.maxDevices) {
      if (!this.capNoted) {
        this.logger.warn(`补号被总号数上限拦住：${this.name} 上限 ${this.cfg.maxDevices}，现有 ${this.countAll()}`)
        this.capNoted = true
      }
      return new Error(`已达总号数上限 ${this.cfg.maxDevices}`)
    }
    try {
      const dev = await withDeadline(this.cfg.hookTimeoutMs, (s) => this.provider.create(s))
      const row: PoolDeviceRow = {
        ident: dev.ident,
        attrs: dev.attrs,
        ...(dev.payload !== undefined ? { payload: dev.payload } : {}),
        status: 'cold',
        total_quota: dev.quota.total,
        used_quota: dev.quota.used,
        expire_at: dev.quota.expiresAt ? dev.quota.expiresAt.toISOString() : null,
        created_at: nowIso(),
        updated_at: nowIso(),
      }
      this.store.save(this.name, row)
      this.cold.push({ ident: row.ident, row })
      this.capNoted = false
      this.logger.info(
        this.spread()
          ? `新建设备 ${short(row.ident)}（可用 ${this.hot.length + this.cold.length}/${this.spreadTarget()}）`
          : `新建冷备 ${short(row.ident)}（冷备 ${this.cold.length}/${this.cfg.coldSpares}）`,
      )
      return undefined
    } catch (e) {
      const msg = errText(e)
      this.logger.warn(`建号失败: ${msg}`)
      return new Error(msg)
    }
  }

  /** 燃烧型补冷备：新号由 Provider.Create 建 */
  private async topUp(): Promise<void> {
    const target = this.cfg.coldSpares
    while (this.cold.length < target) {
      const err = await this.createDevice()
      if (err) return
    }
  }

  // ---------- 状态快照（/admin/pools） ----------

  status(): PoolStatusSnapshot {
    const counts: Record<string, number> = {
      hot: this.hot.length,
      cold: this.cold.length,
      cooldown: this.cooling.length,
      spent: this.spent.length,
      dead: this.dead.length,
    }
    const devices: DeviceInfo[] = [
      ...this.hot.map((l) => toInfo(l)),
      ...this.cold.map((l) => toInfo(l)),
      ...this.cooling.map((l) => toInfo(l)),
      ...this.spent.map((l) => toInfo(l)),
      ...this.dead.map((l) => toInfo(l)),
    ]
    return {
      name: this.name,
      running: this.running,
      config: {
        cold_spares: this.cfg.coldSpares,
        max_hot: this.cfg.maxHot,
        max_dead: this.cfg.maxDead,
        dead_retention: this.deadRetention(),
        max_devices: this.cfg.maxDevices,
        target_devices: this.cfg.targetDevices,
        kind: this.kind === KIND_SPREAD ? KIND_SPREAD : '',
        cooldown_default_sec: Math.round(this.cfg.cooldownDefaultMs / 1000),
        renew_before_sec: Math.round(this.cfg.renewBeforeMs / 1000),
        maintain_sec: Math.round(this.cfg.intervalMs / 1000),
      },
      counts,
      devices,
      soft_deleted: 0,
    }
  }

  // ---------- 内部 ----------

  private find(ident: string): Live | undefined {
    return [...this.hot, ...this.cold, ...this.cooling, ...this.spent, ...this.dead].find((l) => l.ident === ident)
  }

  private detach(live: Live): void {
    this.hot = this.hot.filter((l) => l !== live)
    this.cold = this.cold.filter((l) => l !== live)
    this.cooling = this.cooling.filter((l) => l !== live)
    this.spent = this.spent.filter((l) => l !== live)
    this.dead = this.dead.filter((l) => l !== live)
  }

  private updateRow(
    live: Live,
    patch: Partial<Pick<PoolDeviceRow, 'status' | 'total_quota' | 'used_quota' | 'expire_at' | 'note'>>,
  ): void {
    Object.assign(live.row, patch)
    live.row.updated_at = nowIso()
    this.store.update(this.name, live.ident, patch)
  }

  private markSpent(live: Live): void {
    this.detach(live)
    this.updateRow(live, { status: 'spent', expire_at: null })
    this.spent.push(live)
  }

  private markDead(live: Live, note = ''): void {
    this.detach(live)
    this.updateRow(live, { status: 'dead', note: clipNote(note), expire_at: null })
    this.dead.push(live)
    this.fails.delete(live.ident)
  }
}

function applyQuota(live: Live, q: Quota): void {
  live.row.total_quota = q.total
  live.row.used_quota = q.used
  live.row.expire_at = q.expiresAt ? q.expiresAt.toISOString() : null
  live.row.updated_at = nowIso()
}

function toDevice(live: Live): Device {
  const row = live.row
  return {
    ident: row.ident,
    attrs: row.attrs,
    ...(row.payload !== undefined ? { payload: row.payload } : {}),
    quota: {
      total: row.total_quota,
      used: row.used_quota,
      ...(row.expire_at ? { expiresAt: new Date(row.expire_at) } : {}),
    },
  }
}

/** 快照只列**键名**不列值：attrs/payload 是上游签名凭证 */
function toInfo(live: Live): DeviceInfo {
  const row = live.row
  const payloadKeys =
    row.payload && typeof row.payload === 'object' ? Object.keys(row.payload as Record<string, unknown>) : []
  return {
    ident: row.ident,
    creds: Object.keys(row.attrs ?? {}),
    ...(payloadKeys.length ? { payload_keys: payloadKeys } : {}),
    status: row.status,
    ...(row.note ? { note: row.note } : {}),
    total_quota: row.total_quota,
    used_quota: row.used_quota,
    expire_at: row.expire_at,
  }
}

function clipNote(note: string): string {
  return note.length > 120 ? `${note.slice(0, 120)}…` : note
}

function short(ident: string): string {
  return ident.length > 8 ? ident.slice(0, 8) : ident
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
