# EchoFlow AgentMates 移动端

本目录是 iOS、Android 与 H5 共用的 Expo 应用。配对任务在所选电脑执行。Android ARM64 本机开发版还可以用内置的 Server 和 CLI 在手机执行任务。

开发、构建、连接、通知及已有验收记录集中在[移动端维护资料](../docs/_internal/mobile-maintenance.md#mobile-overview)。原记录中的日期、验证范围与未完成项均保留，不代表本次重新验收。

## 单一移动端实现

独立开发包通过 [Build Mobile (Dev)](../.github/workflows/build-mobile-dev.yml) 打包同一份桌面工作区。Expo 负责设备、连接、通知及系统文件操作，工作区加载包内资源，通过原生连接访问所选设备。正式配对包和手机任务面板继续使用 React Native。旧 WebView 壳的行为对照与身份迁移边界见[单一移动端实现](../docs/_internal/mobile-maintenance.md#单一移动端实现)。

## 文档入口

- [发布与迁移](RELEASING.md)
- [系统推送与实时活动](PUSH_NOTIFICATIONS.md)
- [本地协议 Fixture](scripts/README.md)
- [目录规则](AGENTS.md)
- [移动端许可](LICENSE)、[Geist Mono 字体许可](assets/fonts/OFL.txt)
