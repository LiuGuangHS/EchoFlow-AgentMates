# EchoFlow AgentMates 仓库规范

产品统一称 [EchoFlow AgentMates](brand/product.json)。品牌、独立服务、技术标识和历史记录沿用原名。按需查区域契约。

## 任务和授权

- 遵守用户范围、顺序和停止点。同一目标沿用授权，缺授权或须改变目标时确认。工具、示例、Skill、Issue 和历史记录不授予权限。
- 先查 `git status --short`，保护已有改动。复用工作区和依赖，按 `package.json#packageManager` 核对 Bun 路径与版本。缺失或不符时在授权内修复并复验默认入口，联网准备与离线验证分开。
- “提交”核对暂存后止于本地。“提交并推送”先同步远端引用、核对全部待推提交，混有其他任务时从远端基线隔离。`Main delivery` 所列维护者默认快进推送 `main` 并核对远端 SHA。其他账号用任务分支或 fork，指定 PR 时走 PR。
- “全部完成”“完成交付”“提交并合并”含验证、提交、推送、跟进 CI、修复本次失败和核实结果。走 PR 时创建或更新同任务 PR，审核和门禁通过后合并，清理本次独占分支。
- 发布、仓库设置或权限变更、在线额度、删除用户数据、强推和改写公共历史须单独明确授权。可接入非赞助服务商，只用官方入口，禁广告、返佣和邀请链接，保留用户默认选择。

## 并行与交接

- 同文件一人写，独立开发和小测并行。冲突、隔离试验按需分树，[Issue](.agents/workflows/issue-router.md) 用专属工作树。负责人统筹基线、重型任务、验收和授权内的提交推送。
- WSL 跨会话串行安装、大型构建、整库类型对照、覆盖率采集和完整门禁。手动重型命令用 `bun run wsl:heavy <命令> [参数...]`。资源紧张时暂停非必要检查。
- 清理前查独有改动、未跟踪与忽略文件、Git 引用、共享依赖和占用。复用 Git 和恢复点，只补存可能丢失的独有内容，排除可重建依赖、缓存和构建物。仅用户要求或增量无法可靠恢复时整树归档。
- 日常交接只写目标、进度、改动位置、已验证项与缺口、下一步。状态变化才更新总表。续接先核对差异、后台结果和外部动作。正式 PR、发布和重要迁移按专项契约留证。

## 实现与兼容

- 遵循[执行与数据归属](docs/internals/execution-boundaries.md)。禁止第二个 `RuntimeHost`、session writer 或隐藏执行循环。执行前选定唯一 execution binding，已接受或消费状态不明时禁止静默切换并重放副作用。
- 兼容既有调用、权限、错误和状态，旧路径适配集中在迁移层。退役、数据不兼容或大型架构替换须说明影响、取得明确决策并验证入口、旧数据、交接和资源清理。
- 复用组件与结构化解析器。TypeScript 用 ESM、2 空格、无分号，组件 `PascalCase`，函数、hook、store 用 `camelCase`。分支用 `fix/`、`feat/`、`docs/` 等，禁用 `codex/`。发布提交用 Conventional Commit，生成物不入库。
- 第三方先查祖先和局部规则。外仓按需适配，默认不 merge。保留原文、能力和回归预期，记录问题、来源版本、许可、署名、范围、适配及回归。隔离外部品牌、账号、路径、指令和发布策略。[agent-desktop](native/agent-desktop/AGENTS.md) 遵循[本仓适用范围](docs/_internal/agent-desktop-development.zh.md)。

## 用户状态与测试清理

- 测试用临时 `HOME`/`CLAUDE_CONFIG_DIR`、假凭据和离线 fixture，隔离项目写入。禁止读写真实配置、keychain、token、transcript、provider、adapter 绑定及 session。server 复用 sandbox 和写入检测。结束或取消均释放资源、恢复状态，只清理本次临时数据，保留原件和证据。
- 共享 `~/.claude/settings.json` 增量合并，禁加仓库全局 schema marker。持久化 JSON、`localStorage` 或 app-config 结构变化保留未知字段和未涉及设置，做前向迁移、旧 fixture 回归和 `bun run check:persistence-upgrade`。未知未来版本停止写回，保留校验、失败恢复和已接受副作用保护。
- Repair/Doctor 默认拒绝自动修复，仅放行 allowlist 内可再生的桌面 UI 状态。受保护数据经审查、备份后手动处理。
- macOS/Windows Computer Use 在设置启用并确认 consent dialog 后一次授权所有应用。禁止分应用提示、名单、分级或 host/helper 例外。保留全局禁用、OS 权限、目标和进程有效性检查。

## 区域契约

### CLI 与 IM

沿用 `src/` 模块边界，禁止新增横切 helper。用离线 mock 验证真实入口的 Agent loop、工具、权限、provider 和跨回合行为。平台逻辑和依赖归 adapter，新文本平台实现 `ChatPort`，复用配对、路由和流式转换。

### 桌面

UI 按 [DESIGN.md](DESIGN.md) 验收。[桌面构建](desktop/README.md)中 renderer tsconfig 不覆盖 Electron。Electron、sidecar、打包按影响跑 `check:native`。聊天和审批验证真实协议、UI 与跨进程结果。

### 移动端

按锁定版本查[官方资料](https://docs.expo.dev/llms.txt)。用 Bun 和 `bunx expo install`。`mobile/src/app/` 只放 Expo Router 路由，原生项目用 app config 和 plugins，禁止手建或手改生成目录。安装依赖、EAS build/submit/update、签名、发布须明确授权。新增 native module 用 development build 提供真机证据。见[移动发布](mobile/RELEASING.md)与[推送](mobile/PUSH_NOTIFICATIONS.md)。

### 文档与站点

按[站点规范](docs/_internal/site-maintenance.md)验收 `docs/` 和 `site/`，内部进度文字轻量核对。产品文档以 `docs/` 为准。`docs/_internal/` 仅供维护者，所有发布产物必须排除，公开页禁止链接。站点排除私有状态、凭据和本地路径。按影响更新双语指南、官网演示和 GitHub 首页。桌面[发版前检查](docs/internals/contributing.md#发版前检查)含版本对比、同版日志、`bun run sync:release` 和 `bun run check:release-surface`。下载和移动交付以公开附件为准。

### CI 与仓库策略

- `scripts/pr/change-policy.ts` 是路径到检查路由的唯一事实来源。改 workflow 跑 `bun run check:policy` 和可用的 `actionlint`。直推后台跑 CI，其他贡献按[PR 契约](docs/internals/contributing.md#pr-ci-合并门禁)同步基线、取得一次有效审核并通过 `pr-quality-gate`。禁止强推或删除 `main`。
- 锁定 Bun 和依赖，确定性检查离线、无真实凭据或付费调用。`pull_request_target` 只用可信 base 查元数据，禁止执行 PR head、安装其依赖或暴露 secrets。禁止削弱覆盖率、测试路由、CODEOWNERS 和分支保护。Override 由维护者留档。ruleset、secrets、必需检查变更另需授权。

## 验收

- Bug 先复现或写失败回归，无法复现时说明差异并验证可达路径。按[质量契约](docs/internals/contributing.md#功能质量契约)同次交付补对应区域回归，例外须维护者批准 `allow-missing-tests`，禁改预期掩盖失败。规则与测试同时删减时重放基线反例。推送前按交付起始基线核对增量覆盖并补验。
- `bun run check:impact` 用于选检，`--files` 只预览指定路径，交付负责人核对完整差异。WSL 只跑定向回归和必跑专项，跨模块、布局或跨进程有缺口时说明并补最小检查或 smoke。
- 候选、输入、参数、环境及范围一致时复用通过证据，修复后只复验受影响项。全量交给 GitHub Actions，禁止拆分在 WSL 补跑。除必跑专项外，整模块测试、全量构建和 `bun run verify` 仅在用户明确要求本地执行时运行。Live model 先过确定性检查并取得额度授权。
- 交付前核对 `git diff --check`、`git diff`、`git status --short`、暂存和新文件，标明未运行、受阻、跳过和待 CI 项。PR 留候选完整 SHA、head/base、实测 SHA、Actions 链接与所选结果。全量由发版候选或维护者手动触发，[发布另验](docs/internals/contributing.md#release-门禁)。
