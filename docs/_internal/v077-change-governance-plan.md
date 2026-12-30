---
title: EchoFlow AgentMates 相对 v0.7.7 的变更治理任务清单
nav_title: 变更治理清单
description: 从升级数据、回归选检到六目标安装包，按反例、依赖和验收证据拆分治理任务。
order: 15
---

# EchoFlow AgentMates 相对 v0.7.7 的变更治理任务清单

前三轮把 10 项审查发现拆为 24 个任务。勾选只对应当时的候选。第四轮沿用原编号记录新增反例、依赖和验收边界。以下故障均在隔离环境复现，线上影响人数未知。

**目标**：升级不漏收、不覆盖用户后续选择；回归要求与实际执行匹配；可暂存的桌面制品也能通过离线验收。

**实现边界**：沿用现有迁移锁与回执、桌面按键迁移、`change-policy.ts` 和桌面升级校验器。不另建写入者、回放循环、审批策略或独立发布清单。技术栈为 Bun 1.4.3、TypeScript、Vitest、Electron 与 GitHub Actions。

**依据**：[根规范](../../AGENTS.md)、[执行边界](../internals/execution-boundaries.md)、[产品数据单根归并](storage-convergence.md)、[贡献指南](../internals/contributing.md)、[安装验收 T28](backlog-delivery.md#t28准备-windows-升级测试)。

## 第四轮复审（2026-12-29 UTC）

本轮从 `288a315ada18d216250b4e3f14cd31e6f895d4e8` 接手。2026-12-29 15:24 UTC，远端 main 前进至 `e21d97fa4bb2ca04740ffc8408e5ce9b184a96e4`。已从该 SHA 另建干净副本，以它作为下表主线、当前交付基线及本地增量比较点。未提交候选由补丁摘要标识，受测工作树另列。沿用 T01～T24 和[质量计划](quality-gate-plan.md)的编号。下文前三轮的失败、重试和勾选属于各自的候选。

| 范围 | 提交 | 文件 | 增 / 删行 | 用途 |
| --- | ---: | ---: | ---: | --- |
| v0.7.7 → v0.8.0 | 251 | 2,477 | 163,496 / 37,369 | 已发布标签间差异 |
| v0.8.0 → 主线 | 619 | 1,957 | 125,608 / 24,861 | 新增 322、修改 1,630、删除 4、改名 1 |
| v0.7.7 → 主线 | 870 | 3,457 | 284,164 / 57,290 | 新增 861、修改 2,525、删除 57、改名 14 |
| v0.8.0 同版工作台修复 `f54addb51` → 主线 | 609 | 1,952 | 124,423 / 24,967 | 核对用户实际收到的修复 |
| `7463aee69` → 主线 | 20 | 137 | 5,310 / 1,937 | 历史交接后两批推送 |
| `288a315ad` → 主线 | 10 | 115 | 4,684 / 1,933 | 当前推送检查的增量基线 |
| `288a315ad` → 接手时主工作树 | 0 | 8 | 167 / 34 | 空暂存、无新增。开发包、保留期、工作流和覆盖改动独立复核，随后并行任务继续改写 |

优先复核 T04～T09 和 T20 的原件、恢复与重复执行，再对照 T14～T18 的六目标报告、T10～T13 的检查资格和实际运行。每项反例用相同输入记录修复前后结果，T19、T21 复验组合改动。T22、T23 仍需同批制品与实机，T24 按证据分阶段判断。

### T01～T03 · 对账与影响矩阵

历史标签分别指向 `a577f7c04557e9f143b2dccda88710da59e7bc49` 和 `ccbbca5c80c8bcc4c62426b262c62fc94d96ec8a`。治理代码 `f5846f2c7`、归档 `baec7cba6`、综合集成 `4be369934`、上次交接 `7463aee69` 均为当前主线祖先，分别相距 41、40、25、20 个提交。第一批 10 个提交涉及录制隔离、远程恢复、微信登录、Android 下载失败缓存、Windows 版本核对、桌面与移动升版、回执校验及维护规范。

第二批 10 个提交涉及 Swift 清理和 LCOV（`535c436e7`）、CLI 编辑器（`7f6ebf8b7`）、仓库输入与渲染（`8f6391a2c`）、harness（`44334626d`）、根依赖（`22d970355`）、Electron 及 Vitest（`dfd3e0f0a`）、IM（`04748a79b`）、站点（`d4528863e`）、桌面与 Android 联合暂存（`b71cd80e5`）、发版记录（`e21d97fa4`）。该批无删除或改名。

按 `git diff --name-status --find-renames` 归入目标路径，每列独立计算，改名只计一次。左两列有重复和相互抵消的改动。

| 路径 | 0.7.7 → 0.8.0 | 0.8.0 → 主线 | 累计 | 入口与核查重点 |
| --- | ---: | ---: | ---: | --- |
| src/server | 511 | 260 | 594 | 服务端路由、会话写入者、执行绑定、投递回执、索引、远程主机 |
| src 其余 | 443 | 440 | 761 | CLI、SDK、工具、上下文、团队邮箱、历史恢复与账号 |
| desktop/src | 423 | 439 | 660 | 草稿、审批、持久化、工作区、轨迹和手机嵌入页 |
| desktop/electron | 134 | 53 | 143 | 冷启动、IPC、原生窗口、权限、隧道和更新 |
| desktop 其余 | 142 | 33 | 150 | sidecar、安装桥、打包与回执 |
| adapters | 96 | 105 | 134 | 平台配对、分片、断线、附件与消息归属 |
| mobile | 228 | 288 | 394 | 配对、独立运行、文件路由、审批、切网和通知 |
| harness | 1 | 8 | 9 | native worker 装配、锁文件、宿主契约 |
| native | 70 | 0 | 70 | macOS / Windows 原生控制、权限、资源清理 |
| scripts | 97 | 120 | 156 | 选检、覆盖、升级、交付和测试隔离 |
| .github | 18 | 9 | 20 | 主线与 PR 检查、分诊、发布、依赖更新 |
| docs | 194 | 123 | 229 | 双语指南、升级操作和历史计划 |
| site | 89 | 47 | 92 | 首页、下载、更新与旧链接 |
| 其余 | 31 | 32 | 45 | 品牌、启动器、依赖、仓库规范与说明 |

删除项逐类追踪。终端图案转入 `LogoV2/AgentMatesMark.tsx`（`006d8b5f4`），旧 npm 提示随安装说明调整（`58c7c212c`）。SDK 从 `agentSdkTypes.ts` 导出 `sdk/coreTypes.ts`（`642598064`），轨迹复用 `trace/detail` 的消息块和区段（`d5c8692b1`）。其余删除包括分散的区域规范、旧锁、旧推送工作流与站点素材。14 次改名覆盖启动器、存储、sidecar、详情和 Android 驻留模块。SDK 编译兼容另见 G45，Android 包名与历史安装身份由 T23 实测。

| 基线 | 证据及边界 |
| --- | --- |
| 用户升级 T13 | v0.7.7 正式版 `447165522` 于 2026-11-16 发布，21 件。当前 v0.8.0 正式版 `498136560` 于 2026-12-26 发布，49 件含 21 件桌面、Android 0.1.7 及其记录和 26 件备份。同版先修 Windows（`81e34b849`），再修工作台（`f54addb51`）。按现行附件 ID 和摘要取包，保留修复前样本。[重建](https://github.com/LiuGuangHS/EchoFlow-AgentMates/actions/runs/52078815767) · [放行](https://github.com/LiuGuangHS/EchoFlow-AgentMates/actions/runs/52087509809) |
| 草稿 | `497422095`、`497424811`、`497431250` 名为 v0.8.1～v0.8.3，目标均为 main，分别有 0、0、2 件，涉及旧 Android 0.1.5 / 0.1.6，无同名标签。另有 `497408177` 指向 `2ee0dfde7`，`444591407` 指向 `6d51d17eb`。保留历史内容，复用前另核归属。桌面 0.8.1、移动 0.1.8 处于源码准备阶段。 |
| 当前主线 | [Main Quality 52551857398](https://github.com/LiuGuangHS/EchoFlow-AgentMates/actions/runs/52551857398) 第 1 次，受测 `e21d97fa4`。10 成功、8 执行失败、1 汇总失败、Swift 取消、2 跳过。成功含选检、harness、服务端 1、provider、Agent 两项、持久化、移动、策略和文档。失败含服务端 2/3、桌面 1/2、原生、IM、聊天与覆盖。Swift 等待约 15 分钟，未获执行器，零步骤。技能测试和 push 审批按条件跳过。[CodeQL 52551854558](https://github.com/LiuGuangHS/EchoFlow-AgentMates/actions/runs/52551854558) 七项均成功，含 Swift 分析。 |
| 远端增量 T13 | [覆盖作业](https://github.com/LiuGuangHS/EchoFlow-AgentMates/actions/runs/52551857398/job/162596326848) 附件 `18158599970` 的 SHA-256 为 `8ad80c281a9479e88f1fa8e2321a081833f93b2d23cfb8759939386b3f71d50b`，已独立核验。以 `288a315ad` 起算，实测 215/247（87.04%，门槛 90%）。另有 179 行因 IM 与桌面失败无法计量。根进程退出 1，5 个断言失败，三个根套件的 passed 仅指 LCOV 可计量。IM 1 例失败。桌面 9 文件 49 例失败、37 跳过。 |
| 前次质量 | 推送起点 `7463aee698b4843f076301f4ae35fc7d1756f928`，实际检查 `288a315ad`。首轮 Swift 排队取消，第二轮 19 项成功，跳过 harness、独立技能检查与 PR 审批。15 类选检仅 harness 关闭。桌面两片、服务端三片、索引、策略、原生、移动、IM、provider、聊天、Agent 流程及端到端、持久化、文档和覆盖均成功。五套覆盖报告 `18129448327` 仅计此次已提交变化，12/13 行（92.31%）。[选检](https://github.com/LiuGuangHS/EchoFlow-AgentMates/actions/runs/52481228500/job/162373004454) · [重试](https://github.com/LiuGuangHS/EchoFlow-AgentMates/actions/runs/52481228500/attempts/2) |
| 历史独立检查 | `288a315ad` 的 [CodeQL](https://github.com/LiuGuangHS/EchoFlow-AgentMates/actions/runs/52481226294) 失败，六语言成功，Swift 等待 macOS ARM64 容量，零步骤。最近 [Full Quality](https://github.com/LiuGuangHS/EchoFlow-AgentMates/actions/runs/52410012741) 在 `7463aee69`，三个 job 成功，其中 agent-browser 缺席的 UI smoke 与回放跳过。该 SHA 的[推送检查](https://github.com/LiuGuangHS/EchoFlow-AgentMates/actions/runs/52409963994)与 [CodeQL](https://github.com/LiuGuangHS/EchoFlow-AgentMates/actions/runs/52409961018) 已通过。 |
| 本地 | WSL Linux x64，Bun 1.4.3 与 packageManager 一致，Node 26.15.1。新交付树 root、desktop、adapters 各自离线冻结安装且禁用 scripts，复用了同版 Electron 42.11.18、node-pty 二进制。site 和 harness 沿用已核对的依赖。mobile 只复用已有依赖，其中 14 处传递版本与新锁不符，涉及 semver、ws、cross-spawn。按授权留待干净安装。 |

### 第四轮任务与回归

编号由原任务和子项组成。P1 影响数据、执行、授权或交付判断，P2 影响可用性、检查命中或恢复。T04～T09 依赖 T02，T12 依赖 T10、T11，T17 依赖 T13～T16，T20 各项依赖 T01、T02。局部通过后交 T19、T21。回退以撤下该子项的代码及对应测试为单位，保留原始数据、已发送记录和故障样本。恢复旧写入者前隔离冲突数据，已接受或未知的副作用只核对原回执。

| 项目、级别与状态 | 入口、关联提交、触发及影响 | 实施步骤与验收 |
| --- | --- | --- |
| T04.1～T06.1 · S1 · P1 缺陷，定向通过 | `src/services/storageMigration.ts` 的 Windows 双目录导入（`dd1103e42`、`f5846f2c7`）。起初没有顶层源、目标已有文件或发布后改变子文件，重试可能漏收或误签。 | 冻结初始存在性和已保留白名单目标摘要，发布后重查，再签 v2。旧 pending 证据不足时停写并保留两边。双目录 6 个失败转绿，60 项通过，启动复核 2 项。回退保留 pending 及新字段供兼容端核对。 |
| T07.1～T09.1 · S2～S4 · P1 缺陷，定向通过 | `src/shared/brandCompatibility.ts`、`desktop/src/lib/{legacyPreferenceMigration,persistenceMigrations,workspace/persistence,tabBehavior,desktopRuntime}.ts` 和偏好 store（`4d0215d84`、`f39a336db`、`683fb0f4c`、`f5846f2c7`）。两代旧键、空布局、复制失败后编辑、全局未来版本或主动断开导致旧值复活或新值被盖。 | 逐键判定来源并保留明确清空，失败后用可读原值合并本次编辑，每次写回前核对版本与原生同步。品牌兼容 9 项、桌面 19 文件 578 项通过。拒写时保留旧键，跨窗口同时更改同键仍缺原子性。 |
| T12.1 · S7 · P2 漏检，定向通过 | `scripts/pr/change-policy.ts` 中 persistencePrefixes（`0c3f16dbc`）。工作区保存桥、原生防休眠等单改漏选，部分路径仅靠导入关系命中。 | 将已核实的写入者和报告执行器直接路由到持久化，重放 29 个单点、3 个生产代码与回归组合，保留纯样式对照。验收要求关图仍选中，回退时显式补跑漏选专项。 |
| T17.1 · R2 · P1 缺陷，定向通过 | `desktop/scripts/verify-desktop-upgrade.ts` 的 verifyDesktopUpgrade（`f5846f2c7`、`7abdc856a`）。残留候选版本或 run ID 被当作旧报告，比较文件可串批。 | 识别四种冻结标识，比较候选、前序和覆盖引用，保留真正旧格式的离线读取。三个失败转绿，安装升级及恢复 34 通过、1 个 Windows 跳过。回退暂停签发回执。 |
| T19.1 · P1 测试缺口，定向通过 | `scripts/quality-gate/persistence-upgrade.ts` 的 runCheck（`f5846f2c7`）。邻组通过可掩盖全跳过、过滤零命中。索引漏掉 frozen real v1～v3，桌面漏掉两项越版拒写。 | 复用 `scripts/pr/contract-tests.ts` 的 JUnit 校验，核对每文件与点名用例，扩展过滤器和原生偏好路径。真实 Bun 临时文件先复现再断言阻断。四文件 400 通过，临时目录限制另复验 1 通过。 |
| T20.1 · P1 缺陷，定向通过 | `src/server/services/remoteHostSkillSync.ts` 与 `remoteHostSync.ts`（`3e3345273`、`61879cdc0`）。移动原件后发布和回滚连续失败会丢失恢复标记，预览把暂离原件视为缺失。 | 校验标记及原件归属，预览只读，确认恢复或发布完成才清理。缺件或双标记阻断，清理忙时重启处理。子进程故障、回环和独立 CLI 合计 7 文件 54 项通过。回退保留标记与原件。 |
| T20.2 · P1 缺陷，定向通过 | `src/server/services/{conversationService,teamPlanRuntime}.ts`、`src/server/ws/handler.ts`（`2981c29b4`、`93a75fdd4`、`fd49d8bf5`、`ed46cc432`、`639c8d2ff`）。写入 0 被误当超时，断开的工人仅内存排队即标已读，跨服务商审批先持久化且自动继续可覆盖新输入。 | 区分拒收与背压，邮箱以在线 SDK 接受为准，串行切换，审批确认后提交权限。Stop、清空、关闭、迁移撤销继续资格，新输入只运行一次。56 项执行回归、14 项团队回归及补充复验 23 项通过，其中 5 个所有权反例先失败。回退保留原投递 ID，人工核对未知消费。 |
| T20.3 · P1 缺陷，定向通过 | `src/server/services/{scheduledTaskHost,sessionCollaborationHost,sessionCollaborationService,sessionTurnEvents}.ts`（`7c7ce7d6b`、`c32668dff`）。三个名额占满时，第四个工人的一次性任务先领取再失败。 | 领取前探测，在最后一个名额被抢时只等待明确拒绝的同次准入，复用取消信号。手动输入立即反馈，已发送任务禁止重放。2 个失败转绿，6 文件 54 项通过。 |
| T20.4 · P1 缺陷，定向通过 | `src/server/services/{voice/vocabulary/store,managedSettingsService,connectorsPersistence}.ts`（`c32668dff`、`25d3308d0`、`3276a19da`、`c4a4178f1`、`639c8d2ff`）。启动后更高或非法版本、陈旧连接器和异步更新可能覆盖新内容。 | 拒写未知版本，托管配置与连接器上锁后重读，冲突停止，保留其他记录与扩展，授权链接仅留内存。13 个失败反例转绿，39 项通过，另 6 项 H5 在允许回环的隔离环境复验通过。 |
| T21.1 · P2 缺陷，定向通过 | `scripts/pr/run-swift-checks.ts`（`6be49c8c5`）。[实际通过的 Swift job](https://github.com/LiuGuangHS/EchoFlow-AgentMates/actions/runs/52481228500/job/162373003885) 尾部出现 plist 标准输入不可寻址与只读挂载清理警告。 | 用真实管道复现漏卸载，先读完整字节再解 plist，仅卸载本沙箱所有的映像。35 项通过，2 项临时目录受限后单独通过。等待 macOS 核对实际挂载清理，回退保留告警并人工核查归属。 |

## 本地实施与交接

**决策范围：以下为代码与离线验收记录，不是发布许可。** 主线结果以对应提交的 Actions 为准。下表按原始问题列出实际入口和可复查的离线证据，命令在文末。各组有重叠，不相加；发布写入、制品、安装报告及历史会话均为隔离样例。

| 任务 | 原问题 → 本地结果 | 回归证据与下一步 |
| --- | --- | --- |
| S1 · T04～T06 | 已复制主会话后新增子文件仍被接受 → 仅对归属文件持有读句柄，复核索引、会话树及目标，v2 回执冻结成员与摘要。v1 已接受记录改从两个源索引确定范围，保留目录整个缺失时也不会误认空集合。 | W1：101 通过、3 项平台跳过。W2：启动 48 项、冷恢复 24 项通过。故障注入不等于 Windows 实机，交 T22。 |
| S2 · T07 | A+B 错选 A、首次启动读不到会话选择 → 仅标签与会话选择按 C → B → A，预读不写回，已清空不恢复。 | D1 与会话 store：两种全局未来版本标记均覆盖启动清理与切换模型，修前改写、修后原字节不变。 |
| S3 · T08 | 旧值 1 被默认值覆盖 → 先复制再规范化。 | D1：首次与重启保持 1，模拟 host 收到 true；失败、重试与关闭值均有回归。 |
| S4 · T09 | 编辑恢复开关将 v2 写成 v1、上限 8 丢失 → 未来版拒写，兼容版重读后仅合并本次修改，失败显示提示。 | D2 与隔离 Chromium：键盘操作、失败、重启、五语言、六主题和两种宽度。重读不提供跨窗口原子性。 |
| S5 · T10 | helper、删除项等可抵扣测试 → 区分执行器、候选文件、隔离项和具体 adapter。 | G1：18 个失败反例转绿；基线与候选样例分别回放 18、23 项。仍须在交付 SHA 上核对实际执行。 |
| S6 · T11 | 区域标签可能误报审批 → 分诊只用事件 base SHA 的可信元数据，审批看正式 scope-plan。 | 分诊 17 项通过；不替代真实审批或标签变化后的重算。 |
| S7 · T12 | 单改布局写入口漏选 → 只扩展已核实的持久化写入口。 | 9 个失败反例转绿。独立存储、标签页、标签行为三组均由路径选中持久化，纯样式不选。 |
| R1 · T14～T15 | 额外 AppImage blockmap 可使未签名草稿变为 22 件 → 校验、上传、回执使用同一清单，证据另存。 | R：未签名 21 件、签名 22 件均往返；异常输入模拟写入 0 次。不自动清除已有草稿附件。 |
| R2 · T16～T17 | 第 4 个目标及重试可能漂移至 1.9.0 → 示例六目标固定 1.8.0；0.8.0 仍核对 0.7.7 原包固定摘要。 | R：仅同一 run、候选、前序和包摘要的有效分片可混合重跑；六份报告缺失、重复、未来 attempt 和读回不符均阻断。 |
| R3 · T18 | ZIP、DMG 可配错图 → 原生构建用锁定工具重建对比；无桌面依赖的 Linux 汇总用 Python 3 逐块核对。 | 两种环境各 68 项通过，Windows 相邻 8 项通过。T23 仍须验证真实封装后的最终字节。 |

### 集成证据与缺口

以下为第一轮历史结果。第二轮使用新的主线快照，不能把两轮通过数相加。

- **范围**：规划起点见 T01。v0.7.7 → v0.8.0 变更 2,477 文件，v0.8.0 → 规划 HEAD 变更 1,685 文件。初验使用规划 HEAD 加本批工作区改动；交接复验使用本地主线 `58c7c212cbb3aa0d145a520b03caf6c68b4e7a53` 加本批，不混入其他未提交 UI。并行提交已改变标题与路由测试，本批不撤销其增量。上述 SHA 均不是已提交本批的候选。
- **工具**：Bun 1.4.3、Node 26.15.1、临时 jq 1.8.1 与 zip/unzip；使用临时 HOME、配置目录与独立检出，复用锁定依赖。未安装 actionlint；原生 PowerShell、macOS 和签名检查不能由 WSL 代替。保留本地隔离日志，仓库不含生成物。
- **T13**：对 v0.8.0 回放第一父系得到 v0.7.2；用户升级仍对照 v0.7.7。工作流把覆盖率实际基线、前序正式版和候选 SHA 写入 `evidence/comparison.json`，摘要并列两段范围。回执清单已补入比较报告。没有实测覆盖率，阈值不变。
- **T19**：持久化专项增加六个测试文件。交接副本 `check:persistence-upgrade` 36 组均成功退出，末组桌面 22 个文件、701 项通过；平台跳过与按名称过滤的用例不计作通过。桌面 D1、D2 加会话 store 共 229 项通过，定向 ESLint、renderer 与 Electron 类型检查通过。W1 的子进程用例在受限环境曾超时，隔离复跑通过。
- **T20**：初验 `check:provider-contract` 44 组、`check:chat-contract` 4 组、`check:adapters` 1,313 项通过。创建失败保留草稿，WebSocket 覆盖提交前回执恢复、审批结果不明不重放，IM 覆盖半开连接恢复原绑定、不重发已接受消息。交接副本 `check:mobile` 类型、lint、1,848 项测试、H5 导出通过，覆盖重启、迟到回复、取消和断线不重放。尚不能替代真实 SDK 与移动设备故障矩阵。
- **文档与发布面**：中英文会话和设置指南补充保存失败、Windows 导入阻断的操作说明，首页和演示没有相关步骤需要改动。站点检查 126 页、713 个本地链接及图片、22 对双语截图通过，128 个生成模块不含内部清单。发布面与品牌审计通过，不代表已公开附件。
- **T21**：交接副本显式选检 44 个代码与工作流文件，再加 6 个文档文件，共 50 个文件选中 14 项，无缺测试阻断。`check:policy` 初验 1,357 项通过，叠加并行标题与路由后 1,396 项通过，均有 12 项跳过。这不是远端审批或运行结果。
- **候选未冻结**：并行主线在复验期间合入了本清单初稿及其他工作。对账时本地 HEAD 为 `06b2cc1586cff4f7dfe2cd7e0c88386c008079a3`，本地跟踪主线为 `986f5458da1d2f94a07e637c905b76f41ac79e96`。两个引用不是本批的 head/base，不能套用上述通过数。交付仍缺干净候选、完整桌面与服务端检查、原生打包、Agent 与 harness 专项、增量覆盖及远端证据。

### 第二轮：重启、并发写入和单目标重跑

**范围**：本地 `HEAD` 和跟踪引用 `origin/main` 均为 `18e411ea9a27b8a3df23582e399ec9b95918b342`。v0.7.7 → v0.8.0 为 2,477 文件，v0.8.0 → 本轮 HEAD 为 1,740 文件，v0.7.7 → 本轮 HEAD 直接比较为 826 提交、3,326 文件；跟踪主线到 HEAD 无提交差异。本批另在独立检出中叠加 54 个工作区文件（含 7 个文档、2 个未跟踪源码或测试），未混入并行产品改动。它不是干净的交付 SHA，也不是对远端实时状态的确认。

**标签对照**：S1 的双目录导入入口在 v0.8.0 后出现。S2、S3 在 v0.8.0 改键后可达；S4 的整项写回、S5 的目录抵扣、S6 的重复分诊规则、S7 的直接路由缺口在 v0.7.7 已有相应代码。R1 与 R3 的通配收集和仅检查配套文件存在也早于本轮，R1 与精确回执的冲突按当前流程复现。R2 的 v0.8.0 安装包已固定，逐目标选择前序的风险来自后续通用流程。静态对照不代表旧版本都跑过同一反例。

| 入口 | 复现的失败 | 修复与失败恢复 |
| --- | --- | --- |
| S1 · T04～T06 | 等待锁或暂存时回执、归属标记变化，缺主会话仍有子树，发布后出现额外 WAL；旧源归档后异常回执仍允许启动。 | 写入目标前、替换 provider 前和接受前重查意图；复核来源、目标摘要与 SQLite 配套文件。两种启动入口拒绝缺失、损坏、未来版及成员重复、大小写冲突、乱序的 v2 回执；完整归档且回执有效时仍可启动。只恢复有 pending 及本次复制证明的临时硬链接，其他冲突不覆盖、不补写。 |
| S2～S4 · T07～T09 | 清理标签时忽略旧全局版本键，原生防休眠调用期间版本变化；编辑、清空和刷新会话会覆盖另一窗口新增、更改或清空的选择，草稿转会话会丢扩展字段。 | 拒写未来或非法版本，异步保存失败时回滚 host。重读会话记录，仅合并本次涉及的键；移动时保留来源及目标扩展。会话 store 新增 6 个失败反例，修后该文件 26 项通过。不保证同一键跨窗口并发写入的原子性。 |
| S7 · T12 | 关闭依赖图后，单改标签行为或旧偏好迁移入口加对应测试均漏选。 | 两个写入口直接选择持久化专项，4 个失败反例转绿；无图选检均为 `selectedBy=path`，纯样式不扩大。 |
| R1、R2 · T15～T17 | 重跑可能留下同名归档；旧报告、错误的前序来源、移动的标签和上传后的草稿变化无法仅靠文件名或首次响应辨认。 | 用成功分片的制品 ID、归档摘要和 attempt 取件，核对报告与分片。正式暂存要求 Windows 的 `source` 和其他目标的 `previousReportedVersion`，旧离线报告仍可读。写前核对标签，上传后按 ID 复核草稿及附件；不一致不签发回执。复核人从同一个回执包取证，不手工拼接同名分片。 |

**本轮实测**：

- `check:persistence-upgrade` 36 组成功退出，末组桌面 22 文件、711 项通过。Electron 启动 48 项、冷恢复 24 项通过。按平台跳过或被过滤的用例不计通过。
- `check:policy` 61 文件、1,407 项通过，12 项跳过，隔离清单为空。包括实际执行汇总脚本、模拟制品 API、单目标重跑、草稿状态变化及回执指引。未安装 `actionlint`，尚未在 Actions 上验证矩阵输出合并与跨 attempt 取件。
- 显式文件清单与指定 `PR_BASE_REF` 的 Git 选检输出相同：54 文件选中 14 类检查，无缺测阻断。renderer、Electron 类型检查通过；对本批 24 个根源码、脚本及测试文件做定向 TypeScript 诊断，未发现错误。选检和定向诊断不等于 14 类检查全部通过。
- 在另一副本叠加并行的 SQLite 参数、审批元数据、夜间诊断等改动：W1 加安装桥接 6 文件、139 项通过、3 项原生跳过；PR、分诊、发布、恢复及本地命令映射 5 文件、193 项通过。没有验证整个混合工作区。
- 发布面、品牌策略及站点检查通过。126 页、713 个本地链接和图片、22 对双语截图通过检查；两种语言的贡献指南都包含回执取证步骤，128 个生成模块均未包含内部清单。

### 第三轮：独立复审与交付

交付起始基线为 `18e411ea9a27b8a3df23582e399ec9b95918b342`，与第二轮标签对照一致。并行线先交付了适配器依赖与契约回放。本批在独立工作树重放，前后补丁等价；另有未提交改动的共享工作区不作为候选。

- **实际推送**：`base_sha` 为 `9f71c6dad1e0757d9ca9c541e834712ba36fb6de`；`head_sha`、`tested_sha` 和 `candidate_sha` 均为 `f5846f2c751613b8bc118e5e0f533f2f1fe36410`。维护者快进直推单个提交，核对暂存清单、干净工作树、远端 SHA 和 [Actions 检出与选检](https://github.com/LiuGuangHS/EchoFlow-AgentMates/actions/runs/52381838561/job/162024098371)，不走 PR 标签审批。
- **分段对照**：v0.7.7 → v0.8.0 为 251 提交、2,477 文件；v0.8.0 → 代码候选为 578 提交、1,764 文件；v0.7.7 → 代码候选直接比较为 829 提交、3,334 文件。实际推送 56 文件（+3,513 / −670），包括会话创建入口与回归，不包含并行线的两个提交。
- **复验**：真实基线与候选分别回放 18、25 项。干净检出选中 14 类、无缺测阻断，与远端相同。集成后 `check:policy` 1,415 项通过、12 项跳过，隔离清单为空；未安装 `actionlint`。本地 `check:adapters` 1,314 项通过。共享目录另做创建页、会话选择、迁移和设置联测，294 项通过，不作为干净候选的证据。

| 范围 | 复审发现与处理 | 验收边界 |
| --- | --- | --- |
| S1 | 最后锁检查或目标校验期间仍可新增子会话。先验目标，再枚举源并确认回执和读锁。旧 v1 已接受回执的无界面启动在协调锁内恢复中断的检查，不接管活跃进程。 | 注入晚到子文件、WAL、意图变化及失锁均未签发回执；不是跨进程原子性或原生断电证明。 |
| S2、S7 | 复制失败后编辑单个会话会遮蔽其余旧选择。旧创建请求也可能清掉另一窗口的新草稿。保存前重读可迁移记录，按本次键合并；创建时一次保存转移结果，失败保留草稿。 | `EmptySession.tsx` 单改即可选中持久化专项，真实页面回归也纳入执行。 |
| R1、R2 | 旧候选没有新的冻结与暂存工具，改用工作流提交的工具和锁定依赖。收集时记录六份报告原始摘要，写入前和签发回执前复核。 | 两种签名模式下，正式重跑可对完全一致的草稿只读补发回执；缺件、替换报告、说明或摘要变化均阻断。不删除附件，不重放上传。 |

**本地证据**：`check:persistence-upgrade` 36 组成功，末组桌面 23 文件、840 项通过，其中创建页面 122 项、会话选择 33 项。根定向覆盖 139 项通过、3 项平台跳过，桌面定向覆盖 381 项通过。按仓库增量规则合并两份 LCOV，17 个生产文件覆盖 374/374 个新增可执行行（阈值 90%）；不等于全仓覆盖率。renderer 与 Electron 类型检查、定向 ESLint 通过。T22、T23 仍需同批真包、实机和单独授权，未执行签名或发布。

**远端证据**：[PR Quality](https://github.com/LiuGuangHS/EchoFlow-AgentMates/actions/runs/52381838561) 的策略、桌面两分片、服务端三分片、移动端、适配器、provider、聊天、Agent 流程及端到端、harness、Linux 原生打包、持久化和文档任务均通过。[覆盖率报告](https://github.com/LiuGuangHS/EchoFlow-AgentMates/actions/runs/52381838561/job/162024387689) 的五个套件均通过，按推送前 SHA 显式比较，仅含已提交代码，增量 374/374，与本地一致。该报告不替代 Swift 或实际安装验收。

**历史门禁更正**　`f5846f2c7` 的 [Swift 任务](https://github.com/LiuGuangHS/EchoFlow-AgentMates/actions/runs/52381838561) 共三次在 macOS ARM64 队列取消。该运行的汇总失败，独立 [CodeQL](https://github.com/LiuGuangHS/EchoFlow-AgentMates/actions/runs/52381838487) 成功。后续 `7463aee69` 的 Swift 已实际通过。第四轮以新候选的运行记录判断 T21。

### 故障处理与放行

| 观察 | 预期状态与最小接手动作 |
| --- | --- |
| 旧端仍写、快照句柄失效或获取被取消 | 不接受、不授予写入者；关闭旧端，保留源和历史，由存储负责人在 T22 确认锁释放。 |
| 复制中断、写入 provider 后中断、切换回执前成员变化 | 保留 pending，拒绝普通写入。仅在原意图、来源及已写结果均可复核时续作；冲突、未知版或证据缺失转人工，不删除标记。 |
| 已接受后重启、目标被主动清空 | 只核对来源和回执，不补写目标；异常保留双方及证据。仍需覆盖回执更名附近的原生断电边界。 |
| 准备合入或暂存 | 集成人在真实交付基线上重算 T01、T20、T21。发布负责人另核对完整候选、签名模式、冻结前序、六份报告、实际清单和空草稿。只有正式重跑且整批一致时可只读补发回执；有差异先对账，禁止覆盖。 |
| 准备声明升级合格或已发布 | 原生负责人按 T22、T23 提供 Windows ARM64、x64 及其余四目标证据；维护者另行授权发布后再按 T24 核实公开附件及更新源。 |

## 先做什么，何时停止

| 优先级与问题 | 负责人 | 任务 | 放行条件 |
| --- | --- | --- | --- |
| P1 · S1 双目录漏收子会话 | 存储 | T04 → T05 → T06 | 无法证明一致时不接受；旧回执不触发再导入；未实机验证不宣称 Windows 升级合格 |
| P1 · S2 恢复更早的偏好 | 桌面 | T07 | 同时存在两代旧值时采用 0.7.7 的有效值；当前选择及已清空状态不被覆盖 |
| P1 · S5 辅助文件抵扣测试 | CI | T10 | 不能独立执行的文件不抵扣；合入前按修正规则重算真实候选 |
| P1 · R1 暂存与回执集合不一致 | 发布 | T14 → T15 | 任一集合差异在首次修改远端发布状态前被拒绝 |
| P2 · S3 防休眠被关闭 | 桌面 | T08 | 对比旧值与启动后 host 实际收到的布尔值 |
| P2 · S4 编辑降级未来数据 | 桌面 | T09 | 未知版本零写入；同版只更新编辑字段 |
| P2 · S6 分诊误报或漏报 | CI | T11 | 提示与正式审批不矛盾；证据不足时指向正式结果 |
| P2 · S7 单改持久化入口漏选 | CI | T12 | 实际写入口独立触发升级专项，纯样式不扩大范围 |
| P2 · R2 六目标前序可能漂移 | 发布 | T16 → T17 | 一个冻结前序，六份报告一致；重跑不能换包 |
| P2 · R3 macOS 更新材料可能错配 | 发布 | T18 | 最终 ZIP、DMG 分别与自己的 blockmap 对应 |

**排期与分工**：T01 → T02 后，先并行启动 T04、T07、T10、T14；集成人同时做 T03。各线先交付最小反例和前后结果，再做同线后续任务。T13 与 T16 先约定证据字段；T19～T21 汇总离线与候选证据；T22～T24 单列原生和发布验收。可分批评审，不要求把累计差异整批推送。

**共享文件**：存储线独占 `src/services/storageMigration.ts`；桌面线串行改 `desktop/src/lib/persistenceMigrations.ts`；CI 线串行改 `scripts/pr/change-policy.ts`。发布线独占 `.github/workflows/release-desktop.yml`、`scripts/pr/release-workflow.test.ts` 和 `desktop/scripts/verify-desktop-upgrade.ts`，T03、T13 的修改需求交该线排队。`scripts/quality-gate/persistence-upgrade.ts` 由 T19 统一更新。安装、构建、完整门禁仅由集成人串行执行。

### 全局约束

- 每项修复先在未修候选执行最小反例，再改实现，用同一输入复验并跑相邻通过用例。若已修复，附当前行为和覆盖证明，不为凑任务重复改代码。不能拿环境故障作预期失败。
- 测试使用独立临时 `HOME`、`CLAUDE_CONFIG_DIR`、项目目录、假凭据与 mock/回环。服务沿用仓库 sandbox 及真实状态写入检测。成功、失败、取消均释放进程和锁，只清理本次临时数据。
- 旧源、未知字段、未涉及的设置与用户后续修改必须保留。未知未来版不写回，接受状态不明不重放。回退代码不等于回退用户数据；不得自动清标记、覆盖原件或恢复已删除目标。
- 选检报告不代表执行；离线 fixture 不代表原生、签名或发布。P1 未关闭阻断上表对应环节；P2 逐项验证，若不适用须列出版本、平台、依据及确认人。未执行、跳过、受阻均不得记为通过。
- 前两轮止于本地修复与隔离验证。代码交付按根规范和当次用户授权执行；本清单本身不授予权限。原生实机操作、签名、发布、真实模型额度、移动依赖安装与交付、设置或权限变更、处理真实用户数据须另获明确授权。

### 五类容易漏掉的输入

| 输入 | 用户应看到的结果 | 负责验证 |
| --- | --- | --- |
| 已复制主会话后才新建子文件，或同路径等长替换 | 不出现虚假的迁移成功 | T04～T06、T22 |
| 完成标记已写、用户随后清空；旧目标曾经被误迁 | 不偷偷恢复旧选择，也不批量改回 | T06～T08 |
| 页面打开后另一窗口写入扩展字段或升级格式 | 保留最新无关字段；不支持的版本拒绝保存 | T09 |
| 只改 helper、删除测试、重命名旧侧、标签变化或最小写入口 | 该阻断的仍阻断，该选中的仍选中 | T03、T10～T12 |
| 同名旧包、额外附件、新版恰在矩阵中途公开、单目标重跑 | 整批可追溯到同一候选、前序和最终字节 | T14～T18、T23 |

## 一、固定候选与证据

规划快照为 2026-12-28 的本地 Git 对象，不代表远端实时状态。

| 角色 | 完整 SHA | 用途 |
| --- | --- | --- |
| v0.7.7 | `a577f7c04557e9f143b2dccda88710da59e7bc49` | 用户升级对照；不能替代 PR base |
| v0.8.0 | `ccbbca5c80c8bcc4c62426b262c62fc94d96ec8a` | 区分标签内行为与标签后改动 |
| 反例审查点 | `f8232b77826a3d18733593b5e0b215a713e85333` | S1～S5、S7、R1 有离线反例；S6 为分诊静态对照与策略实测；R2、R3 为静态风险 |
| 本地跟踪主线 | `4f07ad9c6f547b7aa4ec5aba4341e1402cec7c8c` | 规划时已是 HEAD 祖先，旧冲突预演不再是待办 |
| 规划 HEAD | `3c6e407f88dcd53e9ecf2d51104e2e285b133911` | 对 v0.7.7 累计 817 提交、3,308 文件；对上述主线独有 151 提交、556 文件 |

### T01 · 划定本批范围｜集成｜前置：无

- [x] 用 `git status --short --branch`、`git diff --cached --stat`、`git rev-parse HEAD origin/main` 和 `git merge-base origin/main HEAD` 记录实际引用。规划时另有 19 个未暂存文件及未跟踪 `fixtures/702110.json`，未经归属确认不纳入、不重置。
- [x] 分列 `git diff --stat v0.7.7 v0.8.0`、`git diff --stat v0.8.0 HEAD`、`git diff --stat origin/main...HEAD` 及工作区差异。用实际交付 base 重算第三项，标出每个问题在标签、主线、候选上的可达性；文件数不可逐段相加。
- [x] 在隔离的干净候选上记录交付起始基线、`base_sha`、`head_sha`、`tested_sha`、`candidate_sha` 和目录状态。获推送授权后先同步远端引用，审查全部待推送提交；混有其他任务时从远端基线隔离本批，不直接推送本地累计提交。引用移动后重新核对范围、选检和适用审批。

### T02 · 排除环境假失败｜集成｜前置：T01

- [x] 核对 `command -v bun`、`bun --version` 与 `package.json#packageManager`，确认临时 HOME 下仍使用已安装的 Bun 1.4.3 和 Node。准备锁定依赖，联网准备与离线执行分开，禁止测试阶段自动下载。
- [x] 核实 `jq --version`，有 `actionlint` 时记录版本。前次 578 通过、2 项缺 `jq` 失败、1 项 PowerShell 跳过，只作历史线索。无真实 `jq` 时将相关复验移至具备工具的环境，不伪造输出。
- [x] 分别记录能执行的测试组和环境缺口。缺少原生 Windows 时将 PowerShell 项转 T22；不让单一平台缺口阻塞其他离线反例。记录依赖、环境、隔离目录归属及清理结果。

### T03 · 复验已合入的主线规则｜集成｜前置：T02

- [x] 对照 `AGENTS.md`、`CONTRIBUTING.md`、中英文 `docs/internals/contributing.md` 与 `.github/workflows/pr-quality.yml`。只核查合并结果，不重做旧快照冲突，不把维护者例外当成本批授权。
- [x] 跑下文 **G0**，复验 3,000 路径和草稿查询两项历史失败。对相关 push、普通 PR 与 `run-coverage`、审批标签添加/撤销、缺基线或首次引入样例分别记录实际选择和退出状态。
- [x] 确认相关 push 使用 `before`，需要报告的 PR 使用 base SHA；普通 PR 的覆盖率仍为提示项。存在基线样例时回放旧样例及当前样例，相同内容可去重。区分合法首次无样例与指定 SHA 无法解析，后者不得静默算通过。

## 二、Windows 双目录升级

### T04 · S1 隔离源范围并证明停写｜存储｜前置：T02

- [x] 在 `src/services/storageMigration.windowsSplit.test.ts` 用 `scripts/quality-gate/package-smoke/windowsSplit.ts` 的 `seedWindowsSplitProfile` 建双索引。让源停写探针拒绝，记录旧分支探针未调用却返回 `ready` 的现象；保留原有禁止整根搬迁的成功用例。
- [x] 沿 `desktop/electron/services/desktopStorageStartup.ts` 和 `src/services/storageStartup.ts` 追到 `importWindowsSplitProfile`。核对 `StorageMigrationHooks.assertQuiescent`、`src/services/storageMigrationValidation.ts`、`src/server/migrationInventory.ts` 和 `src/server/migrationInventoryWindows.ts`，确定可证明停写的最小归属集合和证明有效期。
- [x] 在取得目标锁后、复制前验证来源，直到接受前仍须能证明一致。若现有探针仅支持整根，先补有界探针或等效快照证明；证据不可用、旧端仍写或取消时不授予 writer、不生成成功回执。不得接管整个共享目录。
- [x] 跑 **W**：独立安装共存、无关外部文件、缺失来源、正在写和未知状态分别断言；正常路径仍保留原命名空间、活动 provider 及未归属数据。

### T05 · S1 冻结成员并在接受前重新枚举｜存储｜前置：T04

- [x] 在 `hooks.permissions.preserve` 中新增 `projects/example/<session>/subagents/agent-late.jsonl`。记录首启及重启的状态、源和目标成员及回执。旧反例是源仍在、目标缺件却已接受，不是原件被删。
- [x] 在 `src/services/storageMigration.ts` 统一 `splitInventory`、`indexedSessionFiles` 和 `splitDigest` 的比对范围。冻结索引及配套 SQLite 文件、桌面状态、归属主会话和子目录的相对路径、身份与内容摘要，明确排序及重复路径处理。
- [x] 在 `pending.json` 转 `accepted.json` 前从活动源重新发现成员，并复核目标复制结果；不能仅遍历旧清单或再次读取暂存副本。新增、删除、等长替换、链接变化、WAL 变化均应停止接受并保留可诊断状态。
- [x] 跑 **W** 验证源不变时完整读回，源变更后首次及重启均不把残缺副本当作成功；另测无关目录变化不扩大收养范围。

### T06 · S1 兼容回执和中断恢复｜存储｜前置：T05

- [x] 给 `src/services/storageMigration.windowsSplit.test.ts`、`src/services/storageStartup.migration.test.ts` 增加 v1 `pending`、v1 `accepted`、两者冲突、未知版本、缺失/损坏回执及目标已主动删除的 fixture。
- [x] 为新清单定义独立回执版本，保留旧摘要解释。旧 `pending` 只有在能验证原意图、来源和已写部分时才可续作；旧 `accepted` 只读诊断，不据旧源补写或回滚目标。未来版本和冲突保留原件，停在可人工核对的状态。
- [x] 在复制中断、写 provider 后取消、切换回执前源变化和接受后释放锁报错时复验重启。通过 `desktopStorageStartup.test.ts` 与 `desktopStorageColdRecovery.test.ts` 复验重启和并发第二启动：无双写、无死锁、已接受后不重放，原件不变。
- [x] 跑 **W** 并交给 T19 收录必要用例；交 T22 一份“故障点 → 预期状态 → 可恢复动作”对照，不将模拟 `win32` 记作原生证据。

## 三、桌面偏好与写回

### T07 · S2 校正两代旧值的优先级｜桌面｜前置：T02

- [x] 对照 `v0.7.7:desktop/src/lib/persistenceMigrations.ts` 的 schema 9，分别为 `open-tabs`、`session-runtime` 建 A=`echoflow-code-*`、B=`cc-haha-*`、C=`agentmates-*`。在 `persistenceMigrations.test.ts` 断言仅 A → A、仅 B → B、A+B → B、A+B+C → C。旧反例为 A+B → A。
- [x] 只调整 `src/shared/brandCompatibility.ts` 和 `desktop/src/lib/persistenceMigrations.ts` 中这两项的来源判定。有效值按 C、B、A 选择；优先来源存在但损坏、未来版或归属不明时保留原件并报告，不自动退到更早值。若改共享映射，同批新增 `src/shared/brandCompatibility.test.ts`，用 `bun --no-env-file test ./src/shared/brandCompatibility.test.ts` 核对 `getLegacyDesktopStorageKeys` 的两项顺序及无关映射不变。
- [x] 在 `desktop/src/lib/legacyPreferenceMigration.test.ts` 核对 `copyLegacyPreference` 的 `pending`、`retry`、完成标记和首次写失败。只有确认写入未发生才重试；完成后主动清空、此前误迁和已修改 C 的用户均不自动补写。
- [x] 跑 **D1**，在 `persistenceHydration.test.tsx` 断言实际打开的标签页与会话选择。连续两次迁移、重启后均一致，A/B 原始字节不变；不以 `completed` 单独判定成功。

### T08 · S3 先迁移防休眠再补默认值｜桌面｜前置：T07

- [x] 在 `desktop/src/lib/persistenceMigrations.test.ts` 覆盖旧键 `cc-haha-prevent-sleep-while-running` 为 `1`、`0`、缺失、非法，当前键存在相反值及存储失败。旧反例为旧 `1`、新键缺失，迁移两次都读到 `0`。
- [x] 在 `persistenceMigrations.ts` 的 `PREVENT_SLEEP_STORAGE_KEY` 专用步骤先执行按键复制，再按既有规则规范化，加入 `handledKeys` 防止通用逻辑再次处理。已有有效当前值优先；读写失败不标成功，不推测既存 `0` 是误迁。
- [x] 跑 **D1**，从 `desktop/src/App.tsx` 的恢复入口核对 `desktop/src/stores/powerSettingsStore.test.ts` 中 host 收到的开关值、失败回滚与重启读回。旧设置开启时实际调用为 `true`。

### T09 · S4 让保存路径也保护未来版本｜桌面｜前置：T08

- [x] 在 `desktop/src/lib/tabBehavior.test.ts`、`desktop/src/pages/settings/TabBehaviorSettings.test.tsx` 走“迁移 → 打开设置 → 修改恢复开关 → 重启”。复现 v2 被写成 v1、上限 8 变为 `null`，以及 v1 未知字段消失。
- [x] 修改 `desktop/src/lib/tabBehavior.ts` 与 `desktop/src/stores/tabBehaviorStore.ts`：让 `setBehavior` 把本次 `Partial<TabBehavior>` 交给保存层。保存前重新读取全局版本和键记录，区分缺失、损坏、读失败及未来版；可写时仅合并编辑字段，返回实际落盘状态供 store 更新。
- [x] 在 `TabBehaviorSettings.tsx` 验证失败时不显示已保存，必要时沿用已有只读或错误提示。覆盖打开后另一窗口写入上限、扩展字段或升级格式，以及 `setItem` 失败；未知版零写入，兼容版其他字段不变。重读不能当作跨窗口原子事务证明。
- [x] 跑 **D2**；涉及可见改动先按 `DESIGN.md` 核对五语言、键盘操作和可达性，补设置页交互证据。不触碰无关聊天与布局工作。

## 四、回归门禁和基线

### T10 · S5 对齐回归资格与执行器｜CI｜前置：T02

- [x] 在 `scripts/pr/change-policy.test.ts` 和 `scripts/pr/selection-regressions.test.ts` 固定真实路径：`src/server/services/sessionService.ts` 单独或加 `src/server/__tests__/helpers/offlineFetch.ts` 都应提示缺测试；加 `src/server/services/sessionService.archivePagination.test.ts` 可满足同区资格。
- [x] 对照 `scripts/pr/bun-test-filter.ts`、`scripts/pr/run-server-tests.ts`、`scripts/pr/run-desktop-checks.ts`、`desktop/vitest.config.ts` 和各 adapter 的执行入口。收紧 `scripts/pr/change-policy.ts` 的 `missingTestSignals`，按区域复用发现规则，不因目录名为 `__tests__` 就认可，也不把一个执行器的模式套到所有区域。
- [x] 反测 helper、fixture、已删除、重命名旧侧、隔离项、跨 adapter 和仅普通团队测试的 SiHub 变更。候选存在性与静态资格在选检时判定；实际收集、跳过及执行数在任务结果中核对，未执行不能作为行为证明。
- [x] 跑 **G1**，重放基线和候选样例。保留 server、其余 `src/`、桌面、各 adapter 分区、SiHub 专项和 `allow-missing-tests` 留档机制。不能把改掉旧期望当作修复。

### T11 · S6 分离区域标签与审批提示｜CI｜前置：T10、T03

- [x] 在 `scripts/pr/pr-triage-workflow.test.ts` 对照正式策略：非所有者改 `src/services/storageMigration.ts` 及其同名测试，不应仅因区域标签要求 CLI 审批；改 `src/server/services/echoFlowSiHubOAuthService.ts` 加 `src/server/__tests__/teams.test.ts` 仍缺 SiHub 专项。
- [x] 调整 `.github/workflows/pr-triage.yml`，按事件 `base.sha` 读取可信 CODEOWNERS。区域用于分类，审批以 `scope-plan` 为准；不能可靠判断时指向正式结果，不再复制一套审批规则或宣称放行。
- [x] 跑 **G1**，覆盖 base 分支移动、删除、重命名与元数据不全。`pull_request_target` 只读取可信 base 元数据，不执行 PR head、不安装其依赖、不向其暴露凭据。验证标签更新不会取消正在运行的代码检查。

### T12 · S7 补持久化单入口选检｜CI｜前置：T11

- [x] 在 `scripts/pr/change-policy.test.ts` 与 `scripts/pr/selection-regressions.test.ts` 用依赖图开启的真实路径记录四组选择：`desktop/src/stores/tabStore.ts` 单独、加同名测试、再混入 `desktop/src/lib/tabBehavior.ts`、仅样式。旧反例第二组为 `desktop=true`、`persistence=false`。
- [x] 在 `scripts/pr/change-policy.ts` 的 `persistencePrefixes` 补实际布局写入口；逐个核对本批其他存储形状变更，只有可指出写入行为及相应回归的入口才扩围，不提升整个 UI 目录。
- [x] 跑 **G1** 和 `bun run check:impact --json --files desktop/src/stores/tabStore.ts,desktop/src/stores/tabStore.test.ts`。前三组均应选升级专项，纯样式不因本规则触发；分别核对 `selectedBy`、缺测试信号及 T19 实际执行名单。

### T13 · 分开用户升级基线与覆盖率基线｜集成、发布｜前置：T03

- [x] 对照 `.github/workflows/nightly-quality.yml` 和 `scripts/quality-gate/coverage.ts`。用 `git describe --first-parent --tags --abbrev=0 --match 'v[0-9]*.[0-9]*.[0-9]*' v0.8.0^` 回放本地图：返回 v0.7.2，不是用户升级对照 v0.7.7。这符合现行第一父系规则，不是规则故障。
- [x] 在 `scripts/pr/release-workflow.test.ts` 建“上一正式版仅经第二父系合入”图，在 `scripts/pr/release-recovery.test.ts` 运行汇总步骤。报告并列 `coverage_base_sha`、`previous_release_sha`、`candidate_sha`、两份差异范围与来源；不能把任意可达 tag 视作正式版。与 T16 一致使用经确认的发布身份。
- [x] 跑 **G0** 和 `bun --no-env-file test ./scripts/quality-gate/coverage.test.ts`，区分干净候选、仅本地改动、显式基线、无法解析的引用。`PR_BASE_REF` 不代替 `COVERAGE_BASE_REF`；记录 `changedLines.scope`，保持 90% 增量要求和 0.5 个百分点回退窗口，不把未采集当达标。

## 五、发布制品与升级证据

### T14 · R1 定义可公开的精确集合｜发布｜前置：T02

- [x] 在 `scripts/pr/release-workflow.test.ts`、`scripts/pr/windows-installer-upgrade.test.ts` 复现：18 个制品 + 3 个未签名模式清单 + 1 个 `.AppImage.blockmap`，暂存选到 22 件，离线回执报 `Unexpected release receipt asset count`。只用临时假制品。
- [x] 以 `desktop/scripts/verify-desktop-upgrade.ts` 的 `targets(signed)` 为依据，按版本与签名模式生成制品名和去重后的 channel 名。若需跨入口调用，抽到 `scripts/` 下单一纯模块，工作流和离线验证共用；独立 fixture 固定预期，不能让同一生成器自证正确。
- [x] 跑 **R** 验证 Windows 4 件、macOS 8 件、Linux 6 件，共 18 件；另有 `latest.yml`、`latest-linux.yml`、`latest-linux-arm64.yml`，仅 signed 加 `latest-mac.yml`。未签名共 21、签名共 22，数量相同但名称不符也失败。

### T15 · R1 让暂存、上传与回执只用同一集合｜发布｜前置：T14、T03

- [x] 在 `.github/workflows/release-desktop.yml` 将中间文件、`upgrade-*.json` 证据和公开目录分开。保留构建可选输出，但不得流入公开目录；收集时先检查重复来源，不能靠同名覆盖去重。
- [x] 暂存前双向比较精确文件名、非空与摘要。用同一份已验证列表生成上传参数和 `desktop-release-receipt.json`，不再通配重新取件。单独核对既有修复模式和非桌面附件，不把常规桌面清单套到整份历史 Release。
- [x] 跑 **R**：逐项注入额外 blockmap、旧 ZIP、缺件、重名、错架构、清单错版及校验后替换。模拟远端写入并断言错误输入时调用数为零；两种合法集合均能在 `artifacts` 阶段往返。已有草稿不自动覆盖或清理。

### T16 · R2 矩阵前冻结上一正式版｜发布｜前置：T15、T13

- [x] 用两批本地发布列表模拟第 3 个目标之后出现新版本，确认 `scripts/quality-gate/package-smoke/previous.ts` 对非 0.8.0 逐目标解析可能选出不同版本。此为静态风险验证，不把 0.8.0 固定分支判为漂移。
- [x] 在 `release-desktop.yml` 矩阵前一次解析，复用 `selectUpgradePackages` 的资格判断。冻结候选 SHA、前序发布身份、版本、六个安装包名和摘要，产出可供 `evidence/previous.json` 读取的证据；0.8.0 仍严格使用 0.7.7 原包固定摘要。
- [x] 六个目标只读冻结输入。重试复用同一份，缺失或冲突时停止，不改查最新、不静默降到更老版本。跑 **R** 覆盖草稿、预发布、同名重复、缺架构、摘要变化和单目标重跑；新增正式版不改变已冻结结果。

### T17 · R2 暂存前核对六份升级报告｜发布｜前置：T16

- [x] 在 `scripts/quality-gate/package-smoke/upgrade.test.ts` 与 `scripts/pr/release-workflow.test.ts` 添加缺失、重复、混用候选或前序、换包同名、其他 run、未来 attempt、重启未读回历史的报告。
- [x] 聚合时按 `desktop/scripts/verify-desktop-upgrade.ts` 的 `smoke` 语义核对六个唯一目标：候选 SHA、版本、新旧摘要、前序版本、重启读回及 `runId` 一致。按现行 `runAttempt <= run_attempt` 允许同一 run 的有效旧分片，不能仅校验文件非空或强求所有 attempt 相同。
- [x] 跑 **R**：有效单目标重跑可与未变分片合并，任何证据不符在修改草稿前阻断，输出目标、字段及预期来源。归档清单、六报告和对应回执，不混入公开资产。

### T18 · R3 验证 macOS 最终包与 blockmap｜发布｜前置：T17

- [x] 在 `scripts/quality-gate/package-smoke/index.test.ts` 和 `scripts/release-update-metadata.test.ts` 构造 ZIP/DMG 对应样例、同名旧图、跨架构互换、损坏以及封装后包内容变化。先证明仅查存在性或包本体不足以发现错配。
- [x] 对照 `scripts/refresh-windows-update-metadata.ts`，用项目锁定的生成工具在临时目录从最终包生成比对数据，核对图结构、分块长度与内容对应关系。由 `scripts/quality-gate/package-smoke/index.ts` 在最终封装后、汇总前验证；必要时复用到 `scripts/release-update-metadata.ts`。验证不得改写待验原件。
- [x] 跑 **R** 和 `bun --no-env-file test ./scripts/refresh-windows-update-metadata.test.ts`。两架构、两种包各自匹配，错误输入全部阻断；保留 Windows 校验、unsigned 不发 macOS channel、默认不开差分。真实 macOS 封装证据交 T23。

## 六、集成与授权后验收

### T19 · 持久化专项真正执行新回归｜集成｜前置：T06、T09、T12

- [x] 对照 **W、D1、D2** 与 `scripts/quality-gate/persistence-upgrade.ts` 逐项核对文件、过滤表达式、工作目录和执行器。双目录及 Electron 冷启动用例已列入，复核实际运行即可；核查并补齐 `tabBehavior.test.ts`、`TabBehaviorSettings.test.tsx`、`powerSettingsStore.test.ts` 等未收录的适用用例。
- [x] 串行执行 `bun run check:persistence-upgrade`，记录每个新反例实际执行数与结果。再以单独存储改动和单独桌面改动验证选检链，不能只在全量混合输入下验证。
- [x] 汇总旧源原字节、已接受后重启、主动清空、未来版拒写、故障重试和锁释放结果。任一读回不符则转回责任任务，不清理用户状态来换取通过。

### T20 · 核对剩余变更的真实入口｜产品各区、集成｜前置：T01、T02

- [x] 按 T01 的实际路径列“入口 → 变更行为 → 已有关联测试 → 缺口”。以下是剩余风险复核，不增列为已确认故障。可与四线反例并行梳理，集成检查由一人串行跑。
- [x] 对选中的聊天、SDK、IM 跑 `bun run check:provider-contract`、`bun run check:chat-contract` 及对应 server/adapter 用例。断线发生在接受前、接受后及状态未知时分别核对审批只消费一次、失败保稿、绑定不漂移、不重复发送。
- [x] 桌面核对重开、切换和跨进程状态；移动端用已有依赖和 fixture 核对重启、切网、取消及迟到回复。按影响面跑 `check:desktop`、`check:adapters`、`check:mobile`；缺真机或授权单列，不以 mock 代替。
- [x] 对照双语指南、官网、首页及版本化说明，跑 `bun run check:release-surface`、`bun run check:brand-policy`。区分已实现、已实测和已公开附件；无回执不写成已发布。

### T21 · 重算交付候选并核对证据｜集成｜前置：T10～T13、T15～T20

- [x] 每个独立交付批次先按其实际范围复验；整体结论须等全部适用前置完成。在干净候选上跑 `PR_BASE_REF="$base_sha" bun run check:impact --json`，核对路径、依赖扩展、审批和所有选中检查。标签变化重读审批，候选变化重新选检。
- [x] 串行跑 `bun run check:policy`，有 `actionlint` 时检查变更的工作流；按影响面完成 `check:native` 等检查。用 `COVERAGE_BASE_REF="$coverage_base_sha" bun run check:coverage` 或对应 Actions 报告核对范围、增量和回退值。WSL 不承担全量，完整验证由获授权的 Actions 执行。
- [x] 检查 `git diff --check`、`git diff`、`git diff --cached`、`git status --short` 与新文件。推送前对交付起始基线核对增量覆盖、补齐缺口并复验。未获交付授权时到此为止；无相应运行时，远端结论标记为未执行。
- [ ] 按授权路径留证：`Main delivery` 明列维护者快进直推 `main` 时，核对远端 SHA、推送前后范围和后台 CI，不要求 PR 标签；其他贡献或指定 PR 时，同步最新基线，记录 head/base、实际 checkout/merge SHA、一次有效审核、适用审批与最终 `pr-quality-gate`。两条路径均记 Actions 链接和所选 job 结果。

### T22 · 验证 Windows 普通用户升级｜原生验收｜前置：T21、同批真包和实机授权

- [ ] 按 [T28](backlog-delivery.md#t28准备-windows-升级测试) 独立核实新旧发布来源，先 ARM64 后 x64。分别以 `artifacts` 和 `windows-inputs` 校验回执、原包摘要及架构参数，使用一次性原生 Windows 环境，不用 WSL 结果替代。
- [ ] 普通用户走新装、旧版双目录、旧端仍写、独立安装共存、晚到子会话、中断和重启。核对旧卸载程序、原数据目录、会话树、provider、应用选择和用户主动清空；只在隔离测试机检查卸载后数据保留。
- [ ] 补跑 T02 跳过的原生 PowerShell 用例，保存每架构 `result.json`、`inventory.json`、`upgrade.json` 及日志。停写无法确认、恢复重复或任一架构缺证据均不认定 Windows 合格。

### T23 · 同批六目标安装与更新验收｜原生验收、发布｜前置：T22、同批真包和实机授权

- [ ] 补 macOS、Linux 的 x64/arm64，与 T22 合为六行。每行记录系统、架构、签名状态、包名、新旧摘要、新装、升级、中断恢复、重启打开工作台、历史读回与原数据保留。任一换包须重验对应目标及整批一致性。
- [ ] 分别验证 Windows 安装包和更新清单、macOS DMG/ZIP 及对应 blockmap、Linux AppImage/DEB/RPM 架构。unsigned macOS 只按手动更新验收，不把 ZIP 存在当自动更新可用。
- [ ] 依次核对 `smoke` 六份报告和 `candidate` 实机证据。离线校验器只校验证据，不执行安装、不独立证明来源可信。六行缺一或前序不一致时停止放行。

### T24 · 形成决策单与交接包｜集成、维护者｜前置：T21；发布结论另需 T23

- [x] 用下方模板按 S1～S7、R1～R3 逐项登记结论、证据和剩余阻断，分别给出“可合入 / 可暂存 / 可声明升级合格 / 可声明已发布”。未满足的阶段写明下一位负责人和最小补证动作。
- [x] 若仅完成本地或候选验收，到此停在相应阶段。仅在另获发布授权且正式流程完成后，才用 `published` 对照公开附件、更新源和同一回执，补实际下载与升级结果。本文不触发发布。
- [x] 异常时冻结当前证据。存储有歧义保留源、目标、回执并转人工核对；制品有歧义保留原草稿、附件 ID 和摘要。先对账，再决定能否续作；禁止静默覆盖或重放。

## 定向验证命令

在 T02 的隔离环境中从仓库根执行。修复前只运行该问题对应的文件，修复后跑整组。**W 包含 W1 和 W2**，两种执行器分开记录。预期是新增断言先因目标行为失败、修复后通过且原正例仍通过；无执行数、被过滤、跳过或依赖报错都不能算完成。

| 编号 | 命令 |
| --- | --- |
| G0 | `bun --no-env-file test ./scripts/pr/pr-quality-workflow.test.ts ./scripts/pr/release-workflow.test.ts` |
| G1 | `bun --no-env-file test ./scripts/pr/bun-test-filter.test.ts ./scripts/pr/change-policy.test.ts ./scripts/pr/selection-regressions.test.ts ./scripts/pr/pr-triage-workflow.test.ts ./scripts/pr/local-checks.test.ts` |
| W1 | `bun --no-env-file test ./src/services/storageMigration.windowsSplit.test.ts ./src/services/storageMigrationValidation.test.ts ./src/services/storageStartup.migration.test.ts ./src/server/migrationInventory.test.ts ./src/server/migrationInventoryWindows.test.ts` |
| W2 | `(cd desktop && bun --no-env-file run test --run electron/services/desktopStorageStartup.test.ts electron/services/desktopStorageColdRecovery.test.ts)` |
| D1 | `(cd desktop && bun --no-env-file run test -- --run src/lib/persistenceMigrations.test.ts src/lib/legacyPreferenceMigration.test.ts src/lib/persistenceHydration.test.tsx src/stores/powerSettingsStore.test.ts)` |
| D2 | `(cd desktop && bun --no-env-file run test -- --run src/lib/tabBehavior.test.ts src/pages/settings/TabBehaviorSettings.test.tsx src/stores/tabStore.test.ts)` |
| R | `bun --no-env-file test ./scripts/pr/release-workflow.test.ts ./scripts/pr/windows-installer-upgrade.test.ts ./scripts/quality-gate/package-smoke/index.test.ts ./scripts/quality-gate/package-smoke/upgrade.test.ts ./scripts/release-update-metadata.test.ts` |

原生与回执参数用 `bun --no-env-file desktop/scripts/verify-desktop-upgrade.ts --help` 核对。`artifacts` 只查制品；`windows-inputs` 只查安装输入；`smoke` 查构建阶段报告；`candidate` 查候选实机材料；`published` 查已发布记录。不得用前一阶段代替后一阶段。

## 需要维护者决定的边界

| 决策点 | 建议默认值 | 何时需要另行确认 |
| --- | --- | --- |
| 已经错误迁移或用户后来清空 | 只读诊断，由用户核对，不猜测原意 | 需要恢复工具或改写数据时，先明确范围、备份和人工恢复步骤 |
| 无法证明 Windows 源稳定 | 保留原件，停止接受，提示关闭旧端后核对 | 若要放宽共存边界或改变旧端支持范围，先评审数据风险 |
| 第一父系与上一正式版不同 | 保留两套比较并分别解释 | 变更基线、阈值、审批或必需检查须独立决策，不并入修复 |
| 是否公开额外制品 | 保持 21/22 件桌面集合，其他输出单独留存 | 增加公开资产前同步决定清单、上传、回执、升级器与兼容范围 |

日常进度按[项目交接](project-handoff.md#下次从这里接手)更新。以下字段用于专项验收，已有报告直接引用。

**专项验收记录** `任务 ID / 问题 ID / 负责人和复核人 / 适用版本与平台 / base、head、tested、candidate SHA / 反例输入和修复前结果 / 修复范围 / 命令、执行数、修复后结果 / 报告位置或 Actions 链接 / 通过、失败、受阻、未执行或不适用及依据 / 恢复办法 / 下一步和接手人`。涉及发布另附前序、覆盖率基线、签名模式、六目标摘要及回执身份；记录中不含真实配置、凭据或用户会话内容。
