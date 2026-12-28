import { useState } from 'react'
import type { Platform } from '@/components/download/PlatformSelector'
import { Button, ButtonLink } from '@/components/ui/Button'
import { Modal } from '@/components/ui/Modal'
import { ArrowRight, ArrowUpRight, Check, Copy, FileSearch, MousePointer2, PanelsTopLeft, UsersRound } from 'lucide-react'
import { toSiteHref } from '@/content/docs'
import { DEFAULT_PLATFORM, downloadPagePath } from '@/lib/releaseDownload'
import { ChoiceTabs } from './LandingControls'
import { landingContent } from './landingContent'
import type { LandingLocale, TaskSuggestion } from './landingContent'

const icons = { team: UsersRound, code: PanelsTopLeft, apps: MousePointer2, review: FileSearch }
const taskSteps = {
  zh: {
    team: ['审阅成员分工和只读范围', '对照功能入口和现有测试，标出遗漏的路径', '汇总三个缺口，列出文件和预期结果'],
    code: ['定位任务列表和现有测试', '实现按标题搜索和空状态，运行相关测试', '在浏览器里试一次搜索、无匹配和清空输入'],
    apps: ['确认目标应用、操作范围与权限', '通过 Computer Use 完成桌面操作', '查看截图与执行结果'],
    review: ['读取当前改动，整理涉及的文件', '检查逻辑与潜在影响，标注具体位置', '给出建议，由你决定下一步']
  },
  en: {
    team: ['Review the proposed roles and read-only scope', 'Match code paths to the tests that exercise them', 'Rank three missing tests with file paths and expected results'],
    code: ['Locate the task list and its tests', 'Add title filtering and the empty state, then run the tests', 'Try a match, a missing title, and a cleared search in the browser'],
    apps: ['Confirm the app, scope, and permissions', 'Work across desktop apps with Computer Use', 'Review screenshots and the outcome'],
    review: ['Read the changes and map the affected files', 'Check behavior and flag specific lines', 'Review suggestions and choose what comes next']
  }
}

type TaskDemoProps = {
  locale: LandingLocale
  platform: Platform | null
}

type TaskPreviewProps = TaskDemoProps & {
  task: TaskSuggestion
  onClose: () => void
}

function TaskPreview({ task, locale, platform, onClose }: TaskPreviewProps) {
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const en = locale === 'en'

  async function copy() {
    try {
      await navigator.clipboard.writeText(task.prompt)
      setCopied(true)
      setError('')
    } catch {
      setCopied(false)
      setError(en ? 'Select the task text above to copy it.' : '请选择上方任务文字手动复制。')
    }
  }

  return (
    <Modal
      title={task.label}
      closeLabel={en ? 'Close preview' : '关闭预览'}
      className="wander-dialog"
      onClose={onClose}
    >
      <p>{en ? 'Example steps. Run this task in the desktop app with your own model.' : '这里预览任务步骤。连接模型后，可在桌面端运行任务。'}</p>
      <blockquote>{task.prompt}</blockquote>
      <ol>{taskSteps[locale][task.category].map(step => <li key={step}>{step}</li>)}</ol>
      <a className="wander-text-link" href={toSiteHref(task.route)}>
        {en ? 'Follow the guide' : '查看操作指南'}<ArrowUpRight size={17} />
      </a>
      <div className="wander-dialog__actions">
        <Button variant="soft" onClick={copy}>
          {copied ? <Check size={17} /> : <Copy size={17} />}
          {copied ? (en ? 'Copied' : '已复制任务') : (en ? 'Copy task' : '复制任务')}
        </Button>
        <ButtonLink href={toSiteHref(downloadPagePath(locale, platform === 'android' ? DEFAULT_PLATFORM : platform))}>
          {landingContent[locale].downloads.desktop}<ArrowUpRight size={17} />
        </ButtonLink>
      </div>
      <p role="status">{error || (copied ? (en ? 'Task copied to clipboard.' : '任务已复制到剪贴板。') : '')}</p>
    </Modal>
  )
}

export default function TaskDemo({ locale, platform }: TaskDemoProps) {
  const [active, setActive] = useState(0)
  const [preview, setPreview] = useState(false)
  const tasks = landingContent[locale].taskSuggestions
  const task = tasks[active]
  const en = locale === 'en'

  return (
    <div className="wander-demo">
      <ChoiceTabs
        id="task"
        label={en ? 'Example tasks' : '任务示例'}
        options={tasks.map(item => ({ label: item.label, icon: icons[item.category] }))}
        selected={active}
        onSelect={setActive}
      />
      <div className="wander-demo__prompt" role="tabpanel" id="task-panel" tabIndex={0} aria-labelledby={`task-${active}`}>
        {task.prompt}
      </div>
      <Button size="small" className="wander-demo__preview" onClick={() => setPreview(true)} aria-haspopup="dialog">
        {en ? 'Preview steps' : '预览步骤'}<ArrowRight size={18} />
      </Button>
      {preview && <TaskPreview locale={locale} platform={platform} task={task} onClose={() => setPreview(false)} />}
    </div>
  )
}
