# FocusMobile · 专注计时（PWA）

与桌面版 `FocusApp` 同玩法的手机端专注计时器：紧凑玻璃卡片、大数字倒计时、结束后三声提示音，
记录以与桌面版完全相同的 JSON 格式互导。纯静态站点，无框架、无构建、不引用任何 CDN，离线可用。

## 目录

```
FocusMobile/
├── index.html            # 单页骨架（三态容器 / 进度环 / 悬浮窗与导入导出）
├── styles.css            # 自包含样式（CSS 变量主题、深浅色、动效）
├── data.js               # 数据层：时间格式、localStorage、去重合并、导出
├── app.js                # 状态机与渲染：开始/暂停/继续/重新开始/结束/前后台恢复
├── pip.js                # 悬浮窗（画中画）：能力探测、Document PiP、video PiP、降级
├── sound.js              # Web Audio 合成三声提示音
├── manifest.webmanifest  # 应用名、standalone、图标
├── sw.js                 # Service Worker：预缓存 + 离线
└── icons/                # 180 / 192 / 512 图标
```

## 本地预览

任选一种静态服务器（必须走 HTTP，`file://` 下模块与 SW 都不工作）：

```powershell
# 方式一：Python
python -m http.server 8123 --directory e:/sandbox/codes/daily/FocusMobile

# 方式二：Node
npx serve e:/sandbox/codes/daily/FocusMobile -l 8123
```

打开 <http://localhost:8123/index.html>。`localhost` 属于安全上下文，Service Worker 可正常注册。

## 部署到手机

PWA 的 Service Worker 与「添加到主屏幕」都要求 **HTTPS**。任选一个免费静态托管，把 `FocusMobile/`
整个目录上传即可（无需构建）：

| 平台 | 做法 |
| --- | --- |
| GitHub Pages | 推到仓库 → Settings → Pages → 选择分支目录 |
| Cloudflare Pages | 建项目 → 直接上传 `FocusMobile` 目录 |
| Vercel | `vercel` 命令指向该目录，Framework 选 Other |
| 局域网临时试用 | `python -m http.server` + 手机访问电脑 IP（此时只能用 HTTP，无法安装为 PWA，仅供调试） |

> 手机必须是 iOS 16.4+ / Android Chrome 才比较完整；iPhone 13 原生系统版本即可。

### 添加到主屏幕（iPhone）

1. Safari 打开部署后的 HTTPS 地址
2. 点「分享」→「添加到主屏幕」
3. 从主屏幕图标启动，即为无地址栏的全屏应用（standalone）

首次打开后请联网一次，让 Service Worker 缓存全部资源；之后断网也能启动。

## 与桌面版同步数据

两端 JSON 契约完全一致：

```json
[
  {
    "Id": 12,
    "TaskName": "写周报",
    "StartTime": "2026-12-05 14:15:24",
    "EndTime": "2026-12-05 14:40:24"
  }
]
```

- 时间格式固定 `yyyy-MM-dd HH:mm:ss`（本地时间，不带时区），未结束的记录 `EndTime` 为 `null`
- 中文不转义，缩进 2 空格
- 手机 → 桌面：卡片底部「导出」得到 `focus-2026-12-05-14-15-24.json`，在桌面版导入
- 桌面 → 手机：桌面版导出 JSON，手机底部「导入」选择文件
- 导入按「任务名 + 开始时间（秒级）」去重；旧版 ISO 8601 时间（含 `T`、`Z`、毫秒、时区偏移）可正常解析，无法解析的行会被跳过并计入「无效」

## 计时规则

| 操作 | 记录行为 |
| --- | --- |
| 开始 | 新增一条记录，写入任务名与开始时间 |
| 暂停 | 给当前记录补写结束时间 |
| 继续 | 以同一任务名另起一条新记录，从剩余时间继续倒数 |
| 重新开始 | 给当前记录补写结束时间，回到设置页；可改任务名和时长后再点「开始」（与桌面版一致，不响铃、不自动开始） |
| 计时自然结束 | 按目标结束时刻补写结束时间，连响三声 |

- 倒计时以「绝对目标时间」计算，切到后台/熄屏再回来会重算，不会因为后台节流而变慢
- 计时中刷新或页面被系统回收，回来后按剩余时间自动续上（暂停态则回到空闲，与桌面版关窗后再启动一致）
- 结束后提示音依赖页面处于活动状态；静音开关、专注模式仍会静音

## 悬浮窗（画中画）能力说明

界面上「悬浮窗」按钮会把倒计时渲染到画中画窗口。是否真的能悬浮**完全取决于浏览器能力**，
本应用按能力分级，绝不假装成功：

| 环境 | 行为 |
| --- | --- |
| 桌面 Chrome / Edge | Document PiP，独立小窗，可拖动缩放，切到别的应用仍可见 |
| Android Chrome 等支持 video PiP | `canvas.captureStream()` + `requestPictureInPicture()` |
| iPadOS Safari | 非标准 `webkitSetPresentationMode('picture-in-picture')` |
| **iPhone Safari** | **不支持**，点按钮后自动降级 |

### 为什么 iPhone 不行

- iOS Safari **没有** `HTMLVideoElement.requestPictureInPicture()`，也没有 `documentPictureInPicture`，
  `canvas.captureStream()` 虽然可用但没有画中画出口
- 网页无法设置 AudioSession 类别，静音/近静音循环音频**不能**阻止 iOS 挂起页面
- 因此真悬浮窗只能靠原生 App 实现（需要 macOS + Xcode，本方案不涉及）

### iPhone 上的降级行为

点击「悬浮窗」后会：

1. 请求屏幕常亮（`navigator.wakeLock`，计时期间不熄屏）
2. 弹出显眼 Toast：`当前设备不支持悬浮窗，已保持屏幕常亮；切回前台会提示剩余时间`
3. 把剩余时间写入标签页标题，切到多任务/标签页列表也能瞄一眼
4. 从后台回到前台时，若离开超过 8 秒会再弹一次「欢迎回来，还剩 mm:ss」；若已超时会立即结算并响铃

> iOS 在后台仍可能暂停计时页面的 JS，所以「准时响铃」不保证。锁屏后是否提醒取决于系统策略，
> 本应用不承诺锁屏内提醒。

## 开发与更新

- 没有构建步骤，改完文件直接刷新即可
- **改了任何前端文件，请把 `sw.js` 里的 `const CACHE = 'focus-v4'` 版本号 +1**，否则浏览器会用旧缓存
- 调试时可在 DevTools → Application 里 Unregister Service Worker 并清空 Cache Storage
- 图标由脚本化的 `System.Drawing` 绘制生成，替换图标直接覆盖 `icons/` 下三个尺寸即可

## 已验证

- 390×844 视口全流程：开始 / 暂停 / 继续 / 重新开始 / 自然结束 / 刷新恢复 / 导入 / 导出
- 导出 JSON 字段与 `2026-12-05 14:15:24` 时间格式符合桌面契约，旧 ISO 时间可导入
- Chromium 下 Document PiP 可用，画中画内容随秒刷新；关闭后按钮状态正确回退
- 模拟不支持画中画的设备：降级 Toast 正常，无未捕获异常
- Service Worker 激活并缓存 11 个资源，断网刷新仍可打开
