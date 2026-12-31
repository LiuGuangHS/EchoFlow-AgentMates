import { PRODUCT_NAME } from '../config/productIdentity.generated'

const copy = {
  zh: {
    logo: `${PRODUCT_NAME} 标志`,
    phoneIntro: '在手机上直接创建项目、对话和处理文件，或连接电脑继续工作。',
    usePhone: '在本机使用',
    storage: '运行环境已内置，项目和会话保存在此手机。',
    storagePreview: {
      title: '本机存储', projects: '项目文件', data: '数据与配置',
      preview: '预览占用', loading: '统计中…', limit: '超出扫描上限', unavailable: '无法读取',
      note: '按普通文件大小统计项目和应用数据，跳过符号链接。预览不会删除文件。',
      unsupported: '当前核心未提供存储预览。',
      failed: '无法读取存储用量，请重试。',
    },
    devices: '切换设备',
    step: (n: number) => `第 ${n} 步`,
    intro: '电脑上的任务在跑，你在手机上看着、拍板。',
    open: '在电脑上打开桌面应用',
    settings: '设置 → 手机连接',
    hint: '同一个 Wi-Fi 用局域网；外出选择 Cloudflare 快速连接或固定域名',
    scanCode: '用手机扫页面上的二维码',
    scan: '扫码连接',
    manual: '手动输入地址',
    tabs: ['通用', '模型配置', '手机连接', 'IM 接入'],
    lan: '局域网直连',
    diagnostics: {
      title: '连接诊断', check: '检查当前连接', checking: '正在检查…', status: '连接状态', online: '已连接',
      phone: '此手机', lan: '局域网', remote: '公网', register: '检查公网连接会在电脑上登记此手机。',
      version: '服务版本', headless: '无头环境', browser: '系统浏览器', fonts: '中文字体',
      yes: '是', no: '否', available: '可用', missing: '未检测到', unknown: '未提供', reason: '失败原因',
      unauthorized: '授权已失效，请重新连接。', denied: '当前设备不允许访问。', changed: '连接对象已变更，请重新连接。',
      unsupported: '当前版本不支持此检查。', busy: '请求过于频繁，请稍后重试。', timeout: '连接超时，请重试。',
      unreachable: '无法连接，请检查设备和网络。', invalid: '连接回执无效，请重新检查。', failed: '检查失败，请重试。',
      locked: '暂时无法读取连接凭据，请解锁手机后重试。', noKey: '缺少连接凭据，请重新连接。',
      stopped: '本机服务不可用，请重新连接。', storage: '无法读取设备列表，原始数据已保留。',
      save: '连接信息写入失败，请重试。', switchFailed: '切换电脑失败，请重试。',
      pairedSwitchFailed: '电脑配对已保存，切换失败。请点首页顶部的设备名，在“切换设备”中重试。',
      upgrade: '主机列表来自更新的 App 版本，请先升级。', startFailed: '手机运行环境启动失败，请重试或切换设备。',
    },
  },
  'zh-TW': {
    logo: `${PRODUCT_NAME} 標誌`,
    phoneIntro: '直接在手機上建立專案、對話和處理檔案，或連線到電腦繼續工作。',
    usePhone: '在本機使用',
    storage: '已內建執行環境，專案和對話儲存在這部手機。',
    storagePreview: {
      title: '本機儲存空間', projects: '專案檔案', data: '資料與設定',
      preview: '預覽用量', loading: '統計中…', limit: '超過掃描上限', unavailable: '無法讀取',
      note: '依一般檔案大小統計專案與應用程式資料，略過符號連結。預覽不會刪除檔案。',
      unsupported: '目前的核心未提供儲存空間預覽。',
      failed: '無法讀取儲存空間用量，請重試。',
    },
    devices: '切換裝置',
    step: (n: number) => `第 ${n} 步`,
    intro: '用手機查看電腦上的任務進度，隨時核准操作。',
    open: '在電腦上開啟桌面應用程式',
    settings: '設定 → 手機連線',
    hint: '同一個 Wi-Fi 使用區域網路，外出時選擇 Cloudflare 快速連線或固定網域',
    scanCode: '用手機掃描頁面上的 QR 碼',
    scan: '掃碼連線',
    manual: '手動輸入位址',
    tabs: ['通用', '模型設定', '手機連線', 'IM 接入'],
    lan: '區域網路直連',
    diagnostics: {
      title: '連線診斷', check: '檢查目前連線', checking: '正在檢查…', status: '連線狀態', online: '已連線',
      phone: '這部手機', lan: '區域網路', remote: '網際網路', register: '檢查網際網路連線會在電腦上登記這部手機。',
      version: '服務版本', headless: '無頭環境', browser: '系統瀏覽器', fonts: '中文字型',
      yes: '是', no: '否', available: '可用', missing: '未偵測到', unknown: '未提供', reason: '失敗原因',
      unauthorized: '授權已失效，請重新連線。', denied: '目前的裝置不允許存取。', changed: '連線對象已變更，請重新連線。',
      unsupported: '目前的版本不支援此檢查。', busy: '請求過於頻繁，請稍後再試。', timeout: '連線逾時，請重試。',
      unreachable: '無法連線，請檢查裝置和網路。', invalid: '連線回應無效，請重新檢查。', failed: '檢查失敗，請重試。',
      locked: '暫時無法讀取連線憑證，請解鎖手機後重試。', noKey: '缺少連線憑證，請重新連線。',
      stopped: '本機服務無法使用，請重新連線。', storage: '無法讀取裝置列表，已保留原始資料。',
      save: '連線資訊寫入失敗，請重試。', switchFailed: '切換電腦失敗，請重試。',
      pairedSwitchFailed: '已儲存電腦配對，但切換失敗。請點選首頁頂端的裝置名稱，在「切換裝置」中重試。',
      upgrade: '裝置列表來自較新的 App 版本，請先升級。', startFailed: '手機執行環境啟動失敗，請重試或切換裝置。',
    },
  },
  en: {
    logo: `${PRODUCT_NAME} logo`,
    phoneIntro: 'Create projects, chat and work with files on your phone, or connect to your computer.',
    usePhone: 'Use this phone',
    storage: 'The runtime is built in. Projects and chats are saved on this phone.',
    storagePreview: {
      title: 'Phone storage', projects: 'Project files', data: 'Data and settings',
      preview: 'Preview usage', loading: 'Measuring…', limit: 'Scan limit reached', unavailable: 'Unavailable',
      note: 'Counts regular files in projects and app data by size, skipping symbolic links. No files are deleted.',
      unsupported: 'This runtime does not support storage previews.',
      failed: 'Could not read storage usage. Try again.',
    },
    devices: 'Switch devices',
    step: (n: number) => `Step ${n}`,
    intro: 'Track tasks running on your computer and approve actions from your phone.',
    open: 'Open the desktop app on your computer',
    settings: 'Settings → Phone connection',
    hint: 'Use LAN on the same Wi-Fi. Away from home, use a Cloudflare quick tunnel or a fixed domain.',
    scanCode: 'Scan the QR code with your phone',
    scan: 'Scan QR code',
    manual: 'Enter address manually',
    tabs: ['General', 'Model Settings', 'Phone connection', 'IM Adapters'],
    lan: 'LAN',
    diagnostics: {
      title: 'Connection diagnostics', check: 'Check current connection', checking: 'Checking…', status: 'Connection', online: 'Connected',
      phone: 'This phone', lan: 'LAN', remote: 'Remote', register: 'Checking this remote connection registers your phone on the computer.',
      version: 'Service version', headless: 'Headless mode', browser: 'System browser', fonts: 'Chinese fonts',
      yes: 'Yes', no: 'No', available: 'Available', missing: 'Not detected', unknown: 'Not reported', reason: 'Reason',
      unauthorized: 'Authorization expired. Reconnect to continue.', denied: 'Access denied by this device.', changed: 'The device changed. Reconnect to continue.',
      unsupported: 'This version does not support the check.', busy: 'Too many requests. Try again later.', timeout: 'Connection timed out. Try again.',
      unreachable: 'Cannot connect. Check the device and network.', invalid: 'Invalid connection response. Check again.', failed: 'Check failed. Try again.',
      locked: 'Unlock your phone and try reading the credentials again.', noKey: 'Missing credentials. Reconnect to continue.',
      stopped: 'The local service is unavailable. Reconnect to continue.', storage: 'Cannot read the device list. Saved data is intact.',
      save: 'Could not save connection changes. Try again.', switchFailed: 'Could not switch computers. Try again.',
      pairedSwitchFailed: 'Pairing was saved, but switching failed. Tap the device name at the top of Home and choose “Switch devices” to try again.',
      upgrade: 'Update the app to read the newer device list.', startFailed: 'The local service failed to start. Try again or switch devices.',
    },
  },
  ja: {
    logo: `${PRODUCT_NAME} のロゴ`,
    phoneIntro: 'スマートフォンでプロジェクトの作成、チャット、ファイル操作ができます。パソコンにも接続できます。',
    usePhone: 'このスマートフォンで使う',
    storage: '実行環境は内蔵されています。プロジェクトとチャットはこの端末に保存されます。',
    storagePreview: {
      title: '端末のストレージ', projects: 'プロジェクト', data: 'データと設定',
      preview: '使用量を確認', loading: '集計中…', limit: 'スキャン上限に到達', unavailable: '読み取り不可',
      note: 'プロジェクトとアプリデータの通常ファイルのサイズを集計し、シンボリックリンクは除外します。ファイルは削除されません。',
      unsupported: '現在のランタイムはストレージのプレビューに対応していません。',
      failed: '使用量を取得できませんでした。もう一度お試しください。',
    },
    devices: 'デバイスを切り替える',
    step: (n: number) => `ステップ ${n}`,
    intro: 'パソコンで実行中のタスクをスマートフォンで確認し、操作を承認できます。',
    open: 'パソコンでデスクトップアプリを開く',
    settings: '設定 → スマートフォン接続',
    hint: '同じ Wi-Fi では LAN を、外出先では Cloudflare のクイック接続または固定ドメインを選択します。',
    scanCode: 'スマートフォンで画面の QR コードをスキャン',
    scan: 'QR コードをスキャン',
    manual: 'アドレスを手入力',
    tabs: ['一般', 'モデル設定', 'スマートフォン接続', 'IM アダプター'],
    lan: 'LAN 接続',
    diagnostics: {
      title: '接続診断', check: '現在の接続を確認', checking: '確認中…', status: '接続状態', online: '接続済み',
      phone: 'この端末', lan: 'LAN', remote: 'リモート', register: 'リモート接続を確認すると、この端末がパソコンに登録されます。',
      version: 'サービスのバージョン', headless: 'ヘッドレス環境', browser: 'システムブラウザ', fonts: '中国語フォント',
      yes: 'はい', no: 'いいえ', available: '利用可能', missing: '未検出', unknown: '情報なし', reason: '失敗の原因',
      unauthorized: '認証が切れました。再接続してください。', denied: '端末がアクセスを拒否しました。', changed: '接続先が変わりました。再接続してください。',
      unsupported: 'このバージョンでは確認できません。', busy: 'しばらく待ってから再試行してください。', timeout: '接続がタイムアウトしました。再試行してください。',
      unreachable: '接続できません。端末とネットワークを確認してください。', invalid: '応答が無効です。再確認してください。', failed: '確認に失敗しました。再試行してください。',
      locked: '端末のロックを解除して再試行してください。', noKey: '認証情報がありません。再接続してください。',
      stopped: '端末のサービスが利用できません。再接続してください。', storage: '端末一覧を読み取れません。データは保持されています。',
      save: '接続情報を保存できませんでした。再試行してください。', switchFailed: 'パソコンを切り替えられませんでした。再試行してください。',
      pairedSwitchFailed: 'ペアリングは保存されましたが、切り替えに失敗しました。ホーム上部のデバイス名をタップし、「デバイスを切り替える」から再試行してください。',
      upgrade: '端末一覧を読み取るにはアプリを更新してください。', startFailed: '端末のサービスを開始できませんでした。再試行するか、端末を切り替えてください。',
    },
  },
  ko: {
    logo: `${PRODUCT_NAME} 로고`,
    phoneIntro: '휴대폰에서 프로젝트를 만들고 채팅하거나 파일을 관리하세요. 컴퓨터에 연결해 작업을 이어갈 수도 있습니다.',
    usePhone: '이 휴대폰에서 사용',
    storage: '실행 환경이 내장되어 있습니다. 프로젝트와 채팅은 이 휴대폰에 저장됩니다.',
    storagePreview: {
      title: '휴대폰 저장 공간', projects: '프로젝트 파일', data: '데이터 및 설정',
      preview: '사용량 미리 보기', loading: '계산 중…', limit: '스캔 한도 도달', unavailable: '읽을 수 없음',
      note: '프로젝트와 앱 데이터의 일반 파일 크기만 합산하고 심볼릭 링크는 건너뜁니다. 파일을 삭제하지 않습니다.',
      unsupported: '현재 런타임은 저장 공간 미리 보기를 지원하지 않습니다.',
      failed: '저장 공간 사용량을 읽을 수 없습니다. 다시 시도하세요.',
    },
    devices: '기기 전환',
    step: (n: number) => `${n}단계`,
    intro: '컴퓨터에서 실행 중인 작업을 휴대폰으로 확인하고 승인하세요.',
    open: '컴퓨터에서 데스크톱 앱 열기',
    settings: '설정 → 휴대폰 연결',
    hint: '같은 Wi-Fi에서는 LAN을, 외부에서는 Cloudflare 빠른 연결 또는 고정 도메인을 선택하세요.',
    scanCode: '휴대폰으로 화면의 QR 코드 스캔',
    scan: 'QR 코드 스캔',
    manual: '주소 직접 입력',
    tabs: ['일반', '모델 설정', '휴대폰 연결', 'IM 어댑터'],
    lan: 'LAN 연결',
    diagnostics: {
      title: '연결 진단', check: '현재 연결 확인', checking: '확인 중…', status: '연결 상태', online: '연결됨',
      phone: '이 휴대폰', lan: 'LAN', remote: '원격', register: '원격 연결을 확인하면 이 휴대폰이 컴퓨터에 등록됩니다.',
      version: '서비스 버전', headless: '헤드리스 환경', browser: '시스템 브라우저', fonts: '중국어 글꼴',
      yes: '예', no: '아니요', available: '사용 가능', missing: '감지되지 않음', unknown: '정보 없음', reason: '실패 원인',
      unauthorized: '인증이 만료되었습니다. 다시 연결하세요.', denied: '기기에서 접근을 거부했습니다.', changed: '연결 대상이 변경되었습니다. 다시 연결하세요.',
      unsupported: '이 버전에서는 확인할 수 없습니다.', busy: '요청이 너무 많습니다. 잠시 후 다시 시도하세요.', timeout: '연결 시간이 초과되었습니다. 다시 시도하세요.',
      unreachable: '연결할 수 없습니다. 기기와 네트워크를 확인하세요.', invalid: '연결 응답이 올바르지 않습니다. 다시 확인하세요.', failed: '확인에 실패했습니다. 다시 시도하세요.',
      locked: '휴대폰 잠금을 해제한 후 다시 시도하세요.', noKey: '인증 정보가 없습니다. 다시 연결하세요.',
      stopped: '로컬 서비스를 사용할 수 없습니다. 다시 연결하세요.', storage: '기기 목록을 읽을 수 없습니다. 기존 데이터는 유지됩니다.',
      save: '연결 정보를 저장할 수 없습니다. 다시 시도하세요.', switchFailed: '컴퓨터를 전환할 수 없습니다. 다시 시도하세요.',
      pairedSwitchFailed: '페어링은 저장했지만 컴퓨터를 전환하지 못했습니다. 홈 상단의 기기 이름을 누르고 ‘기기 전환’에서 다시 시도하세요.',
      upgrade: '최신 기기 목록을 읽으려면 앱을 업데이트하세요.', startFailed: '로컬 서비스를 시작하지 못했습니다. 다시 시도하거나 기기를 전환하세요.',
    },
  },
}

export function brandLocale(locale = Intl.DateTimeFormat().resolvedOptions().locale): keyof typeof copy {
  const [language, ...tags] = locale.toLowerCase().split(/[-_]/)
  if (language === 'en' || language === 'ja' || language === 'ko') return language
  if (language === 'zh' && !tags.includes('hans') && tags.some(tag => ['hant', 'tw', 'hk', 'mo'].includes(tag))) {
    return 'zh-TW'
  }
  return 'zh'
}

export function brandCopy(locale?: string) {
  return copy[brandLocale(locale)]
}

// Only locally defined recovery messages may cross into the device UI.
export function deviceRecoveryError(storage?: string, phone?: string) {
  if (!storage && !phone) return ''
  const copy = brandCopy().diagnostics
  if (storage) return storage === '主机列表来自更新的 App 版本，请先升级' ? copy.upgrade : copy.storage
  switch (phone) {
    case '手机运行环境启动失败，请重试或切换设备。':
      return copy.startFailed
    case '电脑配对已保存，切换失败。请点首页顶部的设备名，在“切换设备”中重试。':
      return copy.pairedSwitchFailed
    case '服务已停止':
      return phone
    default:
      return copy.stopped
  }
}

export function deviceWriteReason(error: unknown) {
  switch (error instanceof Error ? error.message : undefined) {
    case '主机不存在':
      return 'changed'
    case '切换电脑失败，请重试。':
      return 'switchFailed'
    default:
      return 'save'
  }
}

export function deviceWriteError(error: unknown) {
  if (error instanceof Error && error.message === '写入失败') return '写入失败'
  return brandCopy().diagnostics[deviceWriteReason(error)]
}

export function credentialErrorText(issue: 'missing' | 'unavailable' | null) {
  const copy = brandCopy().diagnostics
  return issue === 'unavailable' ? copy.locked : copy.noKey
}
