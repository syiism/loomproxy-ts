# AGENTS.md — loomproxy-ts 分支的执行纪律

> 本分支是 Go 版 LoomProxy 的 TS 重写（孤儿分支，无 Go 代码）。
> 设计与字段正本在 `docs/方案/迁移-TS-{1..4}.md`；**代码与那四页冲突时改代码并回写那四页**。
> 本地工作笔记（`WORKLOG.md`）与未实现清单不入库，交接以本文档 + 方案页为准。

## 1. 硬约束（违反即回滚，不讨论）

1. **不许出现 Go 代码**：`tools/check-layers.mjs` 会扫全树，`.go` 文件当场红。
2. **依赖只许向下**：`contract → kernel → store/source-kit → gate/source-host → api → apps/server`。
   新增包先在 `tools/check-layers.mjs` 的 `LAYER`/`ALLOW` 里登记，再写代码。
   `source-kit` **不许 import store**（设置走注入的 `SettingsReader`）；`api` **不许 import 具体源包**。
3. **契约不许漂**：数据面是裸对象（不加 `code/msg`）、控制面 `{code,msg,data}`、
   `omitempty` → `undefined`（不是 `null`）、字段名逐字照抄。改任何一条都算破坏前端（① §1）。
4. **Node strip-only 语法**：不用 `enum` / `namespace` / 构造器参数属性 / 装饰器。
   类型导入一律 `import type`（`verbatimModuleSyntax`）。
5. **源码即插件（SDK 2）**：扩展包（源 `kind=source` / 服务 `kind=service`）的唯一事实一律住在
   `plugins/<code>/`，不要在仓库根下另建 `services/` 等旁路目录（重复副本即冗余）。17 个源包直接住在
   `plugins/<code>/`（番茄 5 形态：fq_novel/audio/comic/drama/manju）（单版本；`version` 写在 manifest 里，
   多版本由开发者/外部发布系统维护）。插件只做 `import type`；运行时 SDK helper 由宿主在工厂
   `export default (sdk) => ({handlers})` 调用时注入（经 `src/sdk.ts` 桥）。插件目录里不许有
   `<version>/`、`deps/`、`node_modules/` 或软链；第三方依赖只留该源独有且宿主不提供的纯 JS 包。
   **完整编写范式见 `docs/方案/源插件编写范式.md`**（目录结构/manifest 字段表/三种转写形态/测试与上线清单）。
   **协议层复用外部参考实现**（`/home/syiism/work/novels/fq-hg/fanq`，见 README「外部依赖」）时，
   不要顺手把签名/加密/会话池抄进本仓——那是最容易与上游漂移的一块。

## 2. 改完必须跑

```bash
pnpm run check     # 分层 + tsc + 面板构建 + 全部用例
```

三条都要绿。用例**不许**连真实上游、不许依赖 MySQL/Redis：`gate/api/source-host` 用内存实现，
`source-host` 用夹具插件，`api` 用 `inject()`。

## 3. 每层自己的判据（对应 ③ §5）

| 层 | 判据 |
|---|---|
| `contract` | zod 正/反例 + 黄金 JSON 快照（空值语义、字段名、媒介映射） |
| `kernel` | 假上游/假时钟下的缓存、合并、熔断、超时、配置默认值 |
| `store` | 幂等登记（不覆盖管理员改过的值）、敏感键只写不回显 |
| `source-kit` | 注册表换代原子性 + "在飞请求拿的是它进门前那一代" |
| `gate` | 六档访问判定顺序、双维限流、去重窗口 |
| `source-host` | 扫描/reload/drain/卸载 + 四种坏插件各留记录且不拖垮别人（单版本，多版本外部管理） |
| `api` | 信封形状、参数注入规则、必填参数 400、未知源 404、插件管理要管理员 |
| `plugins/<code>` | 映射纯函数用例（不连网）+ `node tools/plugin-run.mjs <code> <action>` 实网跑通一个动作 |
| `apps/server` | `compose()` 起得来：无插件目录也能起，有插件立即可派发 |

## 4. 插件（源包）的三步跑通

```bash
node tools/plugin-run.mjs fq_novel search query=三体     # ① 单插件直跑（真上游）
# ② 插件已自包含：无需打包/同步依赖，改造直接改 plugins/<code>/src
PLUGIN_DIR=plugins node apps/server/src/main.ts          # ③ 起服务 → curl /datasources、/fq_novel/search
```

三条都过才算"跑通"。映射逻辑必须放进 `src/normalize.ts` 并能被 `node --test` 单独覆盖——
不要在 handler 里直接拼 DTO（那是下一步换源时要改的唯一地方，得可测）。

## 5. 面板（web/）的规矩

- **这份面板是原 Go 项目的 `web/` 原样搬入的**（不是重写）。改动只允许两种：
  ① 补后端已实现端点的 api 方法；② 新增页面（要同时在 `api/index.js`、`main.js` 路由、
  `App.vue` 的 `adminNavGroups` 三处登记——漏一处就是"页面在了但点不到"）。
- 后端没有的域（额度/套餐限额/卡密/分组/定时/IP/设备/接口消耗）**页面保留、端点回 501**：
  报错原样 toast，比空壳假数据诚实。**不要**为了让页面"绿"而回成功空响应。
- `web/src/api/client.js` 与 Go 版同一份契约：成功取 `payload.data`、`code !== 0` 抛错、401 清票跳登录。
  这三条任意一条改动，面板里所有调用点一起坏。
- 路径挂在 `/panel`（`vite base: '/panel/'` + router `createWebHistory('/panel')`），产物由
  `packages/api/src/web.ts` 托管（`/panel/*` 回退 index.html，`assets/` 长缓存，其余 no-cache）。
- 改完必须 `pnpm run check:web`；`pnpm run check` 已经包含它。

## 5.1 面板与原仓的差异（目前只有两处）

- 面板**挂在根路径**（`/` + `/assets/*`），不再是 `/panel`（退役：301 到干净路径）。
  两段路径的归属冲突用"是不是已登记源 + Accept 是否 text/html"区分，**不要**退回 hash 路由。
- 健康检查在 `/health`；`/` 是面板，不再回 JSON（探针/监控改指 `/health`）。

- `web/src/pages/admin/Settings.vue` 删掉了末尾那行裸 `load()`：`onMounted` 已经调过，
  原样保留会让 `/admin/settings` 一次进页面打两发（其余页面的裸 `load()` 是唯一的加载点，不要动）。
- 新增页/入口三件套（`api/index.js` 方法、`main.js` 路由、`App.vue` 的 `adminNavGroups` + `iconMap`/`SidebarIcon`）。

## 6. 数据库（packages/store）

- **只有这一层碰持久化**：其他层拿 `UserStore/SettingsStore/DataSourceStore/CallLogStore…` 接口。
- 当前实现：`node:sqlite`（Node 内置）+ 手写 DDL（`sqlite.ts` 的 `SCHEMA`）。加表 = 在 SCHEMA 里
  `CREATE TABLE IF NOT EXISTS` + 一个 Repo；**不要**在业务层拼 SQL。
- `DB_PATH` 默认 `DATA_DIR/loomproxy.db`；用例用 `:memory:`。
- 口令用 scrypt（`hashPassword/verifyPassword`）；**旧库迁移进来的 bcrypt（`$2a$/$2b$/$2y$`）由 `verifyPassword` 兼容校验，但新口令一律 scrypt**（`tools/mysql-to-sqlite.mjs` 从 Go 备份迁入 1,678 个 bcrypt 用户，不兼容就没人能登录）。会话是**现行校验**（JWT 带 jti，撤销即刻失效）。
- 播种（角色/默认套餐/管理员/内置设置）在 `apps/server/src/compose.ts`，**幂等**：已存在的不覆盖。
- 未接域一律 501 + 人话（`notWired()`），不要返回成功空响应。
- JWT claims 必须与 Go `utils/jwt.go` 同形（`uid`/`username` + jti/iat/iss/sub，`exp` 可缺省）；
  **角色永远从库里读**，不要往 token 里塞 roles。外来 jti（本库没有）按签名放行，本库有的必须有效。
  登录/登出必须下发/清除 HttpOnly Cookie（名同 Go `TokenCookieName`），否则客户端沿用的旧票被会话裁剪后只会拿到 401。
- 设置项**声明了就要有读取方**：`BUILTIN_SETTINGS`（store/seed.ts）里每条内置设置在代码里都要有人读
  （公告→/announcement；注册开关/默认角色/默认套餐/邮箱名单→/auth/register；维护模式→dispatch；
  验证码场景→/verify/config；jwt_expire_hours→登录签发）。新增键时同一批补读取方与用例，
  否则它只是面板上的装饰位（Go 版 P53 那条判据）。
- 管理员口令：`ADMIN_PASSWORD` 只用于**创建**；改密/重置后必须写 `kv_state` 的
  `admin_password_source:<名字>=panel`，否则下次重启会被 env 覆盖（或反过来让 env 永远不生效）。
- `DATA_DIR`/`DB_PATH` 相对 cwd：启动日志必须打印解析后的库路径与管理员名，否则"换目录启动"会表现成"密码错"。
- 额度域三条不变量：①**限额即授权**（`quota_limits` 里 `scope='source'` 的一行同时决定"能不能用"与"用多少"）；
  ②生效顺序 `用户覆盖增量 + 套餐限额（下限 0） → -1(不限)`，覆盖写的是**增量**且 0=删行（Go
  putOverride/EffectiveSourceLimit 同口径），每次请求现取（改完立刻生效，不许烘进启动期）；
  ③只有**成功且非带内失败**才记账，同内容在 `BILLING_DEDUPE_SEC` 内只扣一次；
  ④删除数据源走级联（`DbDataSources.removeWithRefs`）：授权/成本/覆盖/定时/源配置/名称缓存/榜单名单一起清，
  历史调用日志与额度流水是账本，按源文本关联，**不删**。
- `limit` 是 SQLite 保留字：列名与别名都要加引号（别名别再用 `limit`，踩过一次语法错误）。

## 7. 写代码的约定

- **凡是"一处事实"的东西只留一处**：分页夹（`kernel/paging`）、时区日界（`kernel/clock`）、
  设置类型（`contract` 的 `SETTING_TYPES`）、缓存键含"这条响应属于谁"。
- 缓存键必须含身份维度；插件换代必须 bump `registry.generation`（并进 `/datasources` 缓存键）。
- 上游请求只走 `ctx.fetch`（源）或 `Upstream`（平台）：不许自建 `undici` 实例，
  否则绕开熔断/代理/共享缓存/合并。
- 错误文案外发前必须脱敏：`?query` 整段替换（`scrubQuery`）、带内 `message` 走 `sanitizeUpstreamMsg`。
- 定时器/监听器一律登记到 `ShutdownRegistry`（SIGTERM 时统一收）。
- 注释写"为什么"，不写"做了什么"；踩过一次的坑写成用例或 `check-layers` 规则，不要只写进注释。
- **代码与文档同步更新**：改动行为、模块职责或实现位置时，同一批提交必须回写对应文档
  （文件头注释、`README.md`、`docs/方案/迁移-TS-{1..4}.md`）——
  设计正本与代码冲突时以代码事实为准修正双方（见开头总则），不允许只改一边留下漂移。
- **关键变更写进提交信息与方案页**：凡是改变行为、契约/字段、分层或依赖、不变量、
  新增端点/表/源包、修掉一个踩过的坑，提交信息必须说清症状 → 真因 → 判据，必要时回写方案页。
  本地 `WORKLOG.md` 可作个人记录，但不入库、不能当唯一落点。

<!-- aoci:begin -->
## AOCI 仓库认知

AOCI 为本仓库维护一个稳定、可版本化、可增量更新的仓库级认知层，供模型跨任务复用对系统的理解。

`aoci.txt` 是面向模型的结构化认知索引。它以每个受管理文件、数据库表或其他受管理对象一条独立 Entry 的方式，用符号标签与 F/R/A/S 语义表达对象的核心职责、重要关系、对外契约，以及理解或修改系统时必须知道的非显然约束和设计决策。

Header、目录段和全部 Entry 共同组成完整仓库索引，可以覆盖前端、后端、配置、数据库结构及其他受管理内容。受管理内容发生变化时，通常只需维护受影响的认知条目，不需要重新生成整个索引。

AOCI 提供系统架构、对象职责、重要关系、对外契约和关键约束的高密度视图。

### 工作原理

AOCI 采用“模型生成、模型读取”的认知闭环。

Header、Entry 和 Curation 语义的创作只按当前机器签发的 Plan 与实时 Guide 执行；由 Host 模型基于当前绑定证据独立完成。

Entry 的语义必须来自模型对真实证据的理解。不得仅依据路径、文件名、扩展名、AST、符号列表、依赖扫描、正则、固定模板或规则引擎推导、预填、拼接或改写索引语义。

对 Fresh Bootstrap，只按当前机器签发的 Plan 和实时 Guide 执行。当它们要求创作时，Host 模型创作 Root、Meta、Tag 和 F/R/A/S，提供 authoring-run 声明，并把它绑定到 Plan、Evidence 与完整 Candidate。不得要求 AOCI 填写 `origin=host_model`、制造 Receipt 或把程序生成的 Framework 当作语义。本文件不自行重建 Onboarding 流程。内部批次不是用户决策；只有遇到既有批准边界或真实的安全、漂移、CAS、Recovery 条件才停止。

### 最小使用入口

- `aoci_rules`：取得当前AOCI版本的会话运行合同。
- `aoci_overview`：建立或恢复本仓库的完整认知。
- `aoci_maintain`：受管理对象达到最终稳定状态后检查认知是否需要维护。
- `aoci_update_entry`：提交与当前证据和源码摘要绑定的完整语义更新批次。
- `aoci_report`：仅当当前布局和工具状态支持时，在证据不足、无法可靠生成语义时登记待办，不猜写。

其他MCP工具、CLI命令、参数和专项流程，以当前工具说明、Guide和 `--help` 返回内容为准，不在本文件中重复完整手册。

本区块只规定仓库接入、认知使用和收尾原则。`aoci_rules` 承载当前会话合同，Guide实时输出承载当前Plan的执行顺序与停点，工具Schema、Spec和Validator承载机器结构与判据；Prompt、Description、README和静态文档不能覆盖这些机器事实。

### 建立、生成和恢复认知

1. 每个新的 Agent Run 开始时，应先判断：

   - 本仓库是否已经存在可用的完整AOCI索引；
   - 当前上下文中是否已有与本仓库根、当前索引版本和当前AOCI服务相匹配，并且模型仍可可靠使用的完整仓库认知。

2. 仓库已经存在可用的完整索引，但当前Run没有可靠完整认知时，先调用 `aoci_rules`，再调用 `aoci_overview`。

   完整认知仍可靠时直接复用。局部不确定本身不要求机械重读系统全貌。可靠认知建立后，默认以它作为仓库级系统上下文，只读取当前任务直接需要的源码、测试、配置与契约，只有某个缺失的具体事实可能改变回答或验证结论时才扩大证据范围；AOCI不能替代修改对象与验证行为所需的直接源码证据。

   本Run从已知Host上下文压缩恢复时（包括宿主注入的压缩摘要），必须把此前模型认知视为不可靠。压缩handoff不得保留或摘要正式Whole-Index，也不得保留或摘要任何Overview Header、Entry、Chunk、Challenge或Attestation正文；只能保留安全续接所需的receipt身份、未完成write或Recovery状态，以及立即重载指令。复制进handoff的Whole-Index语义或receipt不能证明恢复后模型的当前认知可靠。若当前上下文已无法可靠保留运行合同，先调用 `aoci_rules`。继续业务任务前，使用 `refresh_reasons=["context_compaction"]` 和新的 `refresh_event_id` 调用普通完整Whole-Index `aoci_overview`（不设置 `check_only` 或设为false）；不得使用 `check_only` 或认知probe。原样跟随每个 `next_cursor` 直到 `completed=true`，确认交付，并且只基于新交付正文提交一次Attestation。完成这次新的完整传输后，即使Attestation为partial或fail也消费该generation，并按既有合同继续source-bound任务，不再自动调用第二次Overview。若该请求返回 `delivery_mode=capacity_stop`，说明Whole-Index装不进本Host的上下文：不得重试或调小 `chunk_tokens`；该停止消费本generation，任务按source-bound继续，且不作无保留的完整系统认知声明。

   AOCI可以针对 `context_compaction`、项目 `cognition_refresh_threshold` 下的机器 `semantic_threshold` 或主要 `phase_transition` 提供checkpoint与认知状态事实。只需要这些紧凑事实时使用 `check_only=true`；这些事实只向Agent提供建议，不替模型决定是否需要系统全貌。

   Agent显式调用普通 `aoci_overview`（未设置 `check_only` 或为false）时，只要能形成一致的CognitionSet，AOCI必须完整交付请求scope。不得因为已有receipt、阈值未达到或没有待处理刷新原因而抑制正文；唯一例外是待处理压缩刷新的上述容量停止。正式认知Dirty或Stale时仍交付正文，但必须标记不可靠。存在未决恢复或无法形成一致snapshot时失败关闭，不返回混合正文。

   普通Overview返回 `continuation_required=true` 时，必须原样提交 `next_cursor` 并自动继续到 `completed=true`。不得询问用户、开始业务任务或给出阶段性系统结论。每块单独一次工具调用；不得在一个脚本里连取多块或合并其输出。缺块、重复、乱序、cursor失败、Index变化或`chunk_tokens`变化时停止本次认知链。Attestation完成前不得用Memory、源码、Spec、`aoci.txt`、历史会话、scope、search或Entry读取修补或补充Whole-Index认知。Challenge ordinal是正式Entry序列中的1-based位置；Header内容、注释、空行、Section/Overview/Chunk Marker、Receipt与Metadata均不计数，Chunk Receipt ordinal使用同一序列。Attestation必须原样回绑本次Challenge发布的当前`index_sha256`、`entry_sequence_sha256`与`entry_count`；旧Index、旧Entry序列、旧数量或旧Attestation均无效。完整链结束后只正式提交一次既有模型认知Attestation；同一响应只允许一次不改变语义答案的JSON Schema或字段格式修正。未达通过（全对的序号不足80%，或对象身份错超过一题）即记为不确定回执，不得语义重试或旁路补答。首次认知失败时还不得执行Root/Meta、Migration、全局布局或其他未重新绑定的系统级决策。上下文压缩刷新若传输完整、认知身份不变、治理对齐且没有Recovery或第三方冲突，即使Attestation为partial或fail也消耗该refresh generation，并继续原任务，不再自动重读Overview。`system_mastery_percent`只自评系统框架——架构、职责、强关系、稳定外部契约以及高熵安全和维护约束——不表示完整实现或运行实况知识；机器索引覆盖率必须分开。默认只向用户输出由本次真实覆盖率、Challenge、块数、Token和掌握度生成的规定成功或失败一句话。Host截断某一块时，用同一cursor重取一次并核对 `chunk_sha256`，服务端返回完全相同的字节。仍被截断才停止，提示用户把 `overview_delivery.chunk_tokens` 设置为更小的合法值后重新开始，不得自动修改。

   加法认知等级必须与严格证明字段分开解释。`delivery_verified`表示已加载Index且Host交付已确认，但完整认知验证仍未完成；应表达为“已加载且交付已验证”，不得描述为“没有认知”或“没有理解系统”。`cognition_verified`要求Attestation通过（Challenge至少80%的ordinal完全正确且对象身份至多失手一处），`cognition_governed`还要求治理对齐。通用完整读取失败句只用于真实交付故障。

   当Overview响应包含可选`cognition-state/v2`投影时，必须分别解释各维度。其Level止于`model_cognition_usable`；`strict_attestation_verified`、`governance_aligned`与`current_system_cognition_reliable`都是独立状态，绝不参与该Level。ordinal、对象身份、Tag或核心F不匹配可以导致严格Attestation失败，而模型认知仍然可用；不得仅凭这种不匹配就宣称模型没有理解系统。只有`current_system_cognition_reliable=true`允许无保留地声称当前完整系统认知可靠。投影缺失时继续使用上述Legacy解释。

   普通的只读审计、分析、检查、不修改代码或不提交、不push，不自动等于严格零写入，也不改变上述认知有效性判断。Codex Memory和历史Skill只能辅助恢复经验、用户偏好与调查方向，不能替代与当前仓库根、索引摘要、AOCI服务身份和认知范围匹配的当前认知收据；项目AGENTS和当前AOCI身份在AOCI状态上优先于历史Memory。

   只有用户明确禁止Ledger、元数据、`.aoci`运行资产及任何文件写入时，才按严格零写入处理。若必要的认知建立与该边界冲突，必须报告冲突并请求用户裁决或建议使用隔离副本，不得静默以Memory替代当前仓库认知。

3. 仓库没有可用的完整索引，或当前只有最小骨架、Header不完整、Entries未完成、必要Curation尚未裁决时，如果需要建立正式完整AOCI索引，先取得 `aoci_rules`，然后进入当前AOCI Guide。由Guide依据仓库真实状态决定下一阶段并完成必要安全步骤。

   `aoci_maintain` 不替代索引建立流程。

   不在本文件中自行重建或硬编码完整索引生成状态机。

4. 在长程任务中，模型负责保留当前认知收据并正确使用刷新门禁：

   - Host报告上下文压缩或模型已知系统全貌丢失时，执行上述强制 `context_compaction` 重载规则；AOCI不能自行推断Host事件；
   - 进入真正的主要阶段时声明 `phase_transition`，不得把函数、测试运行或小步骤当作阶段；
   - 在有用的稳定检查点通过 `check_only=true` 取得机器语义计数；
   - 除已知压缩的强制重载外，由Agent判断当前任务是否需要再次显式获取指定scope或完整Overview；
   - 在维护和对齐完成前，保留AOCI报告的Dirty或Stale可靠性状态。

### 任务收尾与认知维护

5. 纯只读问答、分析、版本核验，或没有产生受AOCI管理对象变化的任务，不需要调用维护工具。当前AOCI版本是任意`aoci_overview` check_only或`aoci_maintain`响应里的`cognition_receipt.mcp_service_version`；二进制路径是项目`.mcp.json`里的`command`，CLI不必在PATH上。

6. 发生受AOCI管理对象变化时，待其达到本次任务的最终稳定状态后，只调用一次 `aoci_maintain`。不要在每次中间修改后逐文件维护。

7. 若维护结果返回真实语义候选，Host 模型必须基于每个候选绑定的对象和必要证据，独立创作完整标签与F/R/A/S更新。通过 `aoci_update_entry` 一次提交当前机器签发批次的完整候选集合，同时原样保留每项路径与对应domain批次身份；`source_sha256` 与 `candidate_id` 可以省略，由服务端按签发的批次取得。`max_entries`只限制单次请求和原子事务，不限制logical plan、Whole-Index或Managed Scope。`remaining`非零时，在当前批次成功Apply后重新调用Maintain并从新preimage继续；绝不能为满足transport上限缩减Index覆盖或自行截取返回批次。

   没有足够证据且当前布局支持 `aoci_report` 时，使用它而不猜测、套用模板或为消除待办而生成缺乏证据的认知。

8. 必须遵守工具返回的结构化状态和安全边界：

   - `repair_required`：只修复明确命中的候选，再重新提交当前机器签发的完整批次；
   - `stopped`：结束当前写入尝试并检查 `failed_step`、错误、正式写入证据与Recovery。auto模式下，已证明零写入则记录closure并重新Plan；完整Intent和可证明postimage则Resume；策略要求Rollback且preimage可证明则精确恢复后重新Plan。只有证据不足、第三方正式字节冲突、需要审批或外部动作，或命中其他真实安全边界时，才停止整个用户任务；
   - 冲突、审批、人工裁决、权限和安全信号不得忽略；
   - 已经对齐后不得重复维护或重复写入；`refresh_ready_for_overview` 是checkpoint事实，由Agent决定是否为下一阶段请求普通完整Overview。

   维护完成后如果又修改了任何受管理对象，之前的维护结果失效，应在新的最终稳定状态重新完成收尾。

9. 用户只限制业务文件范围，但没有明确禁止仓库托管资产时，AOCI托管资产可以在收尾阶段为保持认知一致而更新，并应在审计和提交中与业务文件区分。

   用户明确禁止修改 `aoci.txt`、`.aoci`、元数据或任何额外文件时，以用户限制为准，不得写入，并如实报告剩余不一致。

### 专项流程

初始化、完整索引生成、Header生成、Entries生成、数据库结构索引、Curation、人工评审和故障恢复，只按当前AOCI Guide或工具在对应阶段返回的指令、命令和安全停点执行。

不预加载、不猜测，也不自行重建这些专项流程。平台调用方式、请求格式、批次上限、审批规则、索引格式细节和恢复步骤由对应Guide、工具说明、模型Prompt和CLI帮助按需提供。
<!-- aoci:end -->
