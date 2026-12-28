function home(title, lines, separator) {
  return { title, lines, description: lines.join(separator) }
}

export const landingMeta = {
  zh: home('EchoFlow AgentMates — 本地优先的 AI 编程工作台', [
    '在本地项目里分派任务，逐行审阅代码，预览网页。',
    '电脑继续运行，手机扫码就能跟进和审批。'
  ], ''),
  en: home('EchoFlow AgentMates — A local-first workspace for coding agents', [
    'Run coding agents in parallel and review each diff in your local project.',
    'Preview the result on desktop and approve requests from your phone.'
  ], ' ')
}

export const downloadMeta = {
  zh: { title: '下载 · EchoFlow AgentMates', description: '下载 EchoFlow AgentMates 的 macOS、Windows、Linux 与 Android 安装包。' },
  en: { title: 'Download · EchoFlow AgentMates', description: 'Download EchoFlow AgentMates for macOS, Windows, Linux and Android.' }
}
