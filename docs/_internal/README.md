# 内部文档索引

`docs/_internal/` 只放维护者需要的运行手册、设计/评审记录和交接材料，不属于产品文档，也不会被文档站生成器发布。公开文档在 `docs/{start,cases,desktop,mobile,im,cli,internals}/`，英文镜像在 `docs/en/`。

## 现行

开始工作前按 [packageManager](../../package.json) 核对 Bun，运行 `bun run check:impact --json` 查看本次选检。日常开发、PR、维护者直推和发布验收见[贡献指南](../internals/contributing.md)。历史账本的工具版本、安装缺口、授权与实测结果只对应各自的候选。

| 文档 | 用途 |
| --- | --- |
| [项目决策与交付总表](project-handoff.md) | 接手顺序、当前主线、各模块交接、发布前阻塞和发版后的运行时迁移 |
| [全局负担与兼容层治理](structural-cost-audit.md) | 多端消息与历史、启动与分发的隔离对照，兼容层去留、并行分工和验收反例 |
| [复用、删减与升级决策](structural-decisions.md) | 47 个实现的组合删减实验、可复用入口、执行和恢复反例、分批改造与退出条件 |
| [v0.8.1 安全稳定发版计划](v0.8.1-release-plan.md) | 桌面候选范围、Android 下载连续性、六目标升级验收、公开授权和故障处置 |
| [文档与站点维护规范](site-maintenance.md) | 内容格式、公开路由、站点视觉与验证契约；修改 docs/site 前按需读取 |
| [本地开发与验收清单](backlog-delivery.md) | 原 50 项复查、第三批 20 处增强、T1～T49 与 F01～F06 的入口、恢复流程和实机验收项 |
| [v0.9.0 模块重构计划](v0.9.0-plan.md) | 当前版本的上游功能对照、首批分工、模块依赖和整版验收 |
| [DSH 内核与官方运行时架构](runtime-architecture.md) | 用 DSH 原生模块重构内置 Agent，明确产品层职责、厂商 SDK 与 ACP 接入、账号授权、迁移和退役条件 |
| [内核重构与多运行时开发任务](runtime-development-plan.md) | 从内置 Agent 接通主聊天到独立交付的任务、前置关系、并行分工与增强目标 |
| [运行时功能保留与验收矩阵](runtime-parity.md) | 将用户入口、驱动能力、回合事件和在途版本工作关联到任务，按实际结果评审切换与退役 |
| `decoupling-plan.md` | 脱钩与重写的现行重构计划（原根目录 `DECOUPLING_PLAN.md`） |
| [工作区集成账本](workspace-integration.md) | 原根目录账本；保留阶段状态和未关闭项，历史验证不代表当前候选通过 |
| [产品数据单根归并](storage-convergence.md) | 历史目录分布、完整归并的完成条件和验证边界；当前实施状态不作为迁移完成证明 |
| `release-windows.md` | 桌面端发布与自动更新 runbook |
| `quality-baseline.md` | 真实 provider、模型 baseline 与 release quality gate |
| [质量门禁改进计划](quality-gate-plan.md) | G36～G60 的执行顺序、类型修复、十个历史反例、门禁精简与专线和发布验收 |
| [相对 v0.7.7 的变更治理任务清单](v077-change-governance-plan.md) | Windows 升级、桌面偏好、回归门禁与六目标制品的反例、依赖和验收条件 |
| `computer-use-native-manual-qa.md` | macOS/Windows Computer Use 真机验收步骤 |
| `computer-use-codex-impl-blueprint.md` | Codex 原生 Computer Use 兼容契约与实现边界 |
| [原生桌面模块开发说明](agent-desktop-development.zh.md) | `native/agent-desktop/` 的上游开发指导中文参考；保留来源与版本边界 |
| [移动端维护资料](mobile-maintenance.md) | 实现、发布、推送和本地 fixture；原模块路径保留兼容入口 |
| [手机版独立运行制作方案](mobile-standalone-plan.md) | Android 本机与连接电脑双模式、真机验证、资源交付和决策点 |
| [cu-helper 兼容证据与历史集成方案](cu-helper-evidence.md) | 限定版本兼容证据与未实施提案，不作为新授权或完成证明 |
| [连接器实现与接入证据](connectors-evidence.md) | 连接器说明、固定来源与供应商研究；保留历史数量差异和未联调状态 |
| [上游学习与后续功能台账](upstream-learning-ledger.md) | 原上游、原生上游与同类项目的固定来源、版本锚点和待验证功能清单 |
| [产品功能差距与验收](unimplemented-features-backlog.md) | 按用户操作去重的开发清单、14 个模块的验证范围、参照项目增量与原 50 项 |
| [未实现功能分析与任务清单](backlog-implementation-plan.md) | 正式版与主线差异、代码入口、设计、任务分工和验收 |
| [UI 基础整理计划](ui-foundation-plan.zh.md) | 四端组件调用、排版与状态、依赖升级优先级和单场景验证方案 |

## 归档

| 路径 | 归档原因 |
| --- | --- |
| `archive/ui-clone/` | 早期桌面端 PRD、UI 规格、原型与服务端架构的唯一归档；原 `docs/ui-clone/` 的相同副本已删除 |
| [桌面设计与组件迁移历史](archive/desktop-design.md) | 合并已完成的组件库审计/迁移与被替代的「纸·墨·印」交接，不再作为现行规范 |
| [Windows UI 验证历史](archive/windows-ui-2026-07.md) | 合并 `v0.4.10..91829e91` 人工清单和缺陷记录；保留 partial、blocked 和未执行项 |
| `archive/computer-use-*.md` | 已完成的 Computer Use 重设计、评审、CEF 分析、Swift 方案和交接材料 |
| [历史设计与计划](archive/planning/README.md) | 原 Superpowers 的 49 份设计、计划与任务记录合并为 6 个主题；保留历史状态，不再作为插件执行入口 |

分类与归档规则见[文档放置与路由](site-maintenance.md#文档放置与路由)。
