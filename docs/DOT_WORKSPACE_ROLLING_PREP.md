# Dot 协作入口与滚动备考计划

2026-12-07 · 方案 · Codex · Phase 0 待独立审查。所有者确认后，各阶段按本文契约交付。总跟踪 [#31](https://github.com/Hikari-wz/Hikari-wz.github.io/issues/31)。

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
|supabase/migrations/20261127031430*、20261127031618*、20261128110000*|desk_entities 主键 user_id/kind/id，行版本、ordinal、deleted；表 RLS、只读授权，公开 invoker 包装私有 definer。desk_commit 在 auth.uid() 账户事务锁内按 expected 写行、检查引用、记录 desk_operations。重复 UUID+相同 changes 返回当前快照，不同内容报错。末次迁移扩展 Prep 校验及私有 Storage。服务端现有校验不能充当六种规划命令的业务校验。|
|src/features/desk/{data-app,migration}.ts、study/storage.ts、prep/materials.ts|云备份 v1/schema1 为含墓碑的行和 SHA-256；outbox v1 为按账户缓存/待同步，不直接重放。legacy raw/Study 备份经 importBackup；64 MiB 文件限制。mergePreview 按键和选择做合并，repository.merge 再比对预览基线；云端禁止整库覆盖。文件本体单独保存，恢复元数据受 fileMergeBlocked 限制。|
|src/pages/desk.astro、src/features/desk/{client,ui}.ts、docs/DESIGN_SYSTEM.md|cloudMode 控制四卡与数据入口，owner() 检查 session，数据归属由数据库 auth.uid() 保证。保留待办卡本身的授权规则。共用 workbench.css 登录/同步组件、主题 tokens 和现有键盘交互。|
|scripts/test-{desk,prep-import,prep-browser,academic,study}*、supabase/tests/rls_rollback.sql|已有实体/导入、浏览器、权限与恢复测试入口。package.json 的 test:desk 包含导入单测与 Desk 浏览器；新增断言须接入实际运行器。隔离库 SQL 与浏览器模拟各自提供不同证据。|

**推断与局限。** 直接把 Dot 导出的 DeskData 交给 update 会让过期意图绑定到最新版本；仅比较全库摘要又会因无关计时失败。旧 reader 会拒绝新增 kind，不能声称所有缓存客户端都能继续使用。现有业务备份没有操作回执；校验和能发现文件损坏，不能证明文件作者或历史真实性。

## Phase 1 · 任务、周界与历史

保留 prepTasks 实体与 ID，week 始终为当前执行周；新增 originalWeek（创建后不可改）、disposition（缺省 active，可为 archived/merged）、reason（两种终态必填）、mergedInto（仅 merged 必填）、estimateMinutes（可缺，正整数，显示为估算）。旧记录第一次观察以当时 week 作为基线，另存 originBasis=observed；新增有来源计划者取 created。历史搬动过的旧任务原周未知，界面注明“首次观察周”。done 继续作为完成位。active+done 为完成，active+未完成可执行，终态强制 done=false。禁止组合矛盾字段。原有标题/说明/标识长度与日期校验继续有效。新建 position 使用目标组尾部，稳定次序为 position,id。

- 池条件为选定 termId/courseId、active、!done 且 week < 当前民用周一。与查看周或提案 targetWeek 分离；无复制、每周迁移或定时器。跨学期保留在原学期筛选，考试结束留待判断，禁止自动归档。新安排限当前可用校内课程、未归档学期，目标周和学期有日期交集。考试后调整提示核对理由，跨学期安排拒绝。历史课程可查、可说明归档。
- 结转/延期均更新 week，前者来自未完成的过去执行周，按计划生成时的源周与 asOf 分类并在预览显示生效日。周日 21:00 另列本周未完成候选，周一前不算欠账。未批准前仍可勾选；已批准移动即改变执行周，显示原周与记录。禁止把计划标签改写为已完成。
- 合并限同课程同学期不同活动未完成任务；来源成为终态，目标保留 ID 与完成位，不累加估时，不复制内容。拒绝环、终态目标及再次处置有活跃来源指向的目标（撤销先解关联）。归档保留原因和来源。调整 UI 代替常规删除；新增、编辑、导入、手工勾选/取消、排序、恢复和批量命令都须走同一历史捕获层。Dot 禁止切换 done 或编辑/移动已完成项。
- 导入继续使用原 ID 算法和墓碑；已移动、合并、归档或完成的行仍参与查重。缺 ID 的回退同时比对首次导入的周与规范化标题（在基线/首次导入记录保留）及现行指纹；预览与写时共用一个判断。改动源文造成无法识别的条目列为人工勾选，禁止猜测覆盖。保留课程全局说明及导入时原有 done。

**历史账本。** 推荐服务端在同一提交事务内生成不可变 prepEvents 行，键为命令 UUID+任务 ID，每项存账户内任务 ID、before/after（含完成、来源、周与位置）、动作/原因、关联 proposalId 或 null、服务端 acceptedAt、排序序号与当时有效时区。修改相关设置时记录时区生效边界。启用时在账户锁内记录 coverageStart、时区与当前任务基线。以后从完整基线按服务器认可顺序取截止下一周起点前的最后状态；空闲多周照样可重算，不需在线关周。服务器锁内分配时间/顺序，避免事务开始时间早于前笔；时间相等按顺序。离线周日勾选周一才获确认，记为周一确认，可另示本机报告时间，不能倒写云端周末。时区变化保留已结束周原边界；当前周采用开周时区，下一周使用最新配置，边界从上一结算终点连续衔接。以 study/time 为日期语义基准，用 DST、时区变更夹具校准服务端。多周未访问、无变化用最后有效状态结转计算。周日晚绝不调用提前关周选项。旧周覆盖不完整仅显示“按当前记录统计，周末状态未知”，启用所在周注明部分覆盖；恢复来源若缺事件同样标记断点。

|指标|按同一截止点计算；进行中显示截至时刻|
|---|---|
|原定|分母为已创建且 originalWeek=W 的任务（含后来移出/处置），分子为截止时已完成的这些 ID。观察来源单列。|
|已安排补学|执行周 W 且 originalWeek<W 的活动项，其中完成数/总数；标明原周。|
|全部执行|截止时 week=W 的活动项，其中完成数/总数；含提前安排的未来原周任务，按 ID 去重。未安排的池不入分母。|
|整体路线|课程全路线已完成/全部已建任务，列出归档、合并各数，避免移除分母抬高完成率。|
|待补学与处置|按池条件计数，归档、合并分别计数；分母为零显示无任务。|

历史查询只读；晚完成、晚新增、撤销、补录均产生新事件。选择事件重放（中等开发及存储成本）胜于每次访问覆盖周快照（访问间写入时刻不明），暂不增加物化周表。事件增量随真实 Prep 修改增长，测量全量快照与 64 MiB 备份上限，接近限制时停止扩大批次并先交付可验证的分页备份方案。

## Phase 2 · 单次访问读取

在 /desk/dot/ 使用现有工作台壳；cloud 模式数据中心旁加“Dot 协作入口 / Dot Workspace”，说明“集中读取学习状态、制定滚动备考计划并管理计划调整”。原四卡不动。local 构建隐藏入口并显示云模式要求。优先本周清单与路线，其后为本周已安排补学（原周标签）、默认闭合的待补学池（数量、调整历史、改期/合并/归档）。按任务显示状态文字；不用红色逾期警告。沿用 workbench.css、规则线、主题和焦点。

Dot 页三个 h2 为学习快照、计划调整、操作历史。语义表头、label、details、button、textarea、aria-live 与稳定 data-action/data-task-id；文本摘要与 JSON 取同一 DTO，复制失败保留可选全文，下载 UTF-8 JSON。Phase 2 后两区仅说明开放阶段。Phase 3 提供粘贴、文件、逐条错误路径、预览、保存、拒绝、所有者批准、重新读取验证、撤销预览。加载/未登录/首次失败/离线缓存/待同步/冲突/已确认分态；登出或切换用户清除 DOM、内存、异步响应与下载 URL。静态 HTML 仅有壳；不得预渲染私人字段，日志、截图及测试全用合成数据，排除私人页面数据的 SW/HTTP 持久响应缓存。

**读取契约 v1**（字段名为实现契约，日期为 ISO 民用日，时刻为 UTC ISO，分钟整数，比例 0..1）。在 Repository 新增一次锁内 verifiedRead，返回同一 desk_snapshot 的实体版本与 materialize 后数据、验证时刻、sync。禁止分两次 read 与 pendingBackup 拼接。同步状态须显式返回，不能凭无 pending 推断最近拉取成功。缓存可标记只读；新建提案、审核和验证均要求在线最新已确认视图。

|顶层字段|内容与来源|
|---|---|
|schemaVersion, generatedAt, timezone, currentWeek, targetWeek, termId|固定 1；由 settings 时区及 localClock/monday 计算；targetWeek 默认下一周，可显式选择；保留当前和规划目标的区别。|
|sync, revision|state、confirmedAt、pendingCount；revision 含协议代数、覆盖起点和被引用实体 kind/id/version 索引，缺行显式 null。各受影响周组按有序 ID+版本建成员清单以检测新增。|
|study.weeks[]|week、phase、available/reserve/allocatable、三轨目标/实际、remainingAvailable、校内 remaining、各 subjectId 实际分钟与实际占比、历史投入及目标差。复用已保存 WeeklyPlan、targetsOf、summarize、weeklyAllocation，不将全部空余时间算作校内，也不把运行中计时算作已记录。|
|academic|当前学期、课程稳定 ID/标签/目标权重、阶段、scheduleOf 的日期/确定性/准备说明、Result 的范围/条件/尝试/得分与满分、已有周报及反馈。独立验收须有实际 condition=independent 且匹配成绩类型，保留原量纲和日期。|
|prep|任务 ID、课程/学期、原周及依据、执行周、position、done、处置、估时，历史/本周/未来及周日候选引用同一任务表；池 ID、统计截止与覆盖、调整事件及来源关系。资料仅列名称、类型、ID、可授权打开的 Prep 页面定位（由资料 UI 按用户鉴权打开），不导出短期签名、对象内容或令牌。|
|missing[]|每项为 path、reason，如 noSavedPlan、notRecorded、partialHistory。未知数值为 null；已知空集合为 []。知识依赖、考频、耗时或验收无记录时明示缺失。任务完成率只表示任务进度。|

## Phase 3 · 输入、预览与审核

strict JSON v1；对象逐层拒绝额外字段，拒绝重复键、超长文本/文件、非整数估时和无效日期。UTF-8 输入上限 256 KiB、1–100 项，先查大小后解析。信封必含 schemaVersion=1、proposalId(UUID)、termId、targetWeek、summary(1–500)、base（从已确认快照复制的相关依赖版本、组成员与当前周/规划时区）、operations 数组。每项 action 与 reason(1–500) 必填，其余只允许下表。禁止用户提供 actor、approved、done、patch、预算或任意实体 changes。

|action|其余输入|约束与结果|
|---|---|---|
|reschedule|taskId,targetWeek|不同周，检查目标周/课程，移动至组尾；区分结转与延期。|
|create|taskId,courseId,week,title，选填 notes,estimateMinutes|输入新 UUID；必须从未存在（含墓碑）；默认未完成、active、空说明。|
|edit|taskId,fields|仅 title、notes、estimateMinutes，至少一项；null 仅用于清空估时。|
|merge|taskId,targetTaskId|两个 ID 均有 expected，依前述同课程、不成环规则。|
|archive|taskId|记录 reason，保留任务。|
|reorder|courseId,week,taskIds|精确排列此组可规划未完成项，一个 ID 一次。不触碰已完成项的 position；按可用排序槽重排，遇重复位置导致无法精确排序则拒绝并提示人工整理。|

标题 1–200、说明 ≤10000，估时 1–10080 分钟。先按数组顺序模拟，组顺序以模拟中间状态为准；同任务多次实质编辑拒绝，reorder 可引用本批新建/移动项。相同输入产出确定的 ID、位置及终态。纯校验器输出逐项 before/after、课程周次、原因、组顺序、风险、未知项及预算对照。保存时冻结规范化请求、相关读集、预览和预算依据；服务器重新生成并核对规范化业务结果，差异拒绝。展示已保存版本供审核；任何修改生成新 ID 重新审核。时间戳和服务器回执不参与预览相等性。

负荷按受影响课程/周汇总改前改后“已估分钟 + 未估项数”，与已保存的校内预算及学科分配比对；未来周无预算或任一项缺估时标记可行性未验证，完整但超额显示差值与需重新取舍项。估时只是计划值；预览不能保证其他学习占用为零。操作不写 plans，审核显式看见超额及未知。

### 数据库与 Repository 边界

采用版本化 SQL 迁移，在 desk_entities 加 prepEvents、prepProposals 与单例 prepCoverage 等受保护 kind，沿用账户锁、entity version、事务及回执；对应扩展 kinds、flatten、materialize、验证、导入合并和备份。历史/提案不可经通用 diff 创建、覆盖或 tombstone。新增 Desk Repository 命令（save/reject/apply/undo），由窄 public invoker 调用 desk_private 处理器；抽取现有 desk_commit 锁内 CAS/引用/回执逻辑为共同私有内核，普通业务继续原入口。客户端无直接写表权限；新命令只接收规划协议或已存提案 ID 与版本，不接收调用者提供的任意行。私有内核撤销 authenticated/public 直接 execute，包装器所需权限仅给安全检查完整的入口。防止以旧通用 RPC 写 protected kind 或伪造审计。普通 Prep 作者操作产生服务器派生事件；备份恢复使用专门受限导入语义。不要复用 Academic 的权重 Proposal、用 localStorage 保存待审单、另建 HTTP 服务或增加可任意写表的 API。

1. **保存。** 客户端解析、服务端在 auth.uid() 锁内装载最新实体，重算完整必需读集（客户端不能省略），校验版本、成员、时区/日期及六种操作，建立 pending 提案。相同账户+proposalId+相同规范请求返回原记录；异文同 ID 拒绝。此步正式任务无差异。拒绝只允许 pending → rejected，保存理由、服务器时间与 uid。
2. **批准应用。** pending → applied 与所有任务改动、事件及回执同一事务，一处失败全回滚。锁内重新核对 pending 行版本、计划/课程、来源和目标任务、merge 反向引用、组成员（含并发插入）、命令资格与已保存的 before/after。计算与批准预览有任何差异，返回对应路径和“刷新并新建提案”；原单仍可查/拒绝，可显示派生 stale。过周重审，不能凭过期当前周继续结转。无单独“先批准后写任务”的窗口。
3. **冲突粒度。** 必验源/目标周任务集合与版本、引用学期与校内课程、相关周预算行（含原来缺失）、影响计划的考试安排/成绩等证据集与当前阶段/目标权重输入。以同一快照生成服务端能重算的范围选择器（term、课程 ID、周列表），对排程及相关成绩的增删也比较集合。显式引用的复盘或学习记录纳入读集。未引用的计时/会话只作截至某时的观察，刷新审核页显示当前投入与原观察差异；影响可用负荷结论时要求重新预览。禁止使用全库散列或把新拉到的 version 替换旧 expected。初版允许同一 term 配置聚合上的保守冲突，后续按误报证据再细化。
4. **同步。** 新命令在线发起；先在按 uid 的 IndexedDB 保留命令 UUID、类型、不可变请求与“待查询结果”。不把未确认批准投影为已执行。超时或刷新按原 ID 查回执/提案，身份一致且请求相同才可安全重试；不以生成新 ID 重发。已有 outbox 先同步，有 conflict 先去数据中心导出后处理。返回时区分“服务器已提交，复读失败”和“提交结果未知”；以已确认行版本、事件与状态复读验证，不拿重试返回的全库快照冒充当时结果。保存/拒绝/应用/撤销各自独立 operation UUID，服务器保存请求类型和规范内容，跨设备重复批准最多一笔 mutation。若已有后续编辑，用回执证明原提交，另列当前差异。
5. **历史。** 提案记录 createdAt、decisionAt、executedAt、uid、显示用 channel、summary、reasons、before/after、相关 ID、postVersions、操作回执。来源仅证明登录账户与命令入口；浏览器标签不能证明操作者本人。页面同时展示本机请求投递状态和云端事实。保存/决定可更新提案状态，已冻结内容与执行事件只追加。
6. **撤销。** 仅最近一次实际应用且尚未撤销的批次；锁内要求与保存的 after 版本、相关组成员、反向引用均相符，逐项逆序预演，显示将恢复哪些字段。任何已完成、被再次编辑、重排或新关联项造成冲突则整批拒绝并指出 ID。还原原周/position/处置等允许字段，禁止写 done。批次新建任务改为“撤销新增”的归档行，保留 ID 和轨迹；撤销合并仅释放原来源。若无法无损恢复组序拒绝。追加补偿事件，更新 applied → undone 与回执；不得删除原调整或覆盖后续学习记录。拒绝、撤销均为终态，重做需新提案。

**身份取舍（所有者决策）。** 推荐首版共用现有账户，Dot 文档规定止于保存及汇报，批准按钮置于明确的所有者审核详情。成本低、可跨设备，但相同 session 权能可调用相同 RPC；即使页面隐藏按钮也做不到独立人工授权。如果这属于安全硬约束，Phase 3 前改用独立 Supabase Auth 用户和显式 owner→delegate 映射，在数据库只允许委托账户读取授权范围及提交提案，拒绝其普通 desk_commit、批准、恢复与撤销操作；所有者独享修改目标账户数据的授权。需增加授权/撤销、双身份 RLS、缓存分区与跨账户越权测试，不能仅增加前端角色位。本轮不授予权限，不共享 service role 或数据库管理员密钥。数据库迁移和发布需另外授权。

## 迁移、恢复及回退

推荐增量 schema 与协议版本栅栏，代价是旧在线客户端到切换时须刷新；双写两套模型容易产生不同的历史与队列。避免全量原地重写任务。按下列顺序隔离验证：

1. 只增加私有 helper、允许的新 kind/新 RPC 与按账户 capability；默认 v1。先发布能读 v1/v2、导出两种队列及理解受保护行的客户端；检查 SW 更新、老标签及本机未确认请求。未启用前无 v2 行。owner 启用前导出云行、各设备 outbox、文件本体，验证哈希并试恢复；离线设备未知则记录风险。
2. v2 client 通过版本协商调用带 generation 的提交。启用在账户事务锁内写基线、coverage 与最低 writer 代数。启用后旧提交在写前明确报“升级并导出待同步”，含旧客户端 restore/普通写入口；旧队列不静默翻译新 expected。保留读取/导出旧缓存的恢复路径。未知 kind 的旧代码原本会拒绝快照，不能指望旧页继续正常使用。先在隔离库证明旧/新互操作和失败不污染行，再允许所有者选择生产切换时机。
3. 扩展云备份 schema=2，纳入所有新 kind、代数、审计覆盖及状态；命令待核对记录有独立版本的 outbox 导出。接受 v1、legacy、v1 outbox 为来源，缺字段在读取层默认，未知未来 schema 拒绝且保留文件。mergePreview 对相同 ID 保留现状或明确冲突，完整校验关联和合并目标；旧来源不得降级受保护状态、删审计或复活墓碑。备份不是批准书：导入提案/事件仅作带来源的只读历史副本，禁止恢复可执行 pending、幂等收据或可撤销权。导入的正式任务变化须经恢复预览，以当前服务端接受时间追加恢复事件；跨库历史注明“备份来源，未在本库验证”，恢复后从新基线开始官方结算，保留既有本库真实历史。需要灾难级等价恢复时须用所有者控制的可信数据库备份（含回执、权限与 Storage 单独恢复），先隔离演练，不能从浏览器 JSON 推断。
4. 上线后发现错误先关新增写命令/入口，保留最新版可读客户端、数据库策略、历史与回执。旧客户端不能理解新 kind，禁止直接回滚到 v1 写者或删除新列/实体。回退 UI 可用最后兼容版本；必要时暂停 Prep 写入、导出队列并前向修复。灾难恢复、生产迁移、部署及合并均由所有者另行决定。Phase 0 仅回退此文档即可。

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

后续执行 npm run check、npm run build、python3 scripts/verify.py、npm run test:content、npm run test:browser、npm run test:study、npm run test:academic、npm run test:desk、npm audit；将 Prep/Dot 单测和浏览器用例接入 npm 脚本。隔离 PostgreSQL/Supabase 验证真实事务、RLS、Storage 与并发，模拟数据库不替代权限验收。记录环境、SHA、每项结果和缺失原因。Phase 0 只检查设计文档、链接、基线与差异，不据此认定业务测试或真实 Dot 验收通过。
