# Dot 协作入口与滚动备考计划

2026-12-07 · 方案 · Codex · Phase 0 修订稿，待独立复审。所有者确认后，各阶段按本文契约交付。总跟踪 [#31](https://github.com/Hikari-wz/Hikari-wz.github.io/issues/31)。 [Gemini 首轮审查](https://github.com/Hikari-wz/Hikari-wz.github.io/pull/36#issuecomment-7478492678)

目标是让周日制定的计划同时看见未完成任务、已记录的学习证据和有限预算。网站保存事实、验证与执行调整，Dot 在浏览器中判断知识依赖与补学价值，所有者决定取舍。沿用静态 Astro、Supabase 与现有工作台。范围止于 Prep 生命周期和单一协作网页，不引入模型 API、MCP、聊天、Agent 注册、推理服务、定时调度、生产迁移或全站改版。

## 审计基线与证据

最新 main 为 `dfe7b53a36f2b2ee7e9defc0d02969ac9bd6921c`，干净检出。GitHub 开工时开放 PR 为零。#30 刚合入跨页计时，#28、#29 收敛 Desk 四卡，#24 调整 Prep。开放 #17、#19 为设计与视觉跟踪；已检查当时全部 30 条 Issue/PR 记录，无同题实施单。此后每阶段开工重新查 main、PR 和共享接口。协调点为 Desk 次入口、计时共用的 Repository、备份格式及 SQL 迁移。以下为代码事实，生产实际迁移版本、私有数据质量、其他设备滞留队列及 Dot 真实运行环境未查验。

|入口与证据（相对仓库根）|现状与影响|
|---|---|
|src/features/prep/model.ts · PrepTask、validatePrepData|id、courseId、termId、week、title、notes、done、position、可选 sourceKey。周必须是有效周一，课程须是存在的 school subject，学期须存在，允许历史课程退出当前列表。缺少完成时间、原周、处置及变更轨迹。|
|src/features/prep/app.ts · taskCounts、deleteTask、analyzeImport|当前按学期/课程/执行周筛选并按 position、id 排列，勾选可改 done，编辑会移动任务，删除会重排；模型中移除经 diff 变为墓碑。当前路线统计直接数 done。仅凭当前值不能还原过去某周末。|
|src/features/prep/import.ts · parsePrepMarkdown、identifyTasks|支持表格和周章节，缺 ID 时由相对周与内容生成来源键。app 以学期/课程哈希前缀和来源键哈希生成实体 ID，检查墓碑、已有 ID 和执行周+规范化标题，生成键且有历史时须选中。确认时重新查重。|
|src/features/study/{model,planning,statistics,time}.ts|WeeklyPlan 保存每日分钟、三轨预算、manual、revision。targetsOf 取有效目标，weekSessions、summarize、remainingAvailable 使用日期、实际 sessions 与每日余量；运行中 timer 尚未结算。localClock、monday、shiftDay、startOfDay 处理 IANA 时区与民用周界。|
|src/features/academic/{model,allocation,review,validation}.ts|DeskData 组合 StudyData、PrepData 与 academic。course.subjectId 指向 subjects。scheduleOf 合并考试安排，stageAt、targetAt、weeklyAllocation 给出阶段、目标权重、校内预算及偏差。Result 带 metric、scope、condition、attempt、value/total。reviewOf 和版本、权重 adjustments 服务学业复盘，与 Prep 任务调整语义不同。|
|src/features/desk/{entities,repository,cache}.ts|flatten/materialize 双向转换有限 kind，拒绝未知顶层字段或行种类；diff 按 payload 计算 expected，禁止墓碑复活。openCloudRepository 按用户加 Web Lock，read 同步后 materialize(projected(cache)) 并 settle；mutate 先 settle，再 reconcileReferences、reconcileUpdate、assertValid，变化写 IndexedDB 后重试，广播跨页刷新。read 本身不会持久化刚计算的 settle。|
|src/features/desk/timer-bar.ts · eligibleTasks、finish 对话框|各工作台共用的结算代码按科目、周、!done 选任务，提交时再次 requireCurrent，再同批写 done、session 和 timer=null。一个过期勾选即可阻断整次保存。|
|scripts/study-worker.js、scripts/fixtures/desk-db.mjs|Study 壳与资产 cache-first；一次 deskDatabase() 使用一个 PGlite 实例。需分别验证滞留客户端和跨连接锁等待。|
|supabase/migrations/20261127031430*、20261127031618*、20261128110000*|desk_entities 主键 user_id/kind/id，行版本、ordinal、deleted；表 RLS、只读授权，公开 invoker 包装私有 definer。desk_commit 在 auth.uid() 账户事务锁内按 expected 写行、检查引用、记录 desk_operations。重复 UUID+相同 changes 返回当前快照，不同内容报错。末次迁移扩展 Prep 校验及私有 Storage。服务端现有校验不能充当六种规划命令的业务校验。|
|src/features/desk/{data-app,migration}.ts、study/storage.ts、prep/materials.ts|云备份 v1/schema1 为含墓碑的行和 SHA-256；outbox v1 为按账户缓存/待同步，不直接重放。legacy raw/Study 备份经 importBackup；64 MiB 文件限制。mergePreview 按键和选择做合并，repository.merge 再比对预览基线；云端禁止整库覆盖。文件本体单独保存，恢复元数据受 fileMergeBlocked 限制。|
|src/pages/desk.astro、src/features/desk/{client,ui}.ts、docs/DESIGN_SYSTEM.md|cloudMode 控制四卡与数据入口，owner() 检查 session，数据归属由数据库 auth.uid() 保证。保留待办卡本身的授权规则。共用 workbench.css 登录/同步组件、主题 tokens 和现有键盘交互。|
|scripts/test-{desk,prep-import,prep-browser,academic,study}*、supabase/tests/rls_rollback.sql|已有实体/导入、浏览器、权限与恢复测试入口。package.json 的 test:desk 包含导入单测与 Desk 浏览器；新增断言须接入实际运行器。隔离库 SQL 与浏览器模拟各自提供不同证据。|

**推断与局限。** 直接把 Dot 导出的 DeskData 交给 update 会让过期意图绑定到最新版本；仅比较全库摘要又会因无关计时失败。旧 reader 会拒绝新增 kind，不能声称所有缓存客户端都能继续使用。现有业务备份没有操作回执；校验和能发现文件损坏，不能证明文件作者或历史真实性。

## Phase 1 · 任务、周界与历史

保留 prepTasks 实体与 ID，week 始终为当前执行周；新增 originalWeek（创建后不可改）、disposition（缺省 active，可为 archived/merged/voided）、reason（终态必填；voided 仅补偿撤销新增时由服务端写入）、mergedInto（仅 merged 必填）、estimateMinutes（可缺，正整数，显示为估算）。旧记录第一次观察以当时 week 作为基线，另存 originBasis=observed；新增有来源计划者取 created。历史搬动过的旧任务原周未知，界面注明“首次观察周”。done 继续作为完成位。active+done 为完成，active+未完成可执行，终态强制 done=false。禁止组合矛盾字段。原有标题/说明/标识长度与日期校验继续有效。新建 position 使用目标组尾部，稳定次序为 position,id。

- 池条件为选定 termId/courseId、active、!done 且 week < 当前民用周一。与查看周或提案 targetWeek 分离；无复制、每周迁移或定时器。跨学期保留在原学期筛选，考试结束留待判断，禁止自动归档。新安排限当前可用校内课程、未归档学期，目标周和学期有日期交集。考试后调整提示核对理由，跨学期安排拒绝。历史课程可查、可说明归档。
- 结转/延期均更新 week，前者来自未完成的过去执行周，按计划生成时的源周与 asOf 分类并在预览显示生效日。周日 21:00 另列本周未完成候选，周一前不算欠账。未批准前仍可勾选；已批准移动即改变执行周，显示原周与记录。禁止把计划标签改写为已完成。
- 合并限同课程同学期不同活动未完成任务；来源成为终态，目标保留 ID 与完成位，不累加估时，不复制内容。拒绝环、终态目标及再次处置有活跃来源指向的目标（撤销先解关联）。归档保留原因和来源。调整 UI 代替常规删除；新增、编辑、导入、手工勾选/取消、排序、恢复和批量命令都须走同一历史捕获层。Dot 禁止切换 done 或编辑/移动已完成项。
- 导入继续使用原 ID 算法和墓碑；已移动、合并、归档或完成的行仍参与查重。缺 ID 的回退同时比对首次导入的周与规范化标题（在基线/首次导入记录保留）及现行指纹；预览与写时共用一个判断。改动源文造成无法识别的条目列为人工勾选，禁止猜测覆盖。保留课程全局说明及导入时原有 done。

**历史账本与周界。** 启用时在账户事务锁内创建 prep_coverage 基线（账户、起始序号、时间、时区及协议代数，主键 user_id）和各既有任务的 observed 状态。从基线和 prep_events 重放到截止点；未覆盖或启用当周标注未知或部分覆盖。离线操作按云端确认时刻入账，客户端时间仅作说明。采用半开时间区间，恰在下周起点的写入属于下周；同一事务的所有事件使用同一个时刻及事务序号。

事件键 (user_id, seq, item_index)，另以 (user_id, operation_id, task_id) 对每批每任务终态去重。序号在同一账户锁内分配。存 taskId、动作、原因（至多 500 字）、可空提案引用、acceptedAt、时区段、行版本及统计字段变化（termId/courseId、week/originalWeek/originBasis、done、disposition、mergedInto、position、estimateMinutes、移出周标记）；基线存完整统计字段。编辑标题/说明仅记变更字段名；导入指纹另存首次标题规范化摘要。审核与安全撤销所需的大文本差异仅存入按需读取的提案详情一次。普通任务更新前值从库行取得，服务端按已验证动作与实际差异生成事件。undo 使用补偿批次的新 operation_id；普通事件不保存可重放的授权。

在锁内取 clock_timestamp() 为 serverNow，写时以账户上次接受时间为下界保证单调顺序。以 study/time.ts 的 localClock、monday、shiftDay、startOfDay 为民用日期基准。设 W 的区间为 [start,end)，end 在开周时按该周时区的下周一零点确定。所有 settings 写路径都比较事务前后时区；变化时追加 (user_id,seq,item_index) 的 timezone 事件，记录新旧时区及 effectiveAt=end。该边界前最后一次变更决定下一周时区；下一周从同一 end 开始，周标签加七天，周末取新时区再下一周一的起点，避免重复或遗漏时刻。显示有效规划时区与待生效设置。多周未访问按区间推进，无定时结算。

|指标|按同一截止点计算；进行中显示截至时刻|
|---|---|
|原定|截至统计时刻按 originalWeek=W 计 ID，已移出/归档/合并仍保留在分母，完成取截至时刻的事实；观察来源单列。voided 在生效时起排除，已封闭周仍按当时状态重放。|
|已安排补学|取下行执行集合中 originalWeek<W 的 ID，分别列完成、移出、其他未完成。|
|全部执行|W 开始时在 W 的活动任务，加 W 期间实际进入 W 的活动任务，按 ID 去重。任一入口把当周项移出，服务端从 before.week 记录 rolledOutFromWeek=W；归档/合并显示处置结果，均保留当周承诺分母。完成数取截至时刻在 W 执行期间的有效完成，移出后在其他周的勾选不算 W 完成。移回不重复计数；voided 生效后排除。历史池中从未安排至 W 的任务不在集合。故周日 3/5 移出两项仍为 3/5，另列移出 2。|
|整体路线|课程全路线已完成/全部已建且截至该时刻未 voided 的任务，列出归档、合并各数，避免移除分母抬高完成率。|
|待补学与处置|按池条件计数，归档、合并分别计数，voided 仅审计可见；分母为零显示无任务。|

### 共享计时与普通任务写入

Prep 表单、导入、手工完成/取消、排序、计时结算、数据中心合并均经下文同一 Repository/数据库内核。计时启动上下文和结算候选共用 active 且未完成的资格判断，保留现有科目及日期过滤。提交 timerFinish 命令携带原 timer 版本、session、可选任务 ID 与期望版本。服务端在锁内优先验证计时和 session 的正常约束；对已变化、移周、终态或失去资格的可选勾选，跳过并随回执列出 ID 与原因，其余有效项才完成并记事件。有效 session 和清除 timer 在同一事务，重复原请求只返回原结算结果。禁止把目标任务失效视为 session 保存失败。计时本身 CAS 冲突仍拒绝并保留表单。可选择仅保存计时；含任务语义的 v2 离线操作持久化到独立的版本化命令队列；旧页永远不能把它读成 v1 changes。新页在同一账户 Web Lock 内先排清旧队列再处理新队列，存在冲突则保留两者供导出。离线保存固定命令与 ID，重连按原预期复核，不在本机标成云端成功。该“可选勾选”规则仅适用于计时，Dot 批次始终全有或全无。

## Phase 2 · 单次访问读取

在 /desk/dot/ 使用现有工作台壳；cloud 模式数据中心旁加“Dot 协作入口 / Dot Workspace”，说明“集中读取学习状态、制定滚动备考计划并管理计划调整”。原四卡不动。local 构建隐藏入口并显示云模式要求。优先本周清单与路线，其后为本周已安排补学（原周标签）、默认闭合的待补学池（数量、调整历史、改期/合并/归档）。按任务显示状态文字；不用红色逾期警告。沿用 workbench.css、规则线、主题和焦点。

Dot 页三个 h2 为学习快照、计划调整、操作历史。语义表头、label、details、button、textarea、aria-live 与稳定 data-action/data-task-id；文本摘要与 JSON 取同一 DTO，复制失败保留可选全文，下载 UTF-8 JSON。Phase 2 后两区仅说明开放阶段。Phase 3 提供粘贴、文件、逐条错误路径、预览、保存、拒绝、所有者批准、重新读取验证、撤销预览。加载/未登录/首次失败/离线缓存/待同步/冲突/已确认分态；登出或切换用户清除 DOM、内存、异步响应与下载 URL。静态 HTML 仅有壳；不得预渲染私人字段，日志、截图及测试全用合成数据，排除私人页面数据的 SW/HTTP 持久响应缓存。SQL 与浏览器按同一规则脱敏自由文本中的网址和常见凭据格式。任意口令、密钥和私人文字仍可能留在备注。

**读取契约 v1。** 日期为 ISO 民用日、时刻为 UTC ISO、预算单位为分钟、比例 0..1。Repository.verifiedRead 先处理本机 outbox，确认账户与无待同步冲突，再通过同一 Dot 读取 RPC 在账户锁内返回业务实体、所选窗口摘要、serverNow、有效时区段、coverage 与版本索引。generatedAt、confirmedAt、currentWeek 共用这个时钟；批准时重新取锁内 serverNow。设备时钟仅显示本地接收时间。读取失败只展示有标识的旧数据，禁止以 pending 为空冒充确认。

|顶层字段|内容与来源|
|---|---|
|schemaVersion, generatedAt, timezone, currentWeek, targetWeek, termId|固定 1；由 serverNow 与有效周界计算；targetWeek 默认下一周，可显式选择；保留当前和规划目标的区别。|
|sync, revision|state、confirmedAt、pendingCount；revision 带 snapshotId、代数及观察时刻。规划基线的版本与成员索引由页面绑定；摘要显示基线时间、学期和目标周。|
|study.weeks[]|week、phase、available/reserve/allocatable、三轨目标/实际、remainingAvailable、校内 remaining、各 subjectId 实际分钟与实际占比、历史投入及目标差。复用已保存 WeeklyPlan、targetsOf、summarize、weeklyAllocation，不将全部空余时间算作校内，也不把运行中计时算作已记录。|
|academic|当前学期、课程稳定 ID/标签/目标权重、阶段、scheduleOf 的日期/确定性/准备说明、Result 的范围/条件/尝试/得分与满分、已有周报及反馈。独立验收须有实际 condition=independent 且匹配成绩类型，保留原量纲和日期。|
|prep|任务 ID、课程/学期、原周及依据、执行周、position、done、处置、估时，历史/本周/未来及周日候选引用同一任务表；池 ID、统计截止与覆盖、近期调整摘要与来源关系；窗口及分页见下文。资料仅列名称、类型、ID、可授权打开的 Prep 页面定位（由资料 UI 按用户鉴权打开），不导出短期签名、对象内容或令牌。|
|missing[]|每项为 path、reason，如 noSavedPlan、notRecorded、partialHistory。未知数值为 null；已知空集合为 []。知识依赖、考频、耗时或验收无记录时明示缺失。任务完成率只表示任务进度。|
**查询窗口与容量。** 普通 Study/Academic/Prep 刷新仍读取 desk_snapshot()；历史独立按 (user_id,termId,courseId,seq) 及 (user_id,taskId,seq) 索引查询。Dot 默认仅请求选中学期的任务和最近四个执行周的变更摘要，历史明细每页最多 100 条，返回 hasMore、cursor 与固定上界 seq；旧页及完整历史可按同一上界下载，不遗漏同序号的 item_index。提案列表按账户和创建序分页，只进详情才取差异。业务快照 JSON 保留完整字段和缺失说明，分页摘要明确标记覆盖范围。容量验收用 500 任务（含最长 notes）、5000 事件和 200 提案：冻结业务行仅增加历史时，v1 RPC 响应及 IDB rows 字节数须不变。记录 Dot 默认响应字节、分页行数、冷/热查询耗时和 64 MiB 备份边界；检查 4 课 × 8 周夹具的一次粘贴。超限须提示并独立分页导出历史，不得截断后报告完整。
## Phase 3 · 输入、预览与审核

strict JSON v1；对象逐层拒绝额外字段，拒绝重复键、超长文本/文件、非整数估时和无效日期。UTF-8 输入上限 256 KiB、1–100 项，先查大小后解析。信封必含 schemaVersion=1、proposalId(UUID)、termId、targetWeek、summary(1–500)、snapshotId（开始规划时取得的基线 UUID）、operations 数组。每项 action 与 reason(1–500) 必填，其余只允许下表。禁止用户提供 actor、approved、done、patch、预算或任意实体 changes。

|action|其余输入|约束与结果|
|---|---|---|
|reschedule|taskId,targetWeek|不同周，检查目标周/课程，移动至组尾；区分结转与延期。|
|create|taskId,courseId,week,title，选填 notes,estimateMinutes|输入新 UUID；必须从未存在（含墓碑）；默认未完成、active、空说明。|
|edit|taskId,fields|仅 title、notes、estimateMinutes，至少一项；null 仅用于清空估时。|
|merge|taskId,targetTaskId|两个 ID 均有 expected，依前述同课程、不成环规则。|
|archive|taskId|记录 reason，保留任务。|
|reorder|courseId,week,taskIds|仅按请求重排本组 active 未完成项，ID 必须等于模拟后全部可排项。完成项保留 position，终态不占槽。若可排位置重复或与完成项冲突，返回组及冲突 ID；已完成项彼此同位仍按 ID 稳定排序。Prep 页“整理本周排序”展示前后序并确认：按 (position,id) 遍历可排项，依次分配从 0 起跳过完成项位置的唯一非负整数；所有变更带组成员 CAS 与事件，完成/终态行不写。重新读取后再提交提案。|

标题 1–200、说明 ≤10000，估时 1–10080 分钟。先按数组顺序模拟，组顺序以模拟中间状态为准；同任务多次实质编辑拒绝，reorder 可引用本批新建/移动项。相同输入产出确定的 ID、位置及终态。纯校验器输出逐项 before/after、课程周次、原因、组顺序、风险、未知项及预算对照。保存时冻结规范化请求、相关读集、预览和预算依据；服务器重新生成并核对规范化业务结果，差异拒绝。展示已保存版本供审核；任何修改生成新 ID 重新审核。延期/结转展示标签、审核时钟和服务器回执不参与预览相等性。

负荷按受影响课程/周汇总改前改后“已估分钟 + 未估项数”，与已保存的校内预算及学科分配比对；未来周无预算或任一项缺估时标记可行性未验证，完整但超额显示差值与需重新取舍项。估时只是计划值；预览不能保证其他学习占用为零。操作不写 plans，审核显式看见超额及未知。

### 数据库与 Repository 边界

**物理边界。** 提案键 (user_id, proposal_id)，status/version 以 CAS 递增；实体 ID 与 operation_id 分属业务对象和投递请求。 业务任务继续用 desk_entities 原有 prepTasks kind 和兼容旧校验的扩展 payload。prep_events、prep_proposals、prep_coverage 在非暴露的 desk_private schema 建独立表，启用 RLS，复合主键或唯一约束都含 user_id。历史、提案及其版本、基线均不进入 desk_snapshot、materialize 或普通业务 IndexedDB；授权的 Desk RPC 按需读取。保留当前账户锁、版本 CAS、引用校验、墓碑和幂等回执内核，不增加独立写库服务。

**权限链。** 每个 public 入口 SECURITY INVOKER → 同名私有 SECURITY DEFINER handler → 私有共享内核。包装器和 handler 仅授 authenticated EXECUTE；从 PUBLIC、anon 撤销。authenticated 已有 schema USAGE，因此直调 handler 也必须执行同一 auth.uid()、账户归属、命令白名单及状态校验。所有 core、事件生成及授权辅助函数在创建事务中显式 REVOKE ALL FROM PUBLIC, anon, authenticated（包括默认 EXECUTE）；固定空 search_path、限定对象名。私表无客户端表权限，拒绝直读写；不依赖隐藏 schema 代替权限校验。所有入口取 auth.uid()，忽略或拒绝外传 owner。受保护表名不在业务 kind 白名单。

**RPC 与事务。** 保留 public.desk_snapshot()、public.desk_commit(operation_id uuid, changes jsonb) 的入参和成功返回形状。新版普通写使用不同名 public.desk_commit_v2(operation_id uuid, changes jsonb, command jsonb)，无默认参数/重载。command 为封闭联合（常规业务、手工任务、导入、计时结算、恢复），含受限动作、对象 ID、期望版本及按动作要求的原因。changes 只承载允许的业务 diff；每个 Prep 目标须有且仅有匹配动作，服务端从锁内旧值推导允许的新值和字段集，拒绝额外变更。计时的可选任务由 handler 从勾选指令生成；不接受泛用任务 patch。新建、编辑、改期、勾选/取消、合并、归档、排序按动作分别校验；导入仅新增或跳过，并保留来源 done；恢复仅合并预览中可由普通动作表达的业务差异，保护字段冲突拒绝，restore 标签不能扩大动作权限。旧任务已有调整时，不得通过恢复把终态或完成状态降级。跨 kind 副作用按入口限定，timerFinish 只许合法 timer→session 结算和有效可选完成。常规 Study 数据继续既有业务路径。Dot 独立命令入口只接受 save/reject/apply/undo 的 schema，拒绝原始 changes。每种入口均在同一账户事务锁下依次匹配操作回执（绑定协议、命令与内容）、检查版本、计算最终图、校验、写行与事件及回执；失败回滚整笔。

**服务端共同不变量。** 对已启用账户，任何任务路径禁止 deleted=true、重用墓碑或改写原周及 originBasis。新建初始化来源，旧任务观察值取启用基线；active 才可切换 done。archive/merge 仅从 active 未完成转出，终态 done=false，reason 必填；merge 唯一目标须同课同学期、活动未完成且不同 ID，批末验证无环和已有有效来源的目标不能再终态化。终态只可由已验证的撤销动作逆转；voided 仅由 undo(create) 产生。不得跨动作改课程/学期使现有关系悬空。现有引用校验再检查 term、school subject 和合法周。只允许受限动作修改其专属字段；before/after、时区边界、提案状态、actor 和回执均由服务器产生。每个修改 settings 的入口（包括旧 RPC）在相同锁内比较 timezone 并追加生效记录；禁止删除影响覆盖的 settings。保留旧客户端的合法非 Prep 写入。

**固定规划基线。** 用户在已确认的 Dot 页开始规划时，读取 RPC 在同一锁内生成 snapshotId 并保存账户绑定、只读的短期版本清单（独立私表，含学期、目标周、有效时区、组成员、缺行、证据版本与 serverNow；不复制 notes 或 session 正文）。仅在显式开始规划时建清单，7 天有效，到期按账户下次使用清理。每账户最多 50 条有效基线，账户事务锁内拒绝超额的新建请求，仍可刷新并读取既有有效基线。pending 提案单独保留已裁剪的读集。复制/下载的快照、模板及跨设备导入均携带同一 snapshotId。已绑定草稿可自动填入这个 ID，刷新或打开新快照不换绑；外部 JSON 必须带原 ID，缺失、异主、过期或显式 ID 与绑定不符时要求重新选择原快照或重新规划。服务器按操作和证据范围从原清单提取读集，与锁内现状比较；未记录的范围不得从最新库补足。基线只为追踪观察版本，无批准权。

1. **保存。** 客户端解析、服务端在 auth.uid() 锁内装载最新实体，重算完整必需读集（客户端不能省略），校验版本、成员、时区/日期及六种操作，建立 pending 提案。相同账户+proposalId+相同规范请求返回原记录；异文同 ID 拒绝。此步正式任务无差异。拒绝只允许 pending → rejected，保存理由、服务器时间与 uid。
2. **批准应用。** pending → applied 与所有任务改动、事件及回执同一事务，一处失败全回滚。锁内重新核对 pending 行版本、计划/课程、来源和目标任务、merge 反向引用、组成员（含并发插入）、命令资格与已保存的 before/after。计算与批准预览有任何差异，返回对应路径和“刷新并新建提案”；原单仍可查/拒绝，可显示派生 stale。审核时比较业务差异，允许周日 W 生成、周一 W+1 批准。若信封目标周或 create/reschedule 的执行目标早于审核时当前周，或读集、资格、负荷结论实质改变则拒绝。对历史任务的归档、合并以其资格判定，源周早于当前周并非过期。仅展示标签变化则提示跨周并保留原预览与审核标签，按相同业务结果执行。无单独“先批准后写任务”的窗口。
3. **冲突粒度。** 必验源/目标周任务集合与版本、引用学期与校内课程、相关周预算行（含原来缺失）、影响计划的考试安排/成绩等证据集与当前阶段/目标权重输入。以同一快照生成服务端能重算的范围选择器（term、课程 ID、周列表），对排程及相关成绩的增删也比较集合。显式引用的复盘或学习记录纳入读集。未引用的计时/会话只作截至某时的观察，刷新审核页显示当前投入与原观察差异；影响可用负荷结论时要求重新预览。禁止使用全库散列或把新拉到的 version 替换旧 expected。初版允许同一 term 配置聚合上的保守冲突，后续按误报证据再细化。
4. **同步。** 新命令在线发起；先在独立于 v1 原始 changes 队列的按 uid 的 IndexedDB 命令区保留命令 UUID、类型、不可变请求与“待查询结果”。不把未确认批准投影为已执行。超时或刷新按原 ID 查回执/提案，身份一致且请求相同才可安全重试；不以生成新 ID 重发。已有 outbox 先同步，有 conflict 先去数据中心导出后处理。返回时区分“服务器已提交，复读失败”和“提交结果未知”；以已确认行版本、事件与状态复读验证，不拿重试返回的全库快照冒充当时结果。保存/拒绝/应用/撤销各自独立 operation UUID，服务器保存请求类型和规范内容，跨设备重复批准最多一笔 mutation。若已有后续编辑，用回执证明原提交，另列当前差异。
5. **历史。** 提案记录 createdAt、decisionAt、executedAt、uid、显示用 channel、summary、reasons、before/after、相关 ID、postVersions、操作回执。来源仅证明登录账户与命令入口；浏览器标签不能证明操作者本人。页面同时展示本机请求投递状态和云端事实。保存/决定可更新提案状态，已冻结内容与执行事件只追加。
6. **撤销。** 仅最近一次实际应用且尚未撤销的批次；锁内要求与保存的 after 版本、相关组成员、反向引用均相符，逐项逆序预演，显示将恢复哪些字段。任何已完成、被再次编辑、重排或新关联项造成冲突则整批拒绝并指出 ID。还原原周/position/处置等允许字段，禁止写 done。批次新建任务改为voided（撤销新增），从补偿时刻起排除于池、执行/原定/路线分母及普通归档计数，保留 ID 和轨迹；撤销合并仅释放原来源。若无法无损恢复组序拒绝。追加补偿事件，更新 applied → undone 与回执；不得删除原调整或覆盖后续学习记录。拒绝、撤销均为终态，重做需新提案。

**身份取舍（所有者已确认决策 · 2026-12-08）。** 所有者在 [Phase 3 #34](https://github.com/Hikari-wz/Hikari-wz.github.io/issues/34#issuecomment-7509280980) 正式决定首版采用共用现有账户方案，不建立独立 Dot 委托账户。Dot 使用现有账户登录 `/desk/dot/` 读取已验证云端快照、生成结构化提案并保存为待审核状态；所有者在审核界面核对变更与负荷后显式批准或拒绝，仅在批准动作下于账户事务锁内执行业务变更。选择该方案是为了保持单用户静态工作台与低运维复杂度，支持跨设备查看与审核；其已知代价是同一认证会话在服务端拥有相同 RPC 权限，人工审核属于工作流约束而非服务端强制的人机权限分离。界面、文档与审计记录均不得声称已实现独立人工授权或独立身份认证，不得以隐藏按钮、客户端角色字段、“我是人类”开关或 User-Agent 伪装权限边界；提案与回执中的操作者统一记录服务端 `auth.uid()` 实际认证账户。主要备选方案为独立 Supabase Auth 委托用户加 `owner → delegate` 数据库映射与双身份 RLS，留待未来确需服务端硬隔离时另行审定。本轮不引入模型 API、MCP 或外部 Agent 平台，不共享 service role 或数据库管理员密钥；数据库迁移和发布仍需单独授权。

## 迁移、恢复及回退

先部署增量 schema 和兼容 RPC，再按账户启用。旧 Study PWA 可继续读原结构、写无 Prep 的学习记录。部署及回退按以下顺序隔离验证。

1. 先建立私表、白名单 handler 与受限 core，默认账户 v1。新代码先能读旧任务、导出旧队列，DB 已就绪才开放新入口。启用前备份云行、设备 outbox 与文件，先试恢复；登记无法盘点的旧设备。
2. 按账户锁原子写入 coverage 与基线。v1 handler 先认领已有相同成功回执（含切换前已提交但应答丢失的操作），否则启用后任何包含 prepTasks 的 v1 批次均整笔返回 SQLSTATE 22023 和“升级并导出待同步”；版本 CAS 仍用 40001。纯 Study 计时等非 Prep 批次照常提交。旧缓存页可能仍显示过时的任务选项，但不能破坏新状态。repository.synchronize 会把上述错误持久化为 conflict，保留完整 pending、原 UUID 及顺序，不得丢弃其中 session 或静默以新版本重放。被挡住的混合计时批次保持可导出，在升级客户端的数据中心核对云端回执/同 ID session、保留原计时表单和时长，以原 timer 版本预览恢复，显式略过失效勾选再保存一次；原队列处理依现有导出、确认、复读流程。测试缓存优先旧 PWA 与新页并存，含切换前已成功操作重试。
3. 浏览器云备份 schema=2 明分 businessRows、可选只读审计附件与版本信息；只将白名单 businessRows 经校验、预览、CAS 合并，接受 v1、legacy 与 outbox 作为来源，未知未来格式拒绝。客户端只读附件留在文件中，服务器拒绝任何上传的事件、覆盖段、提案、批准标记、回执及撤销权；界面仅离线展示来源说明。既有任务保护字段以云端为准，冲突明列；新导入只可建立合法业务状态，出处标为本次恢复观察，不能恢复 voided 身份或复活墓碑。版本/时刻由服务端分配，只为真实业务差异追加当前时刻 restore 事件，空导入不写。不得覆盖既有周结算或按上传时间倒填；无可信基线的旧周保持未知。完整历史只能由所有者从可信数据库备份（含操作回执）与单独 Storage 备份在隔离环境演练后恢复。
4. 上线后发现错误先关新增写命令/入口，保留最新版可读客户端、数据库策略、历史与回执。保持账户 v1 Prep 写栅栏，禁止降级已启用的校验或删除私表。回退 UI 可用最后兼容版本；必要时暂停 Prep 写入、导出队列并前向修复。灾难恢复、生产迁移、部署及合并均由所有者另行决定。Phase 0 仅回退此文档即可。

## Dot 每周操作与手册交接

周日用户时区 21:00 打开 /desk/dot/，核对账户、确认同步，选目标周并复制 JSON。按投入、预算、考试说明、已有资料与独立验收查看本周未完候选和历史池。注明未知依赖；优先保留核心与前置任务，可后移后续路线；重复训练可有依据地合并或归档，独立闭卷检查须有实际记录。按既定预算粘贴或导入一次跨课程 JSON，读完错误、调整原因、变更前后与未知负荷，保存云端待审单。仅向所有者汇报提案 ID、影响、估算与未决项；Dot 停在待审。所有者另设备复核后拒绝或批准。Dot 再读取已确认快照，逐项核对回执与任务 ID；冲突则刷新、重新分析并生成新单。

Phase 4 的 docs/DOT_WORKFLOW.md 面向使用网页者，配可访问的页面内完整文档链接；覆盖登录/同步、字段/单位、六种独立完整虚构 JSON、跨周综合例、权限、预算与证据原则、预览/待审/拒绝/批准、错误路径、冲突重拟、丢回执复查、撤销限制和上述周日步骤。不变更 Dot 平台周期配置。

## 风险登记与验证关口

|级别与触发|后果与控制|阶段 / 验证|所有者决定|
|---|---|---|---|
|P0 旧客户端/备份擦除新字段或事件|版本栅栏、基线、导出队列、禁旧写与覆库|1，旧页离线编辑后恢复网络，云行/历史无变化，可导出|生产切换需批准|
|P0 同账户被误称独立授权|明确同权，若需隔离先批准委托授权设计|3，两设备共账户和不同 uid 负例，直调 RPC|是|
|P0 外部输入写任意行/撤销覆盖学习记录|服务器白名单、权限隔离、版本与引用检查|3，尝试改 done/成绩、API 越权与撤销后完成项，整库对比|否|
|P1 晚同步或部分历史被标记真实周末|服务端事件边界、coverage 与来源|1，周日晚离线周一入账、多周闲置、旧备份|否|
|P1 不校验目标组/证据或遗漏回执|锁内读集含新增项、固定请求及原子回执|3，双设备插入、末项失败及应答丢失|否|
|P1 静态缓存或共享设备残留私人快照|按 uid 读取，切换立即清屏，避免 SW 缓存、签名链接|2/4，匿名/换号/后退与构建产物扫描|否|
|P2 全量历史使备份或快照过大|只记录有改变的任务；规模夹具测字节、耗时与导入上限|1/4，接近限制先验证分段导出或停用扩容|超限时决定容量工作|
|P2 源文无稳定 ID 且已改名|保留原指纹、人工勾选，拒绝猜测匹配|1，双次导入与墓碑夹具|否|
|P3 Markdown 摘要的额外维护|优先摘要与 JSON 共用 DTO|2，字段一致性断言|否|

## 实施顺序与可执行验收

每阶段一项独立 PR，注明“实施 · 工具名”、Refs/Closes、提交 SHA、回退及未验项。高风险 SQL 可在同一 Issue 内按“兼容读者 → 协议/测试 → 开放入口”分 PR，不提前启用半成品。所有者合并前由另一模型独立审查 SQL、恢复及差异范围。

|实施单 / 前置|夹具、动作与必须观察到的结果|
|---|---|
|[Phase 1 #32](https://github.com/Hikari-wz/Hikari-wz.github.io/issues/32) / 方案批准|固定时钟周日/周一边界、跨月跨年、DST、时区切换、跨学期、考试后及跳过三周。验证池动态无副本，本周分母只含安排项，原定/补学/整体分开。周一后补做或归档不改已结束周；已合并计零完成。旧手工与 Markdown（显式/生成键）经改期、改标题、重复导入及 tombstone 保留 ID/done。验证所有入口产生事件。旧备份、文件、outbox、新旧 reader/writer 做矩阵与恢复演练。|
|[Phase 2 #33](https://github.com/Hikari-wz/Hikari-wz.github.io/issues/33) / #32|合成两课一周预算、零预算与缺预算，独立/有提示成果各一、未知考试及缺估时。对照现有各中心数值、周/学期/课程/任务 ID；复制和下载解析为同一 DTO；失败/离线不能标已同步。匿名、B 账户、退出及静态包无 A 数据；四卡不移位。|
|[Phase 3 #34](https://github.com/Hikari-wz/Hikari-wz.github.io/issues/34) / #32、#33、审核边界确认|服务端表驱动验证六命令及字段白名单、无效 ID/日期/学期/循环合并/已完成。双浏览器保存待审另端读取；未批准前任务字节相同；末项无效行与回执均不落库；周日晚完成后旧案拒绝，无关计时不致废案。并发二案只能一案动同一任务，刷新/断网重试同内容至多一次，异文同 ID 拒绝。预览/落库逐字段相等。正常撤销留痕，有后续完成、引用或改序则拒绝整批。|
|[Phase 4 #35](https://github.com/Hikari-wz/Hikari-wz.github.io/issues/35) / #32–34|隔离环境两设备模拟周日取数→粘贴/文件→预览→保存→所有者审核→复读→撤销，覆盖失败与冲突重拟。桌面/平板/320px 手机、显式浅深/跟随系统、键盘、焦点返回、长文本与默认折叠。留脱敏截图、日志、实际版本；另由 Dot 云电脑在测试账户复走并记录结果，未实测留待验。|

### 专项验证分工

- Phase 1 用 PGlite 与扩展的 supabase/tests/rls_rollback.sql 覆盖 anon、authenticated、异账户、私有 core/handler、普通/恢复/混合入口的权限与不变量。尝试改原周、删任务、循环合并、写终态完成、伪造历史与时区，逐项断言 SQLSTATE、零业务/账本差异。用旧版真实 materialize、repository 与缓存壳验证读取、纯计时、被拦混合队列、导出及升级恢复。Study/Academic/Prep/Data 各页结算时，终态不可选，已选后被归档仍恰存一次 session，有效勾选有一条事件。
- Phase 1/3 在临时真实 PostgreSQL 或隔离 Supabase 上建立两个独立物理连接，同一合成账户。A 持有账户锁并停在提交前，B 发起同任务竞争；用等待屏障确认 B 等锁，再释放 A。分别验证普通完成对提案、二案竞争、同 ID 重试和最后一项失败；比较任务版本、事件、session、提案和回执行数，B 只能得到约定冲突或同一回执。记录后端 PID、提交顺序与断言，销毁测试库。PGlite 负责逻辑与权限负例，单连接测试不能证明锁竞争。
- Phase 2/3 固定服务端时钟跨周，客户端分别快慢 10 分钟；周日 21:00 规划、周一 08:00 无改动可批准，周日 22:00 完成一项则精确冲突；周日 21:30 提早移出两项，次日历史仍为 3/5。测试旧 snapshotId 在刷新、导入、异账户和过期时不会换成最新版本。create→apply→undo 后比较生效时各分母和普通归档数、审计 ID、此前已结束周；伪造 JSON 附件、重复位置混合终态、已完成行保护和手工整理后重试均需断言。
- Phase 4 在 CI 日志确认 .github/workflows/pages.yml → npm run test:desk → scripts/test-desk-browser.mjs → await testPrepBrowser(...) 实际执行新夹具。基线已存在此调用，保留单一入口；Phase 1 起将隔离库双连接测试纳入 CI，Phase 3 增加提案竞争用例；与浏览器模拟分别报告。用真实 Dot 测试设备验收另记。

后续运行 npm run check、npm run build、python3 scripts/verify.py、npm run test:content、npm run test:browser、npm run test:study、npm run test:academic、npm run test:desk、npm audit。记录环境、SHA、结果和未验项。本轮仅核对源码、设计与 GitHub 交接，以上为实施验收条件。
