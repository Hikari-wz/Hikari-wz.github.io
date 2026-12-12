# Dot Workspace 操作手册、实机验收与迁移指南

2026-12-08 · 适用页面：`/desk/dot/` · 设计依据：[DOT_WORKSPACE_ROLLING_PREP.md](DOT_WORKSPACE_ROLLING_PREP.md) · 总跟踪：[#31](https://github.com/Hikari-wz/Hikari-wz.github.io/issues/31) · 阶段交付：[#35](https://github.com/Hikari-wz/Hikari-wz.github.io/issues/35)

本手册面向在 `/desk/dot/` 协作规划的学习者（所有者）与 Dot，说明从读取已验证快照到起草提案、人工审核、批准、拒绝、安全撤销及异常恢复的完整流程，同时提供隔离测试验收步骤、自由文本脱敏边界以及正式迁移与安全回退操作清单。本方案沿用静态工作台与 Supabase RPC，**不引入模型 API、MCP、定时调度或通用 Agent 平台**，也不变更 Dot 平台自身周期配置。

### 文件协作快线（2026-12-11）

请本人登录。选择学期和目标周，点击「开始规划」。检查原快照中的个人信息，确认可分享后点击「下载 Dot 规划包」。它是一个紧凑 JSON 文件，含未删减的快照 DTO、数量清单、六类操作说明和预填的提案模板。**只交付检查过的文件，不交付所有者会话。** 规划包仍含备注、成绩和私人时间安排，脱敏不能识别所有敏感信息。

请 Dot 先报告观察时间、课程和任务条数、目标周及缺失信息，再只返回填好的 proposalTemplate 对象。无需调整或无法完整读取时只说明原因。本人在「导入提案」处选择返回的 JSON 文件，预览、保存。另一设备可点「审核与撤销」再读取云端提案。保存不会改变任务。若页面提示「预览数据不完整」，请重新读取，仍不完整时可拒绝待审提案并重新规划。若摘要、任一操作的理由、新增或编辑涉及的标题或备注（含被替换的旧值）含省略内容或字面占位符，页面仅供预览，不能保存或批准。已存历史提案仍可拒绝。请本人在备考中心核对原文，处理后重新规划。依次应用第 7.2 节第 8、9 项迁移后，服务端也会拒绝此类保存和批准，旧客户端与直接 RPC 受同一限制。

刷新后如需同一快照，切回「查看原规划快照」。再次下载将生成新的 proposalId，丢回执时请使用原命令恢复。页面重载后只保留绑定标识，原文件须自行保管。旧版复制和下载 JSON 仍返回原 DTO。规划包不能直接作为提案导入。本功能不代表 Dot 已验证能接收文件，也不会自动上传、调用模型或安排周期任务。

---

## 1. 角色、权限边界与同步前提

### 1.1 共用账户与审核约束（已确认决策）

- **分工**：网站保存事实并校验执行；推荐由 Dot 离线分析快照，本人导入并保存**待审核提案**。真实账户和测试账户均由本人操作。所有者在审核区核对差异与负荷后显式**批准**或**拒绝**。
- **权限边界**：首版采用共用现有登录账户方案（所有者已于 2026-12-08 在 [#34](https://github.com/Hikari-wz/Hikari-wz.github.io/issues/34#issuecomment-7509280980) 确认）。同一认证会话在服务端拥有同等 RPC 权限，**人工审核属于工作流约束，而非服务端强制的人机权限分离**。提案与回执中的操作者统一记录服务端 `auth.uid()`，不声称已实现独立人工身份认证。
- **不可越权字段**：提案仅允许白名单动作，服务端始终拒绝修改 `done`、学习记录、周预算、考试成绩或注入 `actor` / `approved` / `patch` 字段。

### 1.2 登录与同步状态检查

打开 `/desk/dot/`（仅云端模式可用；本地模式隐藏入口）后，先查看页面顶部状态条与「学习快照」状态文字：

| 页面状态 | 含义 | 可执行操作 |
| --- | --- | --- |
| `已验证云端数据` | 本机待同步队列已排空，快照来自账户事务锁内的云端统一时钟 | 可点击「开始规划」固定基线、复制/下载 JSON、预览并保存提案 |
| `有待同步修改 · 未验证` / `同步冲突 · 未验证` | 本机存在未上云或冲突的离线写入，当前仅为本地参考数据（`sync.confirmedAt = null`） | **禁止**基于此数据规划；先前往 `/desk/data/` 同步或导出处理队列，再回 `/desk/dot/` 刷新 |
| `云端读取失败` | 网络异常或服务不可达，仅保留旧参考视图 | 点击「重试读取」，勿将旧视图当作已确认基线 |
| `当前数据库或账户尚未支持 Dot 快照` | 账户尚未启用 Rolling Prep 协议或数据库未完成迁移 | 仅可查看静态说明，等待所有者按第 7 节完成迁移与启用 |
| `提案写入已暂停，可读取操作历史` | 管理员已关闭 `dot_writes_enabled` 或 `writes_enabled` | 可读取快照与历史提案，禁止新建、批准、拒绝或撤销 |

> 切换账户或点击「退出登录」会立即清空页面 DOM、内存中的基线、未完成异步响应与临时下载链接。

---

## 2. 快照字段、单位与规划原则

### 2.1 顶层结构与单位

页面文本摘要与快照 JSON 来自同一 DTO（`schemaVersion: 1`）：

- **日期与时钟**：所有日期为 ISO 民用日（`YYYY-MM-DD`，周次始终为该周周一）；所有时刻为 UTC ISO；`generatedAt`、`sync.confirmedAt`、`currentWeek` 共用服务端锁内统一时钟，不依赖本机时间。
- **预算与比例**：时间单位统一为**分钟**；比例区间为 `0..1`；未知数值为 `null`，已知空集合为 `[]`。三轨顺序固定为 `[校内, 自主, 项目]`。
- **`revision`**：`snapshotId` 为点击「开始规划」后生成的只读规划基线 UUID（7 天有效，单账户最多 50 条活跃基线）；未绑定时为 `null`。刷新当前快照**不会**替换已绑定的原 `snapshotId`。
- **`study.weeks[]`**：覆盖含历史与目标周在内的窗口，提供 `phase`、`available`、`reserve`、`allocatable`、`targets`、`actual`、`remainingAvailable`、`schoolRemaining` 及分学科实际分钟/占比/目标权重/投入差。
  - **严格约束**：未保存周预算时相关字段为 `null`；**不把全部空余时间算作校内预算**，也**不把运行中的计时器算作已记录学习分钟**。
- **`academic`**：当前学期、课程（`subjectId`、`label`、`targetWeight`）、考试安排 `schedule`（含 `day`、`certainty`、`prepare`）、学业成果 `results`（含 `condition`、`metric`、`value`/`total` 及派生布尔 `independent`）、复盘 `reviews` 与周反馈 `feedback`。
  - **独立验收标准**：仅当 `condition === "independent"`、`value !== null` 且 `metric` 为 `score` / `coverage` / `independent` 时，`independent` 才为 `true`。有提示练习不构成独立掌握证据。
- **`prep`**：当前学期全部任务（含 `id`、`originalWeek`、`originBasis`、`week`、`position`、`done`、`disposition`、`estimateMinutes`、`sourceKey`）、`currentTaskIds`、`scheduledBacklogIds`、`backlogIds`（动态待补学池：`active && !done && week < currentWeek`）、`futureTaskIds`、`sundayCandidateIds`（周日 21:00 后列出本周未完成候选）、`coverage`、`execution`（最近四周按周/课程的执行统计：`total`/`done`/`moved`/`archived`/`merged`）、`adjustments`、`historyUpper` 与 `materials`（仅含可授权打开的 Prep 相对路径，不含签名 URL 或文件本体）。
- **`missing[]`**：显式列出缺失项（如 `noSavedPlan`、`noRecordedMinutes`、`notRecorded`、`partialHistory`、`notVerified`）。知识依赖（`prep.knowledgeDependencies`）与考频（`academic.examFrequency`）无记录时必在 `missing[]` 中标明。

### 2.2 规划与取舍原则

1. **保留原基线 ID**：生成的提案必须绑定开始规划时取得的 `snapshotId`，不得私自替换为刷新后的新 ID。
2. **如实标注未知**：未来周无预算或任一受影响任务缺少 `estimateMinutes` 时，系统会标注负荷可行性未验证；若完整估时超出课程/校内剩余预算，预览会列出超额分钟与 `tradeoffTaskIds`，审核时必须显式取舍。
3. **不把任务完成率等同于掌握度**：任务进度只表示清单推进；独立闭卷检验必须以 `academic.results` 中的 `independent: true` 记录为依据。
4. **核心前置优先**：优先保留核心概念与前置依赖任务，将后续拓展顺延；重复训练可在写明理由后合并（`merge`）或归档（`archive`），不得把计划标签改写为已完成。

---

## 3. 周日 21:00 端到端协作流程

### 3.1 步骤总览

1. **读取并固定基线（所有者）**
   - 周日用户时区 21:00 后打开 `/desk/dot/`，确认登录账户与状态为「已验证云端数据」。
   - 选择目标学期与「目标周（周一）」（默认下一周），点击**「开始规划」**固定 `snapshotId`。
   - **人工核查导出文本**（见第 5 节脱敏边界与人工检查清单）后，优先点击**「下载 Dot 规划包」**。如需纯快照，可改用复制或下载 JSON。若浏览器拒绝剪贴板写入，页面会自动全选文本框供手动复制。
   - 若需翻阅更早事件，展开「历史明细」按固定 `historyUpper` 分页读取或点击下载完整历史。
2. **分析并起草提案（Dot）**
   - 按 `study.weeks`、`academic`、`prep` 与 `missing[]` 评估本周未完成候选（`sundayCandidateIds`）与待补学池（`backlogIds`）。
   - 使用文件中的 `proposalTemplate` 生成严格 JSON v1 提案。若只收到快照，请所有者提供页面上的原快照模板，不要沿用上一轮的提案标识。
   - 将返回的提案交给本人，由本人粘贴到「提案 JSON」文本框，或通过「导入 UTF-8 JSON（最多 256 KiB）」选择本地文件。
3. **预览并保存待审（所有者）**
   - 点击**「预览计划调整」**。若格式或字段不合法，页面会输出逐条 `path · message` 错误路径；若与云端读集冲突，会输出冲突字段。
   - 核对预览中的受影响项数、逐项变更前后、结转/延期标签、组内顺序、各周/各课估时与预算对照、风险与未知项。
   - 点击**「保存为云端待审核提案」**，确认状态提示 `已核对云端回执 <operationId> · 待审核`。
   - **保存不会修改任务。** 请本人保留提案标识和回执，Dot 无需登录查看待审结果。
4. **人工审核：批准或拒绝（所有者，可跨设备）**
   - 所有者在另一设备或当前浏览器打开 `/desk/dot/`，点击**「读取云端提案」**，打开对应的「待审核」提案。
   - 核对原观察时间、是否出现「已跨周复核」（如周日 21:00 生成、周一 08:00 批准）、当前投入与审计记录中的 `liveRecordedSchoolMinutes` 变化以及预览细节。
   - **批准**：确认无冲突且接受负荷取舍后，点击**「批准并执行整批调整」**并二次确认。数据库在同一账户事务锁内将提案置为 `applied` 并原子写入全部任务、事件与回执；任一项失败整批回滚。
   - **拒绝**：填写「拒绝理由」（必填，1–500 字），点击**「拒绝提案」**。提案进入终态 `rejected`，任务表无任何改动。
5. **复读核验（所有者）**
   - 批准或拒绝后，由本人刷新快照，重新打开提案详情，核对回执、提案状态和相关任务的标识、周次及版本。需要继续分析时，只向 Dot 提供本人检查过的新文件或必要结果。

### 3.2 冲突重拟（Stale Proposal）

若在绑定 `snapshotId` 之后、批准之前，受影响任务、目标组、相关预算或证据发生变化（例如周日 22:00 手工完成了某项任务）：

1. 打开提案详情时，页面会提示**「规划依据已改变，请刷新并新建提案」**并展开「冲突字段」，同时隐藏「批准并执行」按钮（仍可查看或拒绝旧提案）。
2. 若冲突原因为组内存在历史重复排序位置（`duplicate position`），先前往 `/desk/academic/prep/` 点击**「整理本周排序」**并确认保存。
3. 回到 `/desk/dot/` 点击**「开始新规划」**生成新的 `snapshotId`，基于新快照重新分析并生成新的 `proposalId` 提案，重新预览、保存与审核。
4. **跨周特殊说明**：周日 21:00 基于第 W 周生成的提案，若在周一 08:00（第 W+1 周）审核且读集与业务资格均未实质变化，系统允许直接批准并标注「已跨周复核」；但若提案目标周或 `create`/`reschedule` 目标早于审核时当前周，则会被拒绝，须重拟。

### 3.3 安全撤销（Undo）

- **适用范围**：仅**最近一次实际执行（`applied`）且尚未撤销**的提案支持撤销。
- **操作步骤**：打开该提案详情 → 点击**「预览撤销」**查看「将恢复的字段」或冲突项 → 填写「撤销理由」（必填，1–500 字）→ 点击**「确认整批撤销」**。
- **效果与不变量**：
  - 还原改期、编辑、排序、归档、合并前的允许字段；**绝不修改 `done` 字段，绝不覆盖后续学习记录**。
  - 原批次通过 `create` 新建的任务不会被物理删除，而是转为终态 `voided`（撤销新增）：从补偿时刻起排除于待补学池、原定/执行/路线分母及普通归档计数，保留 ID 与审计轨迹，且不改写此前已结束周的历史统计。
  - 撤销 `merge` 仅释放原来源任务，不改动目标任务后续状态。
- **拒绝条件**：若批次中任一任务在执行后被勾选完成、再次编辑/改期、重排，或被新的合并引用，系统将整批拒绝撤销并列出冲突 ID。撤销与拒绝均为终态，如需重做须提交新提案。

### 3.4 网络丢回执与复读失败恢复

页面在独立于 v1 队列的 IndexedDB 区域保存未确认命令的 `operation_id`、命令类型与不可变请求：

| 提示文字 | 含义 | 正确处理方式 |
| --- | --- | --- |
| `提交结果未知` / `提交结果待查询` | 请求发出后断网、超时或响应丢失，服务端可能已提交也可能未提交 | **不要**刷新后手改新 UUID 重发；刷新页面等待状态恢复后，点击**「查询并重试原命令」**。系统按原 `operation_id` 查回执并幂等重发，确保最多执行一次 |
| `服务器已提交，复读失败` / `服务器已提交，待复读` | 服务端已返回成功回执，但随后复读最新快照或提案详情失败 | 点击**「查询并重试原命令」**直接复读并核对云端事实，不会重复写入 |

---

## 4. 提案严格 JSON v1 规范与合成示例

### 4.1 通用约束

- **编码与大小**：UTF-8，上限 **256 KiB**；`operations` 长度 **1–100 项**。
- **严格模式**：逐层拒绝额外字段、拒绝重复键、拒绝非整数估时、拒绝非周一日期。
- **文本长度**：`summary` 1–500 字；每项 `reason` 1–500 字；`title` 1–200 字；`notes` ≤ 10,000 字；`estimateMinutes` 为 `1..10080` 的正整数（`edit.fields.estimateMinutes` 允许传 `null` 清空估时）。
- **单批顺序**：按数组顺序依次模拟，同任务禁止多次实质编辑；`reorder` 可引用本批前置 `create` 或 `reschedule` 移入该组的任务，但必须恰好包含模拟后该课程该周**全部** `active && !done` 任务 ID。
- **常见校验错误路径**：如 `operations[0].targetWeek`（非周一或早于当前周）、`operations[1].fields`（空对象或含未知字段）、`operations[2].taskIds`（缺少或多余可排任务）、`snapshotId`（与当前绑定不一致、异主或已过期）。

### 4.2 六种独立操作完整合成示例

> 以下示例全部使用合成 UUID 与课程/学期标识，可直接作为格式参考。实际使用时请替换为当前快照中的真实 `snapshotId`、`termId`、`courseId`、`taskId` 和新生成的 `proposalId`。

#### (1) `reschedule`（改期 / 结转或延期）

```json
{
  "schemaVersion": 1,
  "proposalId": "11111111-1111-4111-8111-111111111101",
  "termId": "term-2026-fall",
  "targetWeek": "2026-12-14",
  "summary": "将本周未完成的线性代数特征值习题结转至下周",
  "snapshotId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "operations": [
    {
      "action": "reschedule",
      "taskId": "prep-linalg-w1-01",
      "targetWeek": "2026-12-14",
      "reason": "本周高数期中占用预算，将特征值综合题结转至下周优先完成"
    }
  ]
}
```

#### (2) `create`（新建任务）

```json
{
  "schemaVersion": 1,
  "proposalId": "11111111-1111-4111-8111-111111111102",
  "termId": "term-2026-fall",
  "targetWeek": "2026-12-14",
  "summary": "为高等数学补充下周闭卷独立验收套卷",
  "snapshotId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "operations": [
    {
      "action": "create",
      "taskId": "22222222-2222-4222-8222-222222222201",
      "courseId": "school-0",
      "week": "2026-12-14",
      "title": "中值定理闭卷 45 分钟独立测验",
      "notes": "不翻笔记独立完成并记录结果到学业中心",
      "estimateMinutes": 45,
      "reason": "当前缺少独立闭卷成绩证据，补充定时检验任务"
    }
  ]
}
```

#### (3) `edit`（编辑标题、说明或估时）

```json
{
  "schemaVersion": 1,
  "proposalId": "11111111-1111-4111-8111-111111111103",
  "termId": "term-2026-fall",
  "targetWeek": "2026-12-14",
  "summary": "补充概率论习题估时并细化范围说明",
  "snapshotId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "operations": [
    {
      "action": "edit",
      "taskId": "prep-prob-w2-03",
      "fields": {
        "title": "条件期望与全期望公式核心例题（6 题）",
        "notes": "重点核对分段密度积分边界",
        "estimateMinutes": 60
      },
      "reason": "补齐缺失估时以便下周预算负荷核对"
    }
  ]
}
```

#### (4) `merge`（合并同课程同学期重复任务）

```json
{
  "schemaVersion": 1,
  "proposalId": "11111111-1111-4111-8111-111111111104",
  "termId": "term-2026-fall",
  "targetWeek": "2026-12-14",
  "summary": "合并两项重复的矩阵分解基础练习",
  "snapshotId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "operations": [
    {
      "action": "merge",
      "taskId": "prep-linalg-w1-dup",
      "targetTaskId": "prep-linalg-w2-core",
      "reason": "两项练习覆盖同一章节基础题，保留下周核心项并标记来源已合并"
    }
  ]
}
```

#### (5) `archive`（归档不再执行的任务）

```json
{
  "schemaVersion": 1,
  "proposalId": "11111111-1111-4111-8111-111111111105",
  "termId": "term-2026-fall",
  "targetWeek": "2026-12-14",
  "summary": "归档与最新考纲无关的拓展阅读项",
  "snapshotId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "operations": [
    {
      "action": "archive",
      "taskId": "prep-ds-w1-extra",
      "reason": "期末考试说明已确认不考该选学附录，在预算紧张阶段归档留痕"
    }
  ]
}
```

#### (6) `reorder`（重排同课程同周全部可排任务）

```json
{
  "schemaVersion": 1,
  "proposalId": "11111111-1111-4111-8111-111111111106",
  "termId": "term-2026-fall",
  "targetWeek": "2026-12-14",
  "summary": "调整下周高等数学执行顺序，前置概念回顾先于综合刷题",
  "snapshotId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "operations": [
    {
      "action": "reorder",
      "courseId": "school-0",
      "week": "2026-12-14",
      "taskIds": [
        "prep-calc-w2-concept",
        "prep-calc-w2-drill",
        "22222222-2222-4222-8222-222222222201"
      ],
      "reason": "先补齐概念前置再做限时套卷"
    }
  ]
}
```

### 4.3 跨周综合规划合成示例

以下综合例演示一次周日 21:00 规划同时包含结转、编辑、合并、归档、新建与组内重排：

```json
{
  "schemaVersion": 1,
  "proposalId": "33333333-3333-4333-8333-333333333301",
  "termId": "term-2026-fall",
  "targetWeek": "2026-12-14",
  "summary": "第 3 周滚动规划：结转 1 项核心欠账、合并重复练习、归档低优先拓展、补充闭卷检验并重排高数顺序",
  "snapshotId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "operations": [
    {
      "action": "reschedule",
      "taskId": "prep-calc-w1-backlog",
      "targetWeek": "2026-12-14",
      "reason": "极值判定为下周积分前置，必须结转补学"
    },
    {
      "action": "edit",
      "taskId": "prep-calc-w2-drill",
      "fields": {
        "estimateMinutes": 50
      },
      "reason": "补齐缺失估时，便于核对下周校内预算"
    },
    {
      "action": "merge",
      "taskId": "prep-linalg-w1-dup",
      "targetTaskId": "prep-linalg-w2-core",
      "reason": "与下周矩阵相似标准形任务内容重复"
    },
    {
      "action": "archive",
      "taskId": "prep-ds-w1-extra",
      "reason": "低优先拓展阅读，让出预算给考前主干课程"
    },
    {
      "action": "create",
      "taskId": "44444444-4444-4444-8444-444444444401",
      "courseId": "school-0",
      "week": "2026-12-14",
      "title": "定积分应用 40 分钟独立闭卷小测",
      "notes": "完成后录入学业中心独立验收成绩",
      "estimateMinutes": 40,
      "reason": "缺少独立验收记录"
    },
    {
      "action": "reorder",
      "courseId": "school-0",
      "week": "2026-12-14",
      "taskIds": [
        "prep-calc-w1-backlog",
        "prep-calc-w2-drill",
        "44444444-4444-4444-8444-444444444401"
      ],
      "reason": "按前置补学 → 专题训练 → 闭卷检验排序"
    }
  ]
}
```

---

## 5. 自由文本脱敏能力、局限与导出前人工检查

### 5.1 自动脱敏范围（SQL 与浏览器同规则）

服务端 `desk_private.dot_redact` 与前端 `snapshotText`（`src/features/dot/snapshot.ts`）使用一致的正则，将以下片段替换为 `[链接或凭据已省略]`，同时保留周围中文/英文正文及 ID 字段（`id`、`courseId`、`termId` 等）：

- 带协议的 URL（如 `https://...`、`http://...`、`ftp://...`）及 `www.` 开头的网址；
- `Bearer <token>` 认证头片段；
- 标准三段式 JWT（`eyJ... . ... . ...`）；
- 常见前缀令牌：`sb_secret_`、`sb_publishable_`、`sk-`、`ghp_`、`gho_`、`ghu_`、`ghs_`、`ghr_`、`github_pat_`。

### 5.2 启发式局限（重要安全说明）

上述规则仅为**启发式兜底过滤**，**不是**完备的隐私擦除器。以下内容**不会被自动脱敏**，会原样留在导出 JSON 中：

- 普通密码、口令或 PIN（如 `密码：SyntheticPass123`）；
- 未带上述前缀的 API Key、AWS Key（如 `AKIA...`）、通用十六进制/Base64 密钥或 `Basic` 凭据；
- 个人邮箱、手机号、学号、身份证号、家庭住址、银行卡号或其他私人备注内容；
- 紧跟下划线或标识符前缀的片段（如 `task_sk-example` 为避免误伤正常文本而保留）。

### 5.3 使用纪律与导出前人工检查清单

1. **源头禁写**：不要在任务标题、任务备注（`notes`）、调整理由（`reason`）、考试备考说明或周复盘中记录任何密码、令牌、私密链接或敏感个人身份信息。
2. **复制/分享前必查**：每次点击「复制 JSON」或「下载 JSON」并粘贴给 Dot 之前，人工快速检查导出文本中的 `notes`、`title`、`reason`、`reviews`、`prepare` 字段，确认无私人敏感信息后再粘贴。
3. **公开记录脱敏**：任何用于 Issue、PR 或排错的截图、日志与 JSON 样本均须先脱敏或改用合成数据。

---

## 6. 隔离测试账户、夹具与真实 Dot 云电脑验收步骤

> 自动化测试（PGlite、真实 PostgreSQL 双连接、Playwright 模拟浏览器）与**真实 Dot 云电脑实机验收**必须分栏记录，不得用模拟结果替代实机结论。

### 6.1 隔离测试账户准备

1. 使用**专用隔离 Supabase 测试项目**或不含任何个人真实数据的专用测试账号（严禁使用生产账号或真实学习记录）。
2. 在隔离库按文件名顺序应用 `supabase/migrations/` 下全部迁移（详见第 7.2 节），并对测试账号执行启用函数：
   ```sql
   select desk_private.enable_rolling_prep('<test_user_uuid>');
   select desk_private.set_dot_proposal_writes('<test_user_uuid>', true);
   ```
3. 使用云端配置启动预览或指向隔离测试环境的 `/desk/dot/`，由本人在两台受控设备上分别登录该测试账号。Dot 只接收已检查的文件或文本，不接触登录会话。

### 6.2 两组合成夹具与基线规格

| 夹具名称 | 合成规模与内容 | 自动化基线参考 | 实机验收重点 |
| --- | --- | --- | --- |
| **典型四课八周快照夹具** | 4 门校内课程 × 8 周窗口、36 条任务（含已完成、待补学池、周日候选、已保存/零/缺预算、独立与有提示成绩、资料引用、近期执行统计、脱敏样本） | `scripts/test-dot.mjs` 实测 `59,686` UTF-8 字节（约 58.3 KiB，36 任务 × 8 周） | 验证单次粘贴能否完整读取全部任务、历史、预算与 `missing[]`，生成提案是否保留原 `snapshotId` 并覆盖全部 4 门预期课程 |
| **长备注规模夹具** | 500 条任务 × 10,000 字备注、5,000 条历史事件、200 条提案（来源：`scripts/test-rolling-prep-postgres.mjs` 与 `scripts/test-prep-browser.mjs` 规模夹具） | 默认快照响应约 5.1 MiB（5,000 事件不影响普通 v1 `desk_snapshot` 字节数）；超 64 MiB 返回容量提示不建新基线 | 验证大文本复制/粘贴耗时、剪贴板或对话框是否截断、Dot 上下文窗口上限及分段导出提示 |

> 在隔离环境中可参考 `scripts/test-dot.mjs`（四课八周夹具）与 `scripts/test-prep-browser.mjs` / `scripts/test-rolling-prep-postgres.mjs`（500 任务长备注夹具）构造合成 JSON，通过 `/desk/data/` 导入到隔离测试账户。

### 6.3 真实 Dot 云电脑验收步骤与记录表

由所有者协调真实 Dot 云电脑与独立审核设备，依次执行并填写下表：

1. **典型四课八周夹具**：
   - 本人打开 `/desk/dot/` → 确认「已验证云端数据」→ 选择学期与目标周 → 点击「开始规划」→ 复制 JSON 并粘贴给 Dot。
   - 记录 JSON 字节数、复制耗时、粘贴耗时；核对 Dot 回复是否准确列出全部 4 门课、历史执行统计、预算/缺预算状态与 `missing[]`。
   - 让 Dot 生成一份跨课程提案（保留原 `snapshotId`）→ 粘贴或导入回 `/desk/dot/` → 预览并保存为待审。
   - 所有者在另一设备打开 `/desk/dot/` → 读取提案 → 核对差异与负荷 → 执行一次**批准**与一次**安全撤销**（及一次**拒绝**与一次**冲突重拟**）。
   - 本人刷新复读，确认任务 ID、版本与云端回执一致。
2. **长备注规模夹具**：
   - 切换或导入长备注规模夹具 → 读取快照并记录 JSON 字节数、复制耗时、粘贴耗时。
   - 核对是否存在浏览器卡顿、剪贴板截断、Dot 输入框截断或模型上下文超限；如超限，记录触发阈值及是否按预期提示独立分页导出历史。
3. **脱敏边界实测**：
   - 在隔离测试任务备注中写入合成 URL（`https://example.test/signed?token=synthetic`）、合成令牌（`Bearer synthetic.token`）与合成普通文字/伪密码（`合成普通正文；密码 SyntheticDemo123`）。
   - 核对导出 JSON 中 URL/令牌已替换为 `[链接或凭据已省略]`，普通正文保留，同时确认伪密码未被自动抹除（验证人工检查的必要性）。

4. **文件协作快线**：
   - 所有者在隔离合成账户开始规划并下载规划包，核对个人信息后仅交付文件。Dot 离线核对 manifest、snapshotId、目标周、有效期、首尾任务及缺失项。记录包和返回提案的实际 UTF-8 字节数。
   - 由 Dot 仅填写 proposalTemplate 的摘要和操作，返回单个提案 JSON。原包误传应被拒绝。本人导入返回文件，核对操作、预览与原基线一致后保存，在独立审核设备核对详情与回执。勿将自动化生成的提案记作真实 Dot 回复。

| 实机验收项 | 夹具 / 环境 | JSON 字节数 | 复制耗时 | 粘贴耗时 | 完整读取 / 基线保留 / 截断与限制记录 | 结论（待验 / 通过 / 失败） |
| --- | --- | --- | --- | --- | --- | --- |
| 规划包下载 → Dot 离线处理 → 提案文件导入 | 真实 Dot + 隔离合成账户 | _待填_ | 不适用 | 不适用 | _待填_ | 待验（所有者实机） |
| 四课八周完整周日流程 | 真实 Dot 云电脑 + 隔离测试账户 | _待填_ | _待填_ | _待填_ | _待填_ | 待验（所有者实机） |
| 长备注规模边界测试 | 真实 Dot 云电脑 + 隔离测试账户 | _待填_ | _待填_ | _待填_ | _待填_ | 待验（所有者实机） |
| 自由文本脱敏与人工核查 | 真实 Dot 云电脑 + 隔离测试账户 | _待填_ | _待填_ | _待填_ | _待填_ | 待验（所有者实机） |

---

## 7. 正式数据库迁移、启用、暂停写入与安全回退

> **授权要求**：任何生产数据库迁移、启用真实账户协议或切换生产写入开关，均须由项目所有者针对具体环境与操作**单独授权并亲自确认**。以下清单供所有者评审与演练使用。

### 7.1 迁移前置检查与备份

1. **云端数据与文件备份**：
   - 在 `/desk/data/` 执行「导出云端业务备份」（联网确认，保留含墓碑与 SHA-256 的 JSON）并另存受控离线副本。
   - 在 Supabase 控制台或受控运维环境保留数据库完整逻辑备份（含 `desk_entities`、`desk_operations`）与 Storage `desk-prep-files` 备份，并先在隔离环境演练恢复。
2. **旧客户端与待同步队列盘点**：
   - 逐台盘点已安装 Study PWA 或登录过工作台的浏览器/设备（手机 Safari、主屏幕 App、桌面浏览器），登记无法立即访问的旧设备。
   - 在每台可访问设备打开 `/desk/data/` 确认同步状态为「已同步」且无 `pending` / `conflict` 队列；若有未同步项，先执行「导出缓存与待同步队列」保存备份，再处理同步。
3. **版本基线核对**：确认目标前端构建已包含 Phase 1–4 代码，且 CI（`build`、`desk-postgres`）全绿。

### 7.2 增量数据库迁移顺序

按文件名时间顺序应用下列 9 份增量迁移（既有 3 份 v1/Prep 迁移保持不动）：

1. `supabase/migrations/20261207110000_desk_rolling_prep_storage.sql`（私表 `prep_coverage`、`prep_events`、`prep_receipts` 及 RLS）
2. `supabase/migrations/20261207110100_desk_rolling_prep_protocol.sql`（协议升级、时区捕获、`enable_rolling_prep`、`set_rolling_prep_writes`）
3. `supabase/migrations/20261207110200_desk_rolling_prep_commit.sql`（`desk_commit_v2`、v1 Prep 写栅栏 `22023`、计时可选勾选结算）
4. `supabase/migrations/20261207110300_desk_rolling_prep_read.sql`（`desk_prep_status`、`desk_prep_history`、`desk_prep_fingerprints`）
5. `supabase/migrations/20261208010000_desk_dot_snapshot.sql`（`dot_snapshots`、`desk_dot_read`、`desk_dot_binding`、`desk_dot_history`）
6. `supabase/migrations/20261208022429_desk_dot_snapshot_audit.sql`（50 条活跃基线上限触发器、统一 `dot_redact`）
7. `supabase/migrations/20261208080000_desk_dot_proposals.sql`（`prep_proposals`、`dot_writes_enabled`、`desk_dot_preview`、`desk_dot_command`、`desk_dot_proposals`、`desk_dot_proposal`、`desk_dot_receipt`、`desk_dot_undo_preview`、`set_dot_proposal_writes`）
8. `supabase/migrations/20261212010000_dot_review_guard.sql`（新增及批准时校验可审核文本，含历史待审）
9. `supabase/migrations/20261212020000_dot_review_reasons.sql`（扩展到摘要、六类操作理由、归档和合并后的理由，核对操作顺序）

> 第 8、9 项不会改变账户已有开关。升级前暂停 Dot 写入并备份，参见[复验和回退说明](PR42_FOLLOWUP.md)。

### 7.3 分步启用真实账户（经所有者单独授权后）

1. **第一步：启用滚动备考协议（Rolling Prep v2，默认关闭 Dot 提案写入）**
   ```sql
   select desk_private.enable_rolling_prep('<owner_account_uuid>');
   ```
   - 原子写入 `prep_coverage`（`writes_enabled = true`，`dot_writes_enabled = false`）与所有既有任务的 `observed` 基线。
   - 启用后，未升级的旧 PWA 若尝试通过 v1 `desk_commit` 写入 `prepTasks`，会被拦截并返回 `SQLSTATE 22023`（提示升级并导出待同步），而纯 Study 学习记录与计时继续正常提交。
   - 验证 `/desk/study/`、`/desk/academic/`、`/desk/academic/prep/` 与 `/desk/dot/` 只读快照正常。
2. **第二步：启用 Dot 提案写入**
   ```sql
   select desk_private.set_dot_proposal_writes('<owner_account_uuid>', true);
   ```
   - 刷新 `/desk/dot/`，确认「计划调整」面板解锁，操作历史可正常读取。

### 7.4 应急暂停写入与安全回退方案

发现异常时，**优先冻结写入、保留现场，绝不破坏性回滚数据库**：

1. **仅暂停 Dot 提案写入**（保留普通 Prep 手工编辑与 Study 读写，保留提案历史只读）：
   ```sql
   select desk_private.set_dot_proposal_writes('<owner_account_uuid>', false);
   ```
2. **暂停全部 Rolling Prep 写入**（同时拦截 Dot 提案写入与 Prep 变更；纯 Study 学习记录与无 Prep 勾选的计时保存仍可正常工作）：
   ```sql
   select desk_private.set_rolling_prep_writes('<owner_account_uuid>', false);
   ```
3. **安全回退铁律**：
   - **禁止**删除 `desk_private` 私表、删除历史事件/操作回执或降级已启用的 RLS 与校验规则。
   - **保持**账户 v1 Prep 写栅栏（`22023`），防止旧客户端在回退期间静默覆盖扩展字段。
   - **禁止**使用旧版业务备份直接覆盖云端；所有设备的本机待同步队列（含 v1 与 v2）均先在 `/desk/data/` 导出留存。
   - 前端 UI 如需回退，仅可回退至最后已验证兼容版本（保持只读安全），随后基于保留的云端历史与回执实施前向修复。
