# 工作台试点设计

试点设计 · Codex（GPT-6） · 基线 `63214ea829ce954f0a8be1ccf4aa19d7c8bf7df1` · [审计与所有者决策](https://github.com/Hikari-wz/Hikari-wz.github.io/issues/19)

在此分支的本地完整检出中，用浏览器打开 [场景目录](index.html)。选择浅色或深色，可用页头控件切换主题。审阅单个页面时，可从页底返回目录。GitHub 上直接查看下表截图即可。原型使用本站 Header、Footer 的静态标记、品牌图、真实 tokens 与本地字体栈；工作区域样式限定在此目录。场景文件放在 Astro 的路由与公共资源目录之外。

## 看图

以下为 **Chrome 实际渲染静态原型** 的整页截图。账号、文件与状态均为合成示例。Study、Academic、Prep 仅提供状态条上下文，试点业务控件演示反馈与确认步骤。原型无需安装依赖或配置账号，演示登录使用只读样例值。浏览器没有加载生产应用脚本。

| 场景 | 1440px 浅 / 深 | 390px 浅 / 深 |
| --- | --- | --- |
| Desk · 两个工具 | [浅](screens/desk-guest-1440-light.jpg) / [深](screens/desk-guest-1440-dark.jpg) | [浅](screens/desk-guest-390-light.jpg) / [深](screens/desk-guest-390-dark.jpg) |
| Desk · 含获授权的待办入口 | [浅](screens/desk-synced-1440-light.jpg) / [深](screens/desk-synced-1440-dark.jpg) | [浅](screens/desk-synced-390-light.jpg) / [深](screens/desk-synced-390-dark.jpg) |
| 数据中心 · 未登录 | [浅](screens/data-guest-1440-light.jpg) / [深](screens/data-guest-1440-dark.jpg) | [浅](screens/data-guest-390-light.jpg) / [深](screens/data-guest-390-dark.jpg) |
| 数据中心 · 已登录 | [浅](screens/data-synced-1440-light.jpg) / [深](screens/data-synced-1440-dark.jpg) | [浅](screens/data-synced-390-light.jpg) / [深](screens/data-synced-390-dark.jpg) |
| 数据中心 · 队列冲突 | [浅](screens/data-conflict-1440-light.jpg) / [深](screens/data-conflict-1440-dark.jpg) | [浅](screens/data-conflict-390-light.jpg) / [深](screens/data-conflict-390-dark.jpg) |
| 共享状态条 · 正常 | [浅](screens/study-synced-1440-light.jpg) / [深](screens/study-synced-1440-dark.jpg) | [浅](screens/study-synced-390-light.jpg) / [深](screens/study-synced-390-dark.jpg) |
| 共享状态条 · 冲突 | [浅](screens/prep-conflict-1440-light.jpg) / [深](screens/prep-conflict-1440-dark.jpg) | [浅](screens/prep-conflict-390-light.jpg) / [深](screens/prep-conflict-390-dark.jpg) |

[手机合并预览与逐项选择](screens/merge-390-light.jpg)。在数据中心「选择来源文件」可打开预置的同一学习记录冲突；未选择时确认按钮禁用。选择来源值后可查看覆盖范围，选择保留两条可查看合计时长。实际系统仅对符合条件的学习记录提供「保留两条」。队列同步冲突则在「同步与恢复」处理，先导出，再确认放弃本设备修改，最后从文件重新预览。两个冲突场景对应不同处理流程。

## 构图与取舍

- **Desk** 延续内容栏目页首的字形和留白。两张低饱和纸面卡的图标、标题和入口共用对齐线，按钮跟随卡底对齐。待办中心有外部打开与账户授权条件，放在工具卡下面的索引行；数据中心作为管理入口独占一行。未获授权时自然收回待办行。示例展示云端构建；后续实施保留现有构建条件。
- **Data Center** 在同一列中依序排布「备份来源」「迁移与合并」「同步与恢复」。宽屏让章节题签与该节操作并列，手机上题签移到操作上方。只有登录表单需要整块浅表面；连续的数据来源用横线分隔。云端快照、本设备队列、旧浏览器数据各占一行，每行动作旁解释备份范围。正文明确附件另存。旧数据导出在本页出现一次，断网或未登录时也须保留。
- **共享条** 紧接工作台上下文，正常时状态、账号与账户操作共处一带。手机将邮箱放在状态文字下，320px 时操作另起一行。异常时显示原因与影响，文字可跨整行。数据中心省去指向本页的入口。已登录、已联网、已读取快照、队列已获确认各有独立含义。

## 交给实施模型

| 范围 | 工程任务与验收 |
| --- | --- |
| [账户与状态](../../../src/features/desk/ui.ts) | 保留现有会话、可见性与导航保护。重排现有状态事件、账号及退出动作；未登录保留邮箱、密码、错误反馈与提交中禁用。其他工作台通过数据中心访问低频旧数据导出。Data Center 本页渲染唯一旧数据导出，失败或未登录时可达。 |
| [仓库状态](../../../src/features/desk/repository.ts) | 正在检查登录、正在读取可来自初始化生命周期。只有收到 synced 才标记本账户当前队列和快照已确认。pending.count 是待处理操作数；离线、有缓存、首次无缓存读取失败分别表达。failed / conflict 保留真实 detail 和 count；零项时不推断数据为空。同步中不显示估算进度。 |
| [数据中心](../../../src/features/desk/data-app.ts) | 分组已有控件，保留各来源格式、校验和、删除标记、引用和文件保护。迁移前须取得新快照、处理待同步队列。预览按真实差异显示增删、重复、冲突及前后统计，沿用逐项可选项与提交校验。提交进入本机队列时仍要标记尚未云端确认。保留批量控件禁用、下载提示与取消恢复的路径。云端模式仅支持预览合并。 |
| [Desk](../../../src/pages/desk.astro) | 修正 h2 间距与卡底对齐。按当前模式、会话与授权地址显示相应入口，保留待办新标签页与返回页面时的权限行为。用两项、三项与长文案验收，管理入口保留 44px 命中高度。 |
| 共用视觉 | 复用页首面包屑、章节间距、独立状态条、字段标签与反馈、按钮和危险操作的空间区隔。通用卡片用现有 `--radius`。Desk 双卡加索引行、Data Center 的侧题签与备份来源行留在各自页面。待实际调用方验收后再评估共享样式的抽取范围。 |

## 验证记录

Chrome 在 1440、390、320 CSS px 的浅深两种主题下渲染 14 个合成场景，共 84 组。脚本检查整页横向溢出、Desk 两张卡的按钮基线与待办可见性、Data Center 自链，并走通预置冲突选择、确认按钮禁用和启用、取消放弃队列、模拟登录及主题切换。浏览器未发出 HTTP 请求或出现 JavaScript 异常。人工核看代表性整页截图。

| 状态条高度（含边线） | 1440px | 390px | 320px |
| --- | ---: | ---: | ---: |
| 已同步 | 46px | 56px | 94px |
| 示例队列冲突 | 102px | 138px | 201px |

这些数值用于比较此次字形与文案的占用，实际布局应容许换行。改造前的数据来自 #19 的 Gemini 审计，原工作台账户卡在 390px 时约 180px。本次没有重新运行全站审计。尚待正式实施后验证的包括真实认证、云端读写、导入导出的文件内容、断网重试、跨账户切换与冲突恢复，以及真机 Safari、安全区、VoiceOver 与放大文字。

请所有者验收两个视觉取舍：Desk 登录后的待办工具作为紧凑索引行是否足够醒目；Data Center 的章节题签、留白和首要云端备份按钮是否符合你处理备份时的阅读顺序。已确认的五项决定沿用 Issue #19 的所有者记录。
