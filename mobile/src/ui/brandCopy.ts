import { PRODUCT_NAME } from '../config/productIdentity.generated'

const copy = {
  zh: {
    logo: `${PRODUCT_NAME} 标志`,
    intro: '电脑上的任务在跑，你在手机上看着、拍板。',
    open: '在电脑上打开桌面应用',
    settings: '设置 → 手机连接',
    hint: '同一个 Wi-Fi 用局域网；外出选择 Cloudflare 快速连接或固定域名',
    scanCode: '用手机扫页面上的二维码',
    scan: '扫码连接',
    manual: '手动输入地址',
    tabs: ['通用', '模型配置', '手机连接', 'IM 接入'],
    lan: '局域网直连',
  },
  'zh-TW': {
    logo: `${PRODUCT_NAME} 標誌`,
    intro: '用手機查看電腦上的任務進度，隨時核准操作。',
    open: '在電腦上開啟桌面應用程式',
    settings: '設定 → 手機連線',
    hint: '同一個 Wi-Fi 使用區域網路，外出時選擇 Cloudflare 快速連線或固定網域',
    scanCode: '用手機掃描頁面上的 QR 碼',
    scan: '掃碼連線',
    manual: '手動輸入位址',
    tabs: ['通用', '模型設定', '手機連線', 'IM 接入'],
    lan: '區域網路直連',
  },
  en: {
    logo: `${PRODUCT_NAME} logo`,
    intro: 'Track tasks running on your computer and approve actions from your phone.',
    open: 'Open the desktop app on your computer',
    settings: 'Settings → Phone connection',
    hint: 'Use LAN on the same Wi-Fi. Away from home, use a Cloudflare quick tunnel or a fixed domain.',
    scanCode: 'Scan the QR code with your phone',
    scan: 'Scan QR code',
    manual: 'Enter address manually',
    tabs: ['General', 'Model Settings', 'Phone connection', 'IM Adapters'],
    lan: 'LAN',
  },
  ja: {
    logo: `${PRODUCT_NAME} のロゴ`,
    intro: 'パソコンで実行中のタスクをスマートフォンで確認し、操作を承認できます。',
    open: 'パソコンでデスクトップアプリを開く',
    settings: '設定 → スマートフォン接続',
    hint: '同じ Wi-Fi では LAN を、外出先では Cloudflare のクイック接続または固定ドメインを選択します。',
    scanCode: 'スマートフォンで画面の QR コードをスキャン',
    scan: 'QR コードをスキャン',
    manual: 'アドレスを手入力',
    tabs: ['一般', 'モデル設定', 'スマートフォン接続', 'IM アダプター'],
    lan: 'LAN 接続',
  },
  ko: {
    logo: `${PRODUCT_NAME} 로고`,
    intro: '컴퓨터에서 실행 중인 작업을 휴대폰으로 확인하고 승인하세요.',
    open: '컴퓨터에서 데스크톱 앱 열기',
    settings: '설정 → 휴대폰 연결',
    hint: '같은 Wi-Fi에서는 LAN을, 외부에서는 Cloudflare 빠른 연결 또는 고정 도메인을 선택하세요.',
    scanCode: '휴대폰으로 화면의 QR 코드 스캔',
    scan: 'QR 코드 스캔',
    manual: '주소 직접 입력',
    tabs: ['일반', '모델 설정', '휴대폰 연결', 'IM 어댑터'],
    lan: 'LAN 연결',
  },
}

export function brandCopy() {
  const [language, ...tags] = Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase().split(/[-_]/)
  if (language === 'en' || language === 'ja' || language === 'ko') return copy[language]
  if (language === 'zh' && !tags.includes('hans') && tags.some(tag => ['hant', 'tw', 'hk', 'mo'].includes(tag))) {
    return copy['zh-TW']
  }
  return copy.zh
}
