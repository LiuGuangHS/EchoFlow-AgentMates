import { ApiError, connectionFailure } from '../../core/client'
import { ConnectionError } from '../../core/connection'
import { pairingMessage, type ConnectPhase } from '../../core/connectHost'
import { brandCopy, brandLocale, deviceWriteReason } from '../brandCopy'

const messages = {
  zh: {
    retry: '连接不太稳定，正在重试',
    resync: '电脑状态更新耗时较长，正在重新同步',
    invalidLink: '连接链接无效，请重新扫码或手动输入。',
    lanAddress: '这是局域网地址。远程连接请粘贴电脑生成的 HTTPS 配对链接，或切换到「同一个局域网」。',
    remoteAddress: '这是远程配对链接，请切换到「远程连接」后再连接。',
    address: '请输入完整的连接地址，或重新扫描电脑上的二维码。',
    addressFormat: '请使用 HTTP 或 HTTPS 地址，地址不能包含用户名或密码。',
    origin: '主机地址只能包含协议、主机名和端口',
    https: '远程连接必须使用 HTTPS',
    token: '请输入电脑「设置 → 手机连接」中的访问令牌，或扫描完整二维码。',
    invalidToken: '访问令牌无效，请核对电脑上的令牌或重新扫码。',
    native: '远程配对需要使用原生 App。浏览器预览仅支持局域网。',
    link: '请在电脑「设置 → 手机连接 → 外出连接」生成并扫描二维码，或粘贴完整配对链接。',
    expired: '配对二维码已过期或已使用。请在电脑上生成新二维码后重试。',
    limit: '电脑暂时无法接受更多配对，请稍后再试。',
    rejected: '电脑拒绝了这次连接。请重新生成配对码后重试。',
    request: '电脑返回了无效的配对请求，请升级电脑端后重试。',
    grant: '电脑没有返回有效的 App 授权。请升级电脑端并重新配对。',
    approval: '无法确认电脑的授权状态，请重新配对。',
    timeout: '等待授权已超时，请在电脑上生成新的配对二维码。',
    failed: '连接未完成，请检查地址和网络后重试。',
    clipboard: '无法读取剪贴板，请手动输入或重新扫码。',
    noLink: '剪贴板里没有连接链接，请先从电脑复制。',
    noToken: '剪贴板是空的，请先在电脑上复制访问令牌。',
    camera: '相机无法启动。可以粘贴配对链接或手动输入地址。',
    cameraCheck: '无法确认相机权限，请重试或粘贴配对链接。',
    permission: '无法请求相机权限，请检查系统设置或手动输入地址。',
    settings: '请手动打开系统设置，允许使用相机，或粘贴配对链接。',
    torch: '开启相机后才可以使用闪光灯。',
    photoFailed: '无法识别这张图片，请重选二维码截图或粘贴配对链接。',
    noCode: '图片中没有识别到二维码，请选择清晰的二维码截图。',
    multipleCodes: '图片中有多个二维码，请裁剪后只保留电脑的连接二维码。',
  },
  'zh-TW': {
    retry: '連線不太穩定，正在重試',
    resync: '電腦狀態更新較慢，正在重新同步',
    invalidLink: '連線連結無效，請重新掃描 QR 碼或手動輸入。',
    lanAddress: '這是區域網路位址。請貼上電腦產生的 HTTPS 配對連結，或切換至「同一個區域網路」。',
    remoteAddress: '這是遠端配對連結，請切換至「遠端連線」再連線。',
    address: '請輸入完整的連線位址，或重新掃描電腦上的 QR 碼。',
    addressFormat: '請使用 HTTP 或 HTTPS 位址，位址不能包含使用者名稱或密碼。',
    origin: '主機位址只能包含通訊協定、主機名稱和連接埠。',
    https: '遠端連線必須使用 HTTPS。',
    token: '請輸入電腦「設定 → 手機連線」中的存取權杖，或掃描完整的 QR 碼。',
    invalidToken: '存取權杖無效，請核對電腦上的權杖或重新掃碼。',
    native: '遠端配對需要原生 App。瀏覽器預覽僅支援區域網路。',
    link: '請在電腦「設定 → 手機連線 → 外出連線」產生並掃描 QR 碼，或貼上完整配對連結。',
    expired: '配對 QR 碼已過期或已使用，請在電腦上產生新的 QR 碼。',
    limit: '電腦暫時無法接受更多配對，請稍後再試。',
    rejected: '電腦拒絕了這次連線。請重新產生配對碼後重試。',
    request: '電腦傳回的配對要求無效，請升級電腦端後重試。',
    grant: '電腦沒有傳回有效的 App 授權，請升級電腦端並重新配對。',
    approval: '無法確認電腦的授權狀態，請重新配對。',
    timeout: '等待授權逾時，請在電腦上產生新的配對 QR 碼。',
    failed: '連線未完成，請檢查位址和網路後重試。',
    clipboard: '無法讀取剪貼簿，請手動輸入或重新掃碼。',
    noLink: '剪貼簿中沒有連線連結，請先從電腦複製。',
    noToken: '剪貼簿是空的，請先在電腦上複製存取權杖。',
    camera: '無法啟動相機。可以貼上配對連結或手動輸入位址。',
    cameraCheck: '無法確認相機權限，請重試或貼上配對連結。',
    permission: '無法要求相機權限，請檢查系統設定或手動輸入位址。',
    settings: '請手動開啟系統設定並允許使用相機，或貼上配對連結。',
    torch: '開啟相機後才能使用手電筒。',
    photoFailed: '無法辨識這張圖片，請重新選擇 QR 碼截圖或貼上配對連結。',
    noCode: '在圖片中找不到 QR 碼，請選擇清晰的 QR 碼截圖。',
    multipleCodes: '圖片中有多個 QR 碼，請裁切圖片，只保留電腦的連線 QR 碼。',
  },
  en: {
    retry: 'Connection unstable. Retrying…',
    resync: 'The status update is taking longer than expected. Syncing again…',
    invalidLink: 'Invalid link. Scan again or enter the address manually.',
    lanAddress: 'This is a LAN address. Switch to LAN or paste the HTTPS pairing link from your computer.',
    remoteAddress: 'This is a remote pairing link. Switch to remote connection and try again.',
    address: 'Enter the full connection address or scan the QR code on your computer again.',
    addressFormat: 'Use an HTTP or HTTPS address without a username or password.',
    origin: 'Use only the scheme, host and port in the address.',
    https: 'Remote connections require HTTPS.',
    token: 'Enter the token from Settings → Phone connection on your computer or scan the full QR code.',
    invalidToken: 'Invalid access token. Check the token on your computer or scan again.',
    native: 'Use the native app for remote pairing. Browser preview supports LAN only.',
    link: 'Use Phone connection on your computer to generate a QR code or paste the full pairing link.',
    expired: 'The pairing code has expired or was already used. Generate a new code on your computer.',
    limit: 'The computer cannot accept more pairing requests right now. Try again later.',
    rejected: 'The computer declined this connection. Generate a new pairing code and try again.',
    request: 'Invalid pairing response. Update the desktop app and try again.',
    grant: 'Invalid app authorization. Update the desktop app and pair again.',
    approval: 'Could not confirm authorization. Pair again.',
    timeout: 'Approval timed out. Generate a new pairing code on your computer.',
    failed: 'Could not connect. Check the address and network, then try again.',
    clipboard: 'Cannot read the clipboard. Enter the value manually or scan again.',
    noLink: 'Copy the connection link from your computer first.',
    noToken: 'The clipboard is empty. Copy the access token from your computer first.',
    camera: 'Cannot start the camera. Paste the pairing link or enter the address manually.',
    cameraCheck: 'Cannot check camera access. Try again or paste the pairing link.',
    permission: 'Cannot request camera access. Check system settings or enter the address manually.',
    settings: 'Open system settings to allow camera access, or paste the pairing link.',
    torch: 'Turn on the camera to use the flashlight.',
    photoFailed: 'Cannot read this image. Choose another QR code screenshot or paste the pairing link.',
    noCode: 'No QR code found. Choose a clear screenshot of the code.',
    multipleCodes: 'This image has multiple QR codes. Crop it to show only the connection code from your computer.',
  },
  ja: {
    retry: '接続が不安定です。再試行しています。',
    resync: '状態の更新に時間がかかっています。再同期しています。',
    invalidLink: '接続リンクが無効です。再度スキャンするか、手動で入力してください。',
    lanAddress: 'LAN のアドレスです。LAN に切り替えるか、パソコンの HTTPS ペアリングリンクを貼り付けてください。',
    remoteAddress: 'リモートペアリング用のリンクです。リモート接続に切り替えてください。',
    address: '接続先のアドレス全体を入力するか、パソコンの QR コードを再度読み取ってください。',
    addressFormat: 'ユーザー名やパスワードを含まない HTTP または HTTPS アドレスを指定してください。',
    origin: 'アドレスにはスキーム、ホスト名、ポートだけを指定してください。',
    https: 'リモート接続には HTTPS が必要です。',
    token: 'パソコンの「設定 → スマートフォン接続」のアクセストークンを入力するか、QR コード全体を読み取ってください。',
    invalidToken: 'アクセストークンが無効です。パソコンで確認するか、再度読み取ってください。',
    native: 'リモートペアリングにはネイティブアプリを使用してください。ブラウザでは LAN のみ利用できます。',
    link: 'パソコンのスマートフォン接続設定で QR コードを生成するか、ペアリングリンク全体を貼り付けてください。',
    expired: 'ペアリングコードは期限切れか使用済みです。パソコンで新しいコードを生成してください。',
    limit: '現在、パソコンは新たなペアリングを受け付けられません。しばらくしてから再試行してください。',
    rejected: 'パソコンが接続を拒否しました。新しいペアリングコードで再試行してください。',
    request: 'ペアリング応答が無効です。パソコンのアプリを更新して再試行してください。',
    grant: 'アプリの認証が無効です。パソコンのアプリを更新し、再度ペアリングしてください。',
    approval: '認証状態を確認できません。再度ペアリングしてください。',
    timeout: '承認がタイムアウトしました。パソコンで新しいコードを生成してください。',
    failed: '接続できません。アドレスとネットワークを確認して再試行してください。',
    clipboard: 'クリップボードを読み取れません。手動で入力するか、再度スキャンしてください。',
    noLink: '先にパソコンから接続リンクをコピーしてください。',
    noToken: 'クリップボードが空です。先にパソコンからアクセストークンをコピーしてください。',
    camera: 'カメラを起動できません。ペアリングリンクを貼り付けるか、アドレスを入力してください。',
    cameraCheck: 'カメラの使用許可を確認できません。再試行するか、ペアリングリンクを貼り付けてください。',
    permission: 'カメラの使用許可を要求できません。端末の設定を確認するか、アドレスを入力してください。',
    settings: '端末の設定でカメラを許可するか、ペアリングリンクを貼り付けてください。',
    torch: 'ライトを使うにはカメラをオンにしてください。',
    photoFailed: '画像を読み取れません。別の QR コードのスクリーンショットを選択するか、ペアリングリンクを貼り付けてください。',
    noCode: 'QR コードが見つかりません。コードが鮮明に写ったスクリーンショットを選択してください。',
    multipleCodes: '複数の QR コードがあります。パソコンの接続用 QR コードだけが残るように画像を切り取ってください。',
  },
  ko: {
    retry: '연결이 불안정합니다. 다시 시도하는 중입니다.',
    resync: '상태 업데이트가 지연되어 다시 동기화하는 중입니다.',
    invalidLink: '연결 링크가 유효하지 않습니다. 다시 스캔하거나 직접 입력하세요.',
    lanAddress: 'LAN 주소입니다. LAN으로 전환하거나 컴퓨터에서 만든 HTTPS 페어링 링크를 붙여넣으세요.',
    remoteAddress: '원격 페어링 링크입니다. 원격 연결로 전환한 후 다시 시도하세요.',
    address: '전체 연결 주소를 입력하거나 컴퓨터의 QR 코드를 다시 스캔하세요.',
    addressFormat: '사용자 이름과 비밀번호가 없는 HTTP 또는 HTTPS 주소를 입력하세요.',
    origin: '주소에는 프로토콜, 호스트 이름, 포트만 입력하세요.',
    https: '원격 연결에는 HTTPS가 필요합니다.',
    token: '컴퓨터의 설정 → 휴대폰 연결에서 액세스 토큰을 입력하거나 전체 QR 코드를 스캔하세요.',
    invalidToken: '액세스 토큰이 유효하지 않습니다. 컴퓨터에서 확인하거나 다시 스캔하세요.',
    native: '원격 페어링에는 기본 앱을 사용하세요. 브라우저 미리보기는 LAN만 지원합니다.',
    link: '컴퓨터의 휴대폰 연결 설정에서 QR 코드를 생성하거나 전체 페어링 링크를 붙여넣으세요.',
    expired: '페어링 코드가 만료되었거나 이미 사용되었습니다. 컴퓨터에서 새 코드를 생성하세요.',
    limit: '현재 컴퓨터가 추가 페어링을 받을 수 없습니다. 나중에 다시 시도하세요.',
    rejected: '컴퓨터가 연결을 거부했습니다. 새 페어링 코드로 다시 시도하세요.',
    request: '페어링 응답이 유효하지 않습니다. 컴퓨터 앱을 업데이트하고 다시 시도하세요.',
    grant: '앱 인증이 유효하지 않습니다. 컴퓨터 앱을 업데이트하고 다시 페어링하세요.',
    approval: '승인 상태를 확인할 수 없습니다. 다시 페어링하세요.',
    timeout: '승인 대기 시간이 초과되었습니다. 컴퓨터에서 새 코드를 생성하세요.',
    failed: '연결할 수 없습니다. 주소와 네트워크를 확인하고 다시 시도하세요.',
    clipboard: '클립보드를 읽을 수 없습니다. 직접 입력하거나 다시 스캔하세요.',
    noLink: '먼저 컴퓨터에서 연결 링크를 복사하세요.',
    noToken: '클립보드가 비어 있습니다. 컴퓨터에서 액세스 토큰을 먼저 복사하세요.',
    camera: '카메라를 시작할 수 없습니다. 페어링 링크를 붙여넣거나 주소를 직접 입력하세요.',
    cameraCheck: '카메라 권한을 확인할 수 없습니다. 다시 시도하거나 페어링 링크를 붙여넣으세요.',
    permission: '카메라 권한을 요청할 수 없습니다. 시스템 설정을 확인하거나 주소를 직접 입력하세요.',
    settings: '시스템 설정에서 카메라를 허용하거나 페어링 링크를 붙여넣으세요.',
    torch: '손전등을 사용하려면 카메라를 켜세요.',
    photoFailed: '이미지를 읽을 수 없습니다. 다른 QR 코드 스크린샷을 선택하거나 페어링 링크를 붙여넣으세요.',
    noCode: 'QR 코드를 찾지 못했습니다. 코드가 선명하게 보이는 스크린샷을 선택하세요.',
    multipleCodes: '이미지에 QR 코드가 여러 개 있습니다. 컴퓨터 연결용 QR 코드만 남도록 이미지를 자르세요.',
  },
}

export function connectionCopy(locale?: string) {
  return messages[brandLocale(locale)]
}

// Store only a reason. A system language change can then retranslate the current
// notice without retaining an exception, response body or clipboard contents.
export type ConnectionIssue = '' | keyof typeof messages.zh | {
  diagnostic: keyof ReturnType<typeof brandCopy>['diagnostics']
}

export function connectionMessage(issue: ConnectionIssue, locale?: string) {
  if (!issue) return ''
  return typeof issue === 'string' ? connectionCopy(locale)[issue] : brandCopy(locale).diagnostics[issue.diagnostic]
}

// The core also serves callers that need the original error. Only local validation
// messages and fixed pairing outcomes may supply copy for the phone screen.
const localReasons = ['token', 'native', 'link', 'request', 'rejected', 'grant', 'approval', 'timeout'] as const

export function connectionIssue(error: unknown, phase?: ConnectPhase | 'saving'): ConnectionIssue {
  if (phase === 'saving') {
    switch (error instanceof Error ? error.message : undefined) {
      case '主机列表来自更新的 App 版本，请先升级':
        return { diagnostic: 'upgrade' }
      case '主机列表无法读取，原始数据已保留':
      case '主机列表格式无效，原始数据已保留':
      case '电脑地址更新时间无效，原始数据已保留':
        return { diagnostic: 'storage' }
      default:
        return { diagnostic: deviceWriteReason(error) }
    }
  }
  if (error instanceof ConnectionError) {
    switch (error.message) {
      case '连接地址格式无效':
      case '只支持 HTTP 或 HTTPS 连接':
      case '地址不能包含用户名或密码': return 'addressFormat'
      case messages.zh.origin: return 'origin'
      case messages.zh.https: return 'https'
      case '连接凭据格式无效': return phase === 'verifying' ? 'invalidToken' : 'address'
      case '配对码无效':
      case '远程配对地址格式无效': return 'link'
      case '局域网二维码格式无效':
      case '二维码内容不是有效 JSON':
      case '旧版连接地址参数无效':
      case '旧版连接地址格式无效': return 'invalidLink'
      default: return 'address'
    }
  }
  if (error instanceof ApiError) {
    if (phase === 'verifying' && error.status === 401) return 'invalidToken'
    if (phase === 'requesting' || phase === 'approval') {
      if (error.status === 429) return 'limit'
      // Only consult the text fallback for a bad request. A denial or gateway
      // failure takes precedence over a response mentioning "expired".
      if (error.status === 401 || (error.status === 400 && pairingMessage(error) === messages.zh.expired)) {
        return 'expired'
      }
    }
    const reason = connectionFailure(error)
    return reason === 'failed' ? 'failed' : { diagnostic: reason }
  }
  if (error instanceof Error) {
    const key = localReasons.find(reason => messages.zh[reason] === error.message)
    if (key) return key
  }
  return 'failed'
}

export function connectionError(error: unknown, phase?: ConnectPhase | 'saving') {
  return connectionMessage(connectionIssue(error, phase))
}
