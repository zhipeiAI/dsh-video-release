/**
 * dsh-video-publisher · client half
 * 左侧栏入口「视频发布台」+ 主面板管理页。
 * 界面上所有可见文字都是中文；数据一律走 Host 半部的 HTTP 接口。
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-video-publisher',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const LOCALE_NS = 'video-publisher'
    const PANEL_ID = 'video-publisher'

    /** 全中文文案。en 也用同一份，避免任何环境下漏出英文。 */
    const DICT = {
      panel: '视频发布台',
      subtitle: '排期 · 元信息 · 发布通道',
      tabQueue: '发布队列',
      tabSettings: '发布设置',
      refresh: '刷新',
      create: '新建视频',
      batch: '一键发布排期',
  batchProgress: '正在发布',
      batchConfirm: '按排期序号逐条发布队列里的视频？每一条会按「抖音 → 视频号 → 小红书」顺序发，跑完才知道结果。',
      batchNone: '队列里还没有带排期的视频',
      stopPublish: '停止发布',
      resumePublish: '已停止 · 继续',
      hintStop: '立刻中断正在跑的发布：正在做的事停在当前这一步，不会继续点发布，也不会再发下一条',
      hintResume: '解除停止状态，之后可以重新点发布（已经成功的平台不会重复提交）',
      search: '搜索标题、标签、合集',

      emptyTitle: '队列还是空的',
      emptyDesc: '点「新建视频」写第一条，也可以让助手按品牌档案直接排好一周的档期。',
      emptyFilter: '没有匹配的条目',

      sectionBasic: '基本信息',
      sectionPlan: '发布安排',
      sectionMedia: '视频文件',
      sectionStudio: '创作中心',
      sectionAttempts: '动作记录',

      labelTitle: '标题',
      hintTitle: '建议 20 字左右，前 8 个字最关键',
      labelDesc: '正文 / 简介',
      hintDesc: '写卖点、门店信息、引导评论的句子',
      labelTags: '标签',
      hintTags: '用逗号或空格分隔，最多 12 个，发布时自动带 #',
      labelCollection: '合集',
      hintCollection: '填已有合集名，留空表示不加合集',

      labelPlatforms: '发布平台',
      labelOrder: '发布顺序',
      hintOrder: '一条视频勾了多个平台时，按「抖音 → 视频号 → 小红书」依次发，前一个成功后才启动下一个',
      orderNone: '未排期',
      labelDouyinAt: '抖音发布时间',
      labelShipinhaoAt: '视频号发布时间',
      labelXiaohongshuAt: '小红书发布时间',
      hintDouyinAt: '抖音单独一档时间；只对勾了抖音的条目生效',
      hintShipinhaoAt: '视频号单独一档时间；只对勾了视频号的条目生效',
      hintXiaohongshuAt: '小红书单独一档时间；只对勾了小红书的条目生效',
      hintNoTime: '留空表示这个平台不排期',
      copyTimeAcross: '抖音时间套到另两个平台',
      clearTimes: '清空三个时间',
      labelLocation: '地理位置',
      hintLocation: '填地点关键词，发布时到抖音「位置」里搜，有吻合的地址才会选中；留空就不加位置',
      placeholderLocation: '例如：肇庆市',
      locationEmpty: '不加位置',
      labelDue: '定时发布',
      hintDue: '留空表示不排期；到点后按下面的发布通道处理',
      labelStatus: '当前状态',
      statusBroken: '这条的排期时间已经过了，保存后会立刻进入待发布状态',

      mediaNone: '还没有选视频文件',
      mediaMissing: '原文件找不到了，请重新选一个',
      mediaPick: '选择视频',
      mediaCover: '选择封面',
      mediaCoverNone: '未选封面',

      save: '保存',
      saveSchedule: '保存并生效',
      publishNow: '立即发布',
      dryRun: '试填并核对',
      dryRunTip: '只把表单填好、逐项核对，不点发布',
      unschedule: '取消排期',
      markPublished: '标记已发布',
      duplicate: '复制一条',
      remove: '删除',

      saved: '已保存',
      needTitle: '先填标题',
      confirmRemove: '确定删除这条视频？删掉不会影响本地文件。',
      noAttempts: '还没有动作记录',
      openStudio: '去创作中心',

      sectionChannel: '发布通道',
      channelAssisted: '人工确认通道',
      channelAssistedDesc: '到点后插件自动拉起 Chrome 浏览器，把这条视频的文件送进创作中心上传框，边传边填标题、标签、位置和发布时间。需要浏览器里登录着对应账号。',
      channelWebhook: 'Webhook 自动通道',
      channelWebhookDesc: '到点后把发布包 POST 给你的桥接服务，由它负责真正上传。需要你已有自动化流水线或第三方分发工具。',
      labelWebhookUrl: '桥接地址',
      hintWebhookUrl: '例如 http://127.0.0.1:8848/publish',
      labelWebhookToken: '访问令牌（可选）',
      hintWebhookToken: '会以 Authorization: Bearer 发送',

      sectionDefaults: '默认设置',
      sectionBrowser: '浏览器',
      labelBrowserDir: '浏览器目录',
      hintBrowserDir: '自动发布时启动的就是这个目录里的 chrome.exe（换浏览器就改这里）',
      labelBrowserPort: '调试端口',
      hintBrowserPort: '默认 9333，被占用时可以换一个',
      labelDouyinAccount: '抖音账号（防发错号）',
      hintDouyinAccount: '填当前登录的账号名或抖音号；浏览器里登录的账号对不上就不发',
      browserOpen: '打开浏览器',
      browserRestart: '重启浏览器（带调试端口）',
      browserClose: '关闭浏览器',
      browserShow: '把浏览器调到最前',
      hintBrowserShow: '浏览器现在一直留在桌面上（不再挪到屏幕外）。发布时如果想看一眼或者手动接管，点「把浏览器调到最前」，窗口会置前，正在跑的流程不会中断。',
      browserImportProfile: '导入 Chrome 登录态',
      hintBrowserImportProfile: '插件启动的 Chrome 用独立登录目录（Chrome 136+ 不允许对日常 profile 开调试端口），所以平时 Chrome 里的登录不会带过来。点这个会把 Chrome 的 Cookie、登录数据复制进插件专用目录；先完全退出 Chrome，再点。',
      hintPickPlatform: '先在上面勾选要发的平台，勾了哪个才会出现它自己的发布时间。',
      hintBrowserRestart: '如果浏览器本身开着但没带调试端口，点这个：会先关掉再带端口打开，登录状态不会丢',
      labelDefaultPlatforms: '新视频默认平台',
      labelAutoDue: '到点自动处理',
      hintAutoDue: '关掉后只标记时间，不自动触发',
      labelSound: '发布成功提示音',
      hintSound: '跑完并真正提交成功时响一声（在后台跑也能听见）',
      labelWatchdog: '卡住复查间隔',
      hintWatchdog: '单位秒；发布时每隔这么久看一眼页面，卡在上传或按钮不可点就自动处理，直到点出发布',
      labelRetry: '每个平台失败重试次数',
      hintRetry: '卡住或失败后自动重来几次（每次都会重新开页面、重新核对）；次数用完还不行，记录里会写明卡在哪一步',
      saveSettings: '保存设置',
    }

    const STATUS_TONE = {
      draft: 'idle',
      scheduled: 'warn',
      ready: 'warn',
      publishing: 'warn',
      published: 'success',
      failed: 'error',
    }

    const STATUS_TEXT = {
      draft: '草稿',
      scheduled: '已排期',
      ready: '待人工发布',
      publishing: '发布中',
      published: '已发布',
      failed: '失败',
    }

    const translate = key => DICT[key] || key

    let refreshFromHost = () => {}

    async function request(action, payload) {
      const response = await window.fetch('/video-publisher/api', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, payload: payload || {} }),
      })
      const value = await response.json().catch(() => ({ ok: false, message: 'Host 没有返回可解析的内容' }))
      if (!response.ok || !value.ok) throw new Error(value.message || `请求失败（${response.status}）`)
      return value
    }

    async function uploadFile(file, kind) {
      const query = `?name=${encodeURIComponent(file.name || 'video')}&kind=${kind}`
      const response = await window.fetch(`/video-publisher/upload${query}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: file,
      })
      const value = await response.json().catch(() => ({ ok: false, message: '上传失败' }))
      if (!response.ok || !value.ok) throw new Error(value.message || '上传失败')
      return value
    }

    function pad(value) {
      return String(value).padStart(2, '0')
    }

    function toLocalInput(iso) {
      if (!iso) return ''
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return ''
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    function fromLocalInput(value) {
      if (!value) return ''
      const date = new Date(value)
      return Number.isNaN(date.getTime()) ? '' : date.toISOString()
    }

    function formatMoment(iso, withDate) {
      if (!iso) return '—'
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return '—'
      const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`
      if (withDate === false) return time
      const today = new Date()
      const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate()
      if (sameDay) return `今天 ${time}`
      return `${date.getMonth() + 1}月${date.getDate()}日 ${time}`
    }

    function formatSize(bytes) {
      const value = Number(bytes) || 0
      if (!value) return ''
      if (value < 1024) return `${value} B`
      if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
      if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
      return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`
    }

    function parseTags(text) {
      return String(text || '')
        .split(/[,，;；\s#]+/)
        .map(entry => entry.trim())
        .filter(Boolean)
        .slice(0, 12)
    }

    // 多平台发布顺序：和宿主（index.js）的 PLATFORM_ORDER 保持一致，面板上只是提示用。
    const PLATFORM_ORDER = ['douyin', 'shipinhao', 'xiaohongshu']

    // 每个平台的独立发布时间：key = 平台 id，值分别是条目字段 / 文案键 / 提示文案键。
    const TIME_KEYS = { douyin: 'douyinAt', shipinhao: 'shipinhaoAt', xiaohongshu: 'xiaohongshuAt' }
    const TIME_LABELS = { douyin: 'labelDouyinAt', shipinhao: 'labelShipinhaoAt', xiaohongshu: 'labelXiaohongshuAt' }
    const TIME_HINTS = { douyin: 'hintDouyinAt', shipinhao: 'hintShipinhaoAt', xiaohongshu: 'hintXiaohongshuAt' }

    function sortPlatforms(list) {
      const weight = id => {
        const index = PLATFORM_ORDER.indexOf(id)
        return index < 0 ? PLATFORM_ORDER.length : index
      }
      return (Array.isArray(list) ? list.slice() : []).sort((left, right) => weight(left) - weight(right))
    }

    function emptyDraft(platforms) {
      return {
        id: '',
        title: '',
        description: '',
        tagsText: '',
        collection: '',
        platforms: Array.isArray(platforms) && platforms.length > 0 ? platforms.slice() : ['douyin'],
        mediaPath: '',
        mediaName: '',
        mediaSize: 0,
        mediaUrl: '',
        mediaExists: false,
        coverPath: '',
        coverUrl: '',
        douyinAt: '',
        shipinhaoAt: '',
        xiaohongshuAt: '',
        location: '',
        status: 'draft',
        note: '',
        attempts: [],
      }
    }

    function draftFromItem(item) {
      return {
        id: item.id || '',
        title: item.title || '',
        description: item.description || '',
        tagsText: (item.tags || []).join(' '),
        collection: item.collection || '',
        platforms: Array.isArray(item.platforms) && item.platforms.length > 0 ? item.platforms.slice() : ['douyin'],
        mediaPath: item.mediaPath || '',
        mediaName: item.mediaName || '',
        mediaSize: item.mediaSize || 0,
        mediaUrl: item.mediaUrl || '',
        mediaExists: Boolean(item.mediaExists),
        coverPath: item.coverPath || '',
        coverUrl: item.coverUrl || '',
        douyinAt: toLocalInput(item.douyinAt),
        shipinhaoAt: toLocalInput(item.shipinhaoAt),
        xiaohongshuAt: toLocalInput(item.xiaohongshuAt),
        location: item.location || '',
        status: item.status || 'draft',
        note: item.note || '',
        attempts: Array.isArray(item.attempts) ? item.attempts.slice() : [],
      }
    }

    const CSS = `
.vp-root{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}
.vp-head{display:flex;align-items:center;gap:12px;padding:14px 20px;border-bottom:1px solid var(--dsw-alias-border-l1);flex:none}
.vp-head-text{min-width:0}
.vp-h1{margin:0;font-size:16px;font-weight:600;letter-spacing:.2px}
.vp-sub{margin-top:3px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.vp-spacer{flex:1 1 auto}
.vp-seg{display:flex;gap:2px;padding:2px;border:1px solid var(--dsw-alias-border-l1);border-radius:9px;background:var(--dsw-alias-bg-layer-1)}
.vp-seg-btn{border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;padding:5px 12px;border-radius:7px;cursor:pointer;white-space:nowrap}
.vp-seg-btn:hover{color:var(--dsw-alias-label-primary)}
.vp-seg-btn.on{background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary);font-weight:600}
.vp-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:32px;padding:0 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}
.vp-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}
.vp-btn:disabled{opacity:.45;cursor:default}
.vp-btn.small{height:28px;padding:0 10px;font-size:12.5px}
.vp-btn.primary{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 11%,transparent);font-weight:600}
.vp-btn.primary:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-brand-primary) 18%,transparent)}
.vp-btn.danger{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-border-l1)}
.vp-btn.danger:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 35%,var(--dsw-alias-border-l1))}
.vp-notice{margin:10px 20px 0;padding:8px 12px;border-radius:8px;font-size:12.5px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);flex:none}
.vp-notice.error{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent)}
.vp-body{flex:1 1 auto;min-height:0;display:grid;grid-template-columns:296px minmax(0,1fr)}
.vp-rail{display:flex;flex-direction:column;min-height:0;border-right:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}
.vp-rail-top{padding:12px 12px 8px;display:flex;flex-direction:column;gap:8px}
.vp-search-wrap{position:relative}
.vp-search-wrap svg{position:absolute;left:9px;top:50%;transform:translateY(-50%);color:var(--dsw-alias-label-secondary);pointer-events:none}
.vp-search{width:100%;box-sizing:border-box;height:30px;padding:0 10px 0 28px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;outline:none}
.vp-search:focus{border-color:var(--dsw-alias-brand-primary)}
.vp-search::placeholder{color:var(--dsw-alias-label-secondary);opacity:.8}
.vp-count{display:flex;justify-content:space-between;font-size:11.5px;color:var(--dsw-alias-label-secondary);padding:0 2px}
.vp-rows{flex:1 1 auto;min-height:0;overflow:auto;padding:0 8px 12px;display:flex;flex-direction:column;gap:6px}
.vp-row{display:flex;flex-direction:column;gap:6px;width:100%;text-align:left;padding:10px 11px;border-radius:10px;border:1px solid transparent;background:var(--dsw-alias-bg-base);color:inherit;font:inherit;cursor:pointer;box-sizing:border-box}
.vp-row:hover{border-color:var(--dsw-alias-border-l2)}
.vp-row.on{border-color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 7%,var(--dsw-alias-bg-base))}
.vp-row-top{display:flex;align-items:flex-start;gap:8px;justify-content:space-between}
.vp-order{flex:0 0 auto;font-size:10px;line-height:1.6;padding:0 5px;border-radius:999px;color:var(--dsw-alias-label-secondary);background:color-mix(in srgb, var(--dsw-alias-label-secondary) 12%, transparent)}
.vp-row-title{font-size:13px;font-weight:500;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;word-break:break-word}
.vp-row-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.vp-sep{width:3px;height:3px;border-radius:50%;background:currentColor;opacity:.55}
.vp-rail-empty{padding:20px 14px;font-size:12px;color:var(--dsw-alias-label-secondary);text-align:center;line-height:1.7}
.vp-chip{display:inline-flex;align-items:center;gap:5px;height:20px;padding:0 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font-size:11px;white-space:nowrap;flex:none}
.vp-chip i{width:5px;height:5px;border-radius:50%;background:currentColor}
.vp-chip.idle{color:var(--dsw-alias-state-idle-primary)}
.vp-chip.warn{color:var(--dsw-alias-state-warn-primary)}
.vp-chip.success{color:var(--dsw-alias-state-success-primary)}
.vp-chip.error{color:var(--dsw-alias-state-error-primary)}
.vp-main{display:flex;flex-direction:column;min-height:0;min-width:0}
.vp-detail{flex:1 1 auto;min-height:0;overflow:auto;padding:16px 20px 20px}
.vp-section{border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:14px 16px;margin-bottom:12px}
.vp-section:last-child{margin-bottom:0}
.vp-section-title{display:flex;align-items:center;gap:8px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary);letter-spacing:.4px;margin-bottom:12px}
.vp-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 14px}
.vp-field{min-width:0}
.vp-field.wide{grid-column:1 / -1}
.vp-label{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary);margin-bottom:6px}
.vp-counter{font-variant-numeric:tabular-nums;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.vp-counter.over{color:var(--dsw-alias-state-warn-primary)}
.vp-input,.vp-textarea,.vp-select{width:100%;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;padding:7px 10px;outline:none}
.vp-input:focus,.vp-textarea:focus,.vp-select:focus{border-color:var(--dsw-alias-brand-primary)}
.vp-input::placeholder,.vp-textarea::placeholder{color:var(--dsw-alias-label-secondary);opacity:.75}
.vp-textarea{resize:vertical;min-height:80px;line-height:1.65}
.vp-hint{margin-top:6px;font-size:11.5px;color:var(--dsw-alias-label-secondary);display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.vp-hint.warn{color:var(--dsw-alias-state-warn-primary)}
.vp-tags{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;min-height:0}
.vp-tag{font-size:11.5px;padding:2px 9px;border-radius:999px;color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 11%,transparent)}
.vp-plats{display:flex;flex-wrap:wrap;gap:8px}
.vp-time-actions{grid-column:1/-1;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.vp-loc{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.vp-loc .vp-input{flex:1 1 220px;min-width:180px}
.vp-plat{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 11px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;cursor:pointer}
.vp-plat:hover{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}
.vp-plat.on{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,var(--dsw-alias-bg-base));font-weight:500}
.vp-plat .vp-tick{font-size:11px;opacity:.9}
.vp-status-line{display:flex;align-items:center;gap:8px;height:34px}
.vp-media{display:flex;align-items:center;gap:12px;padding:12px;border-radius:10px;border:1px dashed var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}
.vp-thumb{width:54px;height:70px;flex:none;border-radius:8px;overflow:hidden;background:var(--dsw-alias-bg-layer-2);display:flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-secondary)}
.vp-thumb img{width:100%;height:100%;object-fit:cover;display:block}
.vp-media-main{flex:1 1 auto;min-width:0}
.vp-media-name{font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.vp-media-btns{display:flex;flex-wrap:wrap;gap:8px;margin-top:9px}
.vp-file{display:none}
.vp-links{display:flex;flex-wrap:wrap;gap:8px}
.vp-link{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 11px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-brand-primary);font-size:12.5px;text-decoration:none}
.vp-link:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 9%,transparent);border-color:var(--dsw-alias-brand-primary)}
.vp-attempts{display:flex;flex-direction:column;gap:9px}
.vp-attempt-wrap{display:flex;flex-direction:column;gap:3px}
.vp-attempt-steps{display:flex;flex-direction:column;gap:1px;padding-left:18px;font-size:11px;color:var(--dsw-alias-label-secondary);line-height:1.65;opacity:.9}
.vp-attempt{display:flex;gap:9px;font-size:11.5px;color:var(--dsw-alias-label-secondary);line-height:1.6}
.vp-attempt b{flex:none;font-weight:600;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
.vp-muted{font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.7}
.vp-actions{flex:none;display:flex;align-items:center;gap:8px;padding:12px 20px;border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);flex-wrap:wrap}
.vp-radio-row{display:flex;gap:10px;align-items:flex-start;padding:12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);cursor:pointer;margin-bottom:8px}
.vp-radio-row:last-of-type{margin-bottom:0}
.vp-radio-row.on{border-color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 7%,var(--dsw-alias-bg-base))}
.vp-radio-row input{margin:2px 0 0;accent-color:var(--dsw-alias-brand-primary);flex:none}
.vp-radio-title{font-size:13px;font-weight:600}
.vp-radio-desc{margin-top:4px;font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.65}
.vp-check{display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer}
.vp-check input{accent-color:var(--dsw-alias-brand-primary)}
.vp-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;flex:1 1 auto;padding:48px 24px;text-align:center}
.vp-empty-icon{color:var(--dsw-alias-label-secondary);opacity:.7}
.vp-empty-title{font-size:14px;font-weight:600}
.vp-empty-desc{font-size:12.5px;color:var(--dsw-alias-label-secondary);max-width:340px;line-height:1.75}
`

    function StatusChip(props) {
      const status = props.status || 'draft'
      return h(
        'span',
        { className: `vp-chip ${STATUS_TONE[status] || 'idle'}` },
        h('i', null),
        STATUS_TEXT[status] || status,
      )
    }

    function Icon(props) {
      const size = props.size || 20
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: 2.75, y: 5.25, width: 18.5, height: 13.5, rx: 3, stroke: 'currentColor', strokeWidth: 1.6 }),
        h('path', { d: 'M10.4 9.7l4.2 2.3-4.2 2.3V9.7z', fill: 'currentColor' }),
      )
    }

    function Field(props) {
      return h(
        'div',
        { className: `vp-field${props.wide ? ' wide' : ''}` },
        h('div', { className: 'vp-label' }, h('span', null, props.label), props.extra || null),
        props.children,
        props.hint ? h('div', { className: `vp-hint${props.hintTone ? ` ${props.hintTone}` : ''}` }, props.hint) : null,
      )
    }

    function Panel() {
      const [snapshot, setSnapshot] = React.useState(null)
      const [draft, setDraft] = React.useState(null)
      const [tab, setTab] = React.useState('queue')
      const [notice, setNotice] = React.useState('')
      const [noticeIsError, setNoticeIsError] = React.useState(false)
      const [busy, setBusy] = React.useState('')
      const [query, setQuery] = React.useState('')
      const [settingsDraft, setSettingsDraft] = React.useState(null)

      const applySnapshot = React.useCallback(value => {
        setSnapshot(value)
        setSettingsDraft(current => current || { ...value.settings })
      }, [])

      const load = React.useCallback(async () => {
        try {
          const value = await request('state')
          applySnapshot(value.state)
          return value.state
        } catch (error) {
          setNotice(String((error && error.message) || error))
          setNoticeIsError(true)
          return null
        }
      }, [applySnapshot])

      React.useEffect(() => {
        refreshFromHost = () => { void load() }
        void load()
        return () => { refreshFromHost = () => {} }
      }, [load])

      const items = (snapshot && snapshot.items) || []
      const stopped = Boolean(snapshot && snapshot.stopped)
      const batching = Boolean(snapshot && snapshot.batching)
      const platforms = (snapshot && snapshot.platforms) || {}
      const platformIds = Object.keys(platforms)
      const platformLabel = id => (platforms[id] && platforms[id].label) || id
      const platformNames = list => (Array.isArray(list) ? list.map(platformLabel).join(' / ') : '')

      /** Rail meta line: each platform's own publish time, or 未排期. */
      const rowTime = item => {
        const parts = []
        if (item.douyinAt) parts.push(`抖音 ${formatMoment(item.douyinAt)}`)
        if (item.shipinhaoAt) parts.push(`视频号 ${formatMoment(item.shipinhaoAt)}`)
        if (item.xiaohongshuAt) parts.push(`小红书 ${formatMoment(item.xiaohongshuAt)}`)
        if (parts.length === 0) parts.push(item.dueAt ? formatMoment(item.dueAt) : '未排期')
        return parts.join(' · ')
      }

      const selectNew = React.useCallback(() => {
        const settings = (snapshot && snapshot.settings) || {}
        const draftNext = emptyDraft(settings.defaultPlatforms)
        if (settings.defaultLocation) draftNext.location = settings.defaultLocation
        setDraft(draftNext)
        setNotice('')
        setNoticeIsError(false)
      }, [snapshot])

      const selectItem = React.useCallback(item => {
        setDraft(draftFromItem(item))
        setNotice('')
        setNoticeIsError(false)
      }, [])

      React.useEffect(() => {
        if (draft || !snapshot) return
        // 先恢复上次没保存完的草稿（切到别的页面/重启再回来，编辑状态还在），没有草稿才自动选第一条。
        const saved = snapshot.draft && snapshot.draft.item
        if (saved && (saved.title || saved.mediaPath || saved.id)) {
          setDraft({ ...emptyDraft(saved.platforms), ...draftFromItem(saved) })
          return
        }
        if (items.length > 0) setDraft(draftFromItem(items[0]))
      }, [draft, items, snapshot])

      // 边打字边把草稿存到宿主：切换页面不丢编辑内容（用户 2026-11-25 要求）。
      React.useEffect(() => {
        if (!draft) return undefined
        if (!draft.title && !draft.description && !draft.mediaPath && !draft.id) return undefined
        const timer = setTimeout(() => {
          void request('draft', { item: itemPayload(draft) }).catch(() => {})
        }, 900)
        return () => clearTimeout(timer)
      }, [draft])

      const say = (message, isError) => {
        setNotice(message)
        setNoticeIsError(Boolean(isError))
      }

      const patch = (key, value) => setDraft(current => ({ ...(current || emptyDraft()), [key]: value }))

      const togglePlatform = id => {
        setDraft(current => {
          const base = current || emptyDraft()
          const has = base.platforms.includes(id)
          const next = has ? base.platforms.filter(entry => entry !== id) : [...base.platforms, id]
          return { ...base, platforms: next.length > 0 ? next : [id] }
        })
      }

      const run = async (label, work) => {
        if (busy) return
        setBusy(label)
        try {
          await work()
        } catch (error) {
          say(String((error && error.message) || error), true)
        } finally {
          setBusy('')
        }
      }

      const itemPayload = current => ({
        id: current.id,
        title: current.title,
        description: current.description,
        tags: parseTags(current.tagsText),
        collection: current.collection,
        location: current.location,
        platforms: current.platforms,
        mediaPath: current.mediaPath,
        mediaName: current.mediaName,
        mediaSize: current.mediaSize,
        coverPath: current.coverPath,
        douyinAt: fromLocalInput(current.douyinAt),
        shipinhaoAt: fromLocalInput(current.shipinhaoAt),
        xiaohongshuAt: fromLocalInput(current.xiaohongshuAt),
        status: current.status,
        note: current.note,
      })

      const save = async current => {
        const value = await request('save', { item: itemPayload(current) })
        applySnapshot(value.state)
        const saved = value.state.items.find(entry => entry.id === value.item.id)
        if (saved) setDraft(draftFromItem(saved))
        // 已经落库了，草稿备份就没用了（不然下次打开会拿旧草稿盖住新内容）。
        void request('draft', { clear: true }).catch(() => {})
        return value
      }

      const handleSave = () => run('save', async () => {
        if (!draft) return
        if (!draft.title.trim()) {
          say(translate('needTitle'), true)
          return
        }
        await save(draft)
        say(translate('saved'), false)
      })

      const handlePublish = () => run('publish', async () => {
        if (!draft) return
        if (!draft.title.trim()) {
          say(translate('needTitle'), true)
          return
        }
        await save(draft)
        const value = await request('publish', { id: draft.id })
        applySnapshot(value.state)
        const published = value.state.items.find(entry => entry.id === draft.id)
        if (published) setDraft(draftFromItem(published))
        say(published ? `已交给发布通道：${published.channelResult || '已处理'}` : translate('saved'), false)
      })

      const handleDryRun = () => run('dryrun', async () => {
        if (!draft) return
        if (!draft.title.trim()) {
          say(translate('needTitle'), true)
          return
        }
        const saved = await request('save', { item: itemPayload(draft) })
        const id = saved.item.id
        const value = await request('dryrun', { id })
        applySnapshot(value.state)
        const next = value.state.items.find(entry => entry.id === id)
        if (next) setDraft(draftFromItem(next))
        const message = (next && next.channelResult) || value.item && value.item.channelResult || ''
        const passed = Boolean(next) && next.status !== 'failed'
        say(passed ? `核对结果：${message}` : `核对没通过：${message}`, !passed)
      })

      /* 用户要求（m07723）：发布中途一键停止 / 继续。 */
      const handleStop = () => run(stopped ? 'resume' : 'stop', async () => {
        const result = await request(stopped ? 'resume' : 'stop', stopped ? {} : { reason: '用户点了「停止发布」' })
        if (result.state) applySnapshot(result.state)
        else await load()
        say(result.message || (stopped ? '已解除停止' : '已停止发布'), false)
      })

      const handleBatch = () => run('batch', async () => {
        const queued = items.filter(item => item.status !== 'published' && item.status !== 'publishing' && item.dueAt)
        if (queued.length === 0) {
          say(translate('batchNone'), true)
          return
        }
        const started = await request('batch', { background: true })
        if (started.state) applySnapshot(started.state)
        say(started.message || '已开始按排期顺序发布', false)
        const deadline = Date.now() + 90 * 60 * 1000
        let latest = started
        while (Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 5000))
          latest = await request('state')
          if (!latest || !latest.state) continue
          applySnapshot(latest.state)
          if (!latest.state.batching) break
        }
        const rows = latest && latest.state ? latest.state.items.filter(item => queued.some(entry => entry.id === item.id)) : []
        const failed = rows.filter(item => item.status === 'failed')
        if (rows.length === 0) {
          say('批量发布已经跑完，结果看每条的动作记录', false)
          return
        }
        say(
          failed.length > 0
            ? `批量发布结束：${rows.length - failed.length} 条已处理，${failed.length} 条没成功（${failed.map(item => item.title).join('、')}）`
            : `批量发布结束：${rows.length} 条都按排期顺序处理完了`,
          failed.length > 0,
        )
      })

      const handleBrowser = op => run('browser', async () => {
        const value = await request('browser', { op })
        const info = value.browser || {}
        const up = info.cdp ? `调试端口已连上（${info.cdp}）` : '调试端口没连上'
        say(value.ok ? `${value.message || '浏览器已就绪'}：${up}` : (value.message || '浏览器操作失败'), !value.ok)
        // 显示/隐藏会把选择记进设置，这里同步一下草稿，免得之后点「保存设置」把它写回去。
        if (value.ok && op === 'show') {
          try {
            const next = await request('state')
            if (next && next.state) {
              applySnapshot(next.state)
              if (next.state.settings) setSettingsDraft({ ...next.state.settings })
            }
          } catch {
            /* 同步失败不影响浏览器的操作结果 */
          }
        }
      })

      // 把日常 Chrome 的登录态导进插件专用 profile：插件不共用 Chrome 默认目录，
      // 所以「平时浏览器里登录过」不等于自动化窗口里也登录了。
      const handleImportProfile = () => run('importProfile', async () => {
        const yes = window.confirm('导入前请先把 Chrome 完全退出（任务栏里的窗口也关掉），否则 Cookie 被占用会复制失败。继续吗？')
        if (!yes) return
        const value = await request('importProfile', {})
        say(value.message || (value.ok ? '已导入' : '导入失败'), !value.ok)
      })

      const handleUnschedule = () => run('unschedule', async () => {
        if (!draft || !draft.id) return
        const value = await request('unschedule', { id: draft.id })
        applySnapshot(value.state)
        const next = value.state.items.find(entry => entry.id === draft.id)
        if (next) setDraft(draftFromItem(next))
        say('已取消排期', false)
      })

      const handleMarkPublished = () => run('mark', async () => {
        if (!draft || !draft.id) return
        const value = await request('markPublished', { id: draft.id })
        applySnapshot(value.state)
        const next = value.state.items.find(entry => entry.id === draft.id)
        if (next) setDraft(draftFromItem(next))
        say('已标记为已发布', false)
      })

      const handleDelete = () => run('delete', async () => {
        if (!draft || !draft.id) return
        if (!window.confirm(translate('confirmRemove'))) return
        const value = await request('delete', { id: draft.id })
        applySnapshot(value.state)
        const remaining = value.state.items
        setDraft(remaining.length > 0 ? draftFromItem(remaining[0]) : null)
        say('已删除', false)
      })

      const handleDuplicate = () => run('duplicate', async () => {
        if (!draft || !draft.id) return
        const value = await request('duplicate', { id: draft.id })
        applySnapshot(value.state)
        const copy = value.state.items.find(entry => entry.id === value.item.id)
        if (copy) setDraft(draftFromItem(copy))
        say('已复制一条草稿', false)
      })

      const handleUpload = async (file, kind) => {
        if (!file || !draft) return
        await run('upload', async () => {
          const value = await uploadFile(file, kind)
          if (kind === 'cover') {
            setDraft(current => ({
              ...(current || emptyDraft()),
              coverPath: value.path,
              coverUrl: `/video-publisher/media/${encodeURIComponent(String(value.path).split(/[\\/]/).pop())}`,
            }))
            say('封面已上传', false)
          } else {
            setDraft(current => ({
              ...(current || emptyDraft()),
              mediaPath: value.path,
              mediaName: value.name,
              mediaSize: value.size,
              mediaUrl: `/video-publisher/media/${encodeURIComponent(String(value.path).split(/[\\/]/).pop())}`,
              mediaExists: true,
            }))
            say('视频已上传', false)
          }
        })
      }

      const saveSettings = () => run('settings', async () => {
        const value = await request('settings', { settings: settingsDraft || {} })
        applySnapshot(value.state)
        setSettingsDraft({ ...value.state.settings })
        say(translate('saved'), false)
      })

      const filtered = items.filter(item => {
        const needle = query.trim().toLowerCase()
        if (!needle) return true
        const haystack = [item.title, (item.tags || []).join(' '), item.collection, item.note].join(' ').toLowerCase()
        return haystack.includes(needle)
      })

      const scheduledCount = items.filter(item => item.status === 'scheduled').length
      const readyCount = items.filter(item => item.status === 'ready').length
      const batchCount = items.filter(item => item.status !== 'published' && item.status !== 'publishing' && item.dueAt).length
      const activeId = draft && draft.id

      /* ---------- 头部 ---------- */
      const header = h(
        'div',
        { className: 'vp-head' },
        h(
          'div',
          { className: 'vp-head-text' },
          h('h2', { className: 'vp-h1' }, DICT.panel),
          h('div', { className: 'vp-sub' }, DICT.subtitle),
        ),
        h('div', { className: 'vp-spacer' }),
        h(
          'div',
          { className: 'vp-seg' },
          h('button', { type: 'button', className: `vp-seg-btn${tab === 'queue' ? ' on' : ''}`, onClick: () => setTab('queue') }, DICT.tabQueue),
          h('button', { type: 'button', className: `vp-seg-btn${tab === 'settings' ? ' on' : ''}`, onClick: () => setTab('settings') }, DICT.tabSettings),
        ),
        h('button', { type: 'button', className: 'vp-btn', onClick: () => run('refresh', load), disabled: Boolean(busy) }, DICT.refresh),
        h(
          'button',
          {
            type: 'button',
            className: stopped ? 'vp-btn danger' : 'vp-btn',
            onClick: handleStop,
            title: stopped ? DICT.hintResume : DICT.hintStop,
          },
          stopped ? DICT.resumePublish : DICT.stopPublish,
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'vp-btn',
            onClick: handleBatch,
            disabled: Boolean(busy) || batchCount === 0,
            title: batchCount > 0 ? `按排期序号依次发布 ${batchCount} 条` : DICT.batchNone,
          },
          batchCount > 0 ? `${DICT.batch}(${batchCount})` : DICT.batch,
        ),
        h('button', { type: 'button', className: 'vp-btn primary', onClick: () => { setTab('queue'); selectNew() } }, DICT.create),
      )

      const noticeBar = notice
        ? h('div', { className: `vp-notice${noticeIsError ? ' error' : ''}` }, notice)
        : null

      // 批量发布进行中：把「第几条 / 正在发哪个平台」摆在最上面，
      // 否则一条视频在后台慢慢传时面板看起来像没反应（用户反馈 m09932）。
      const batchInfo = snapshot && snapshot.batch
      const batchBar = batchInfo
        ? h(
            'div',
            { className: 'vp-notice' },
            `${DICT.batchProgress}：第 ${batchInfo.index}/${batchInfo.total} 条 · ${batchInfo.title || '（无标题）'}${batchInfo.platform ? ` · ${(snapshot.platforms && snapshot.platforms[batchInfo.platform] && snapshot.platforms[batchInfo.platform].label) || batchInfo.platform}` : ''}`,
          )
        : null

      /* ---------- 左侧列表 ---------- */
      const listPane = h(
        'div',
        { className: 'vp-rail' },
        h(
          'div',
          { className: 'vp-rail-top' },
          h(
            'div',
            { className: 'vp-search-wrap' },
            h(
              'svg',
              { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
              h('circle', { cx: 10.5, cy: 10.5, r: 6.5, stroke: 'currentColor', strokeWidth: 1.8 }),
              h('path', { d: 'M15.4 15.4L21 21', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
            ),
            h('input', {
              className: 'vp-search',
              value: query,
              placeholder: DICT.search,
              onChange: event => setQuery(event.target.value),
            }),
          ),
          h(
            'div',
            { className: 'vp-count' },
            h('span', null, `共 ${items.length} 条`),
            h('span', null, `已排期 ${scheduledCount} · 待发 ${readyCount}`),
          ),
        ),
        h(
          'div',
          { className: 'vp-rows' },
          filtered.length === 0
            ? h('div', { className: 'vp-rail-empty' }, items.length === 0 ? DICT.emptyDesc : DICT.emptyFilter)
            : filtered.map((item, index) => h(
              'button',
              {
                key: item.id,
                type: 'button',
                className: `vp-row${item.id === activeId ? ' on' : ''}`,
                onClick: () => selectItem(item),
              },
              h(
                'div',
                { className: 'vp-row-top' },
                item.dueAt ? h('span', { className: 'vp-order' }, `#${index + 1}`) : null,
                h('div', { className: 'vp-row-title' }, item.title || '未命名视频'),
                h(StatusChip, { status: item.status }),
              ),
              h(
                'div',
                { className: 'vp-row-meta' },
                h('span', null, rowTime(item)),
                h('span', { className: 'vp-sep' }),
                h('span', null, platformNames(item.platforms)),
                item.mediaPath && !item.mediaExists ? h('span', { className: 'vp-sep' }) : null,
                item.mediaPath && !item.mediaExists ? h('span', null, '缺文件') : null,
              ),
            )),
        ),
      )

      /* ---------- 详情（只有选中条目时才构建） ---------- */
      let basicSection = null
      let planSection = null
      let mediaSection = null
      let attemptsSection = null
      let queueActions = null

      if (draft) {
      const tags = parseTags(draft.tagsText)
      const titleLength = draft.title.length
      const mediaMissing = Boolean(draft.mediaPath && !draft.mediaExists)

      basicSection = h(
        'div',
        { className: 'vp-section' },
        h('div', { className: 'vp-section-title' }, DICT.sectionBasic),
        h(
          'div',
          { className: 'vp-grid' },
          h(
            Field,
            {
              label: DICT.labelTitle,
              wide: true,
              hint: DICT.hintTitle,
              extra: h('span', { className: `vp-counter${titleLength > 24 ? ' over' : ''}` }, `${titleLength} 字`),
            },
            h('input', {
              className: 'vp-input',
              value: draft.title,
              placeholder: '一句话说清这条视频讲什么',
              onChange: event => patch('title', event.target.value),
            }),
          ),
          h(
            Field,
            { label: DICT.labelDesc, wide: true, hint: DICT.hintDesc },
            h('textarea', {
              className: 'vp-textarea',
              value: draft.description,
              placeholder: '正文可以写卖点、门店信息、引导评论的句子',
              onChange: event => patch('description', event.target.value),
            }),
          ),
          h(
            Field,
            {
              label: DICT.labelTags,
              wide: true,
              hint: DICT.hintTags,
              extra: h('span', { className: 'vp-counter' }, `${tags.length} / 12`),
            },
            h('input', {
              className: 'vp-input',
              value: draft.tagsText,
              placeholder: '示例品牌 时令河鲜 肇庆美食',
              onChange: event => patch('tagsText', event.target.value),
            }),
            tags.length > 0 ? h('div', { className: 'vp-tags' }, tags.map(tag => h('span', { key: tag, className: 'vp-tag' }, `#${tag}`))) : null,
          ),
          h(
            Field,
            { label: DICT.labelCollection, hint: DICT.hintCollection },
            h('input', {
              className: 'vp-input',
              value: draft.collection,
              placeholder: '例如 时令河鲜',
              onChange: event => patch('collection', event.target.value),
            }),
          ),
        ),
      )

      const planSummary = []
      if (draft.douyinAt) planSummary.push(`抖音 ${formatMoment(fromLocalInput(draft.douyinAt))}`)
      if (draft.shipinhaoAt) planSummary.push(`视频号 ${formatMoment(fromLocalInput(draft.shipinhaoAt))}`)
      if (draft.xiaohongshuAt) planSummary.push(`小红书 ${formatMoment(fromLocalInput(draft.xiaohongshuAt))}`)
      const dueLabelText = planSummary.length > 0 ? planSummary.join(' · ') : '不排期，手动发布'

      planSection = h(
        'div',
        { className: 'vp-section' },
        h('div', { className: 'vp-section-title' }, DICT.sectionPlan),
        h(
          'div',
          { className: 'vp-grid' },
          h(
            Field,
            { label: DICT.labelPlatforms, wide: true, hint: `已选 ${draft.platforms.length} 个：${platformNames(draft.platforms)}` },
            h(
              'div',
              { className: 'vp-plats' },
              platformIds.map(id => h(
                'button',
                {
                  key: id,
                  type: 'button',
                  className: `vp-plat${draft.platforms.includes(id) ? ' on' : ''}`,
                  onClick: () => togglePlatform(id),
                },
                draft.platforms.includes(id) ? h('span', { className: 'vp-tick' }, '✓') : null,
                platformLabel(id),
              )) ,
            ),
          ),
          ...platformIds
            .filter(id => TIME_KEYS[id] && draft.platforms.includes(id))
            .map(id => h(
              Field,
              { key: id, label: DICT[TIME_LABELS[id]], hint: DICT[TIME_HINTS[id]] },
              h('input', {
                className: 'vp-input',
                type: 'datetime-local',
                value: draft[TIME_KEYS[id]] || '',
                onChange: event => patch(TIME_KEYS[id], event.target.value),
              }),
            )),
          platformIds.some(id => TIME_KEYS[id] && draft.platforms.includes(id))
            ? null
            : h('div', { className: 'vp-time-empty vp-hint' }, DICT.hintPickPlatform),
          h(
            'div',
            { className: 'vp-time-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'vp-btn small',
                disabled: !draft.douyinAt || draft.platforms.filter(id => TIME_KEYS[id] && id !== 'douyin').length === 0,
                onClick: () => {
                  for (const id of draft.platforms) {
                    if (id !== 'douyin' && TIME_KEYS[id]) patch(TIME_KEYS[id], draft.douyinAt)
                  }
                },
              },
              DICT.copyTimeAcross,
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'vp-btn small',
                disabled: draft.platforms.every(id => !TIME_KEYS[id] || !draft[TIME_KEYS[id]]),
                onClick: () => {
                  for (const id of draft.platforms) {
                    if (TIME_KEYS[id]) patch(TIME_KEYS[id], '')
                  }
                },
              },
              DICT.clearTimes,
            ),
            h('span', { className: 'vp-hint' }, DICT.hintNoTime),
          ),
          h(
            Field,
            {
              label: DICT.labelLocation,
              wide: true,
              hint: draft.platforms.includes('douyin') ? DICT.hintLocation : `${DICT.hintLocation}（当前没勾抖音，这个仅抖音用）`,
            },
            h(
              'div',
              { className: 'vp-loc' },
              h('input', {
                className: 'vp-input',
                type: 'text',
                value: draft.location,
                placeholder: DICT.placeholderLocation,
                onChange: event => patch('location', event.target.value),
              }),
              draft.location
                ? h('button', {
                  type: 'button',
                  className: 'vp-btn small',
                  onClick: () => patch('location', ''),
                }, DICT.locationEmpty)
                : null,
            ),
          ),
          h(
            Field,
            { label: DICT.labelStatus, hint: `计划：${dueLabelText}` },
            h(
              'div',
              { className: 'vp-status-line' },
              h(StatusChip, { status: draft.status }),
              draft.mediaPath ? h('span', { className: `vp-hint${draft.mediaExists ? '' : ' warn'}` }, draft.mediaExists ? '文件就绪' : '缺文件') : null,
            ),
          ),
        ),
      )

      mediaSection = h(
        'div',
        { className: 'vp-section' },
        h('div', { className: 'vp-section-title' }, DICT.sectionMedia),
        h(
          'div',
          { className: 'vp-media' },
          h(
            'div',
            { className: 'vp-thumb' },
            draft.coverUrl
              ? h('img', { src: draft.coverUrl, alt: '封面' })
              : h(
                'svg',
                { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
                h('rect', { x: 3, y: 5, width: 18, height: 14, rx: 2.5, stroke: 'currentColor', strokeWidth: 1.6 }),
                h('path', { d: 'M10.2 9.4l4.6 2.6-4.6 2.6V9.4z', fill: 'currentColor' }),
              ),
          ),
          h(
            'div',
            { className: 'vp-media-main' },
            h('div', { className: 'vp-media-name' }, draft.mediaName || DICT.mediaNone),
            h(
              'div',
              { className: 'vp-hint' },
              draft.mediaPath ? h('span', null, formatSize(draft.mediaSize) || '大小未知') : h('span', null, '选好文件后自动保存到插件目录'),
              draft.coverPath ? h('span', null, '· 已选封面') : null,
            ),
            h(
              'div',
              { className: 'vp-media-btns' },
              h(
                'label',
                { className: 'vp-btn small' },
                DICT.mediaPick,
                h('input', {
                  type: 'file',
                  accept: 'video/*',
                  className: 'vp-file',
                  onChange: event => {
                    const file = event.target.files && event.target.files[0]
                    void handleUpload(file, 'video')
                    event.target.value = ''
                  },
                }),
              ),
              h(
                'label',
                { className: 'vp-btn small' },
                DICT.mediaCover,
                h('input', {
                  type: 'file',
                  accept: 'image/*',
                  className: 'vp-file',
                  onChange: event => {
                    const file = event.target.files && event.target.files[0]
                    void handleUpload(file, 'cover')
                    event.target.value = ''
                  },
                }),
              ),
            ),
          ),
        ),
        mediaMissing ? h('div', { className: 'vp-hint warn' }, DICT.mediaMissing) : null,
      )

      const attempts = draft.attempts || []
      attemptsSection = h(
        'div',
        { className: 'vp-section' },
        h('div', { className: 'vp-section-title' }, DICT.sectionAttempts),
        attempts.length === 0
          ? h('div', { className: 'vp-muted' }, DICT.noAttempts)
          : h(
            'div',
            { className: 'vp-attempts' },
            attempts.map((entry, index) => h(
              'div',
              { key: index, className: 'vp-attempt-wrap' },
              h(
                'div',
                { className: 'vp-attempt' },
                h('b', null, formatMoment(entry.at)),
                h('span', null, `${entry.result === 'published' ? '成功' : entry.result === 'ready' ? '待人工' : entry.result === 'failed' ? '失败' : entry.result}：${entry.message || ''}`),
              ),
              Array.isArray(entry.steps) && entry.steps.length > 0
                ? h(
                  'div',
                  { className: 'vp-attempt-steps' },
                  entry.steps.map((step, stepIndex) => h('div', { key: stepIndex }, `· ${step}`)),
                )
                : null,
            )),
          ),
      )

      queueActions = draft
        ? h(
          'div',
          { className: 'vp-actions' },
          draft.id
            ? h('button', { type: 'button', className: 'vp-btn danger', onClick: handleDelete, disabled: Boolean(busy) }, DICT.remove)
            : null,
          h('div', { className: 'vp-spacer' }),
          draft.id ? h('button', { type: 'button', className: 'vp-btn', onClick: handleDuplicate, disabled: Boolean(busy) }, DICT.duplicate) : null,
          draft.id && draft.status === 'scheduled'
            ? h('button', { type: 'button', className: 'vp-btn', onClick: handleUnschedule, disabled: Boolean(busy) }, DICT.unschedule)
            : null,
          draft.id && draft.status !== 'published'
            ? h('button', { type: 'button', className: 'vp-btn', onClick: handleMarkPublished, disabled: Boolean(busy) }, DICT.markPublished)
            : null,
          h('button', { type: 'button', className: 'vp-btn', onClick: handleDryRun, disabled: Boolean(busy), title: DICT.dryRunTip }, DICT.dryRun),
          h('button', { type: 'button', className: 'vp-btn', onClick: handlePublish, disabled: Boolean(busy) }, DICT.publishNow),
          h('button', { type: 'button', className: 'vp-btn primary', onClick: handleSave, disabled: Boolean(busy) }, DICT.saveSchedule),
        )
        : null
      }

      const detailPane = h(
        'div',
        { className: 'vp-main' },
        draft
          ? h(
            'div',
            { className: 'vp-detail' },
            basicSection,
            planSection,
            mediaSection,
            attemptsSection,
          )
          : h(
            'div',
            { className: 'vp-empty' },
            h('div', { className: 'vp-empty-icon' }, h(Icon, { size: 34 })),
            h('div', { className: 'vp-empty-title' }, DICT.emptyTitle),
            h('div', { className: 'vp-empty-desc' }, DICT.emptyDesc),
            h('button', { type: 'button', className: 'vp-btn primary', onClick: selectNew }, DICT.create),
          ),
        queueActions,
      )

      /* ---------- 设置 ---------- */
      const settings = settingsDraft || {}
      const channel = settings.channel || 'assisted'

      const settingsPane = h(
        'div',
        { className: 'vp-main' },
        h(
          'div',
          { className: 'vp-detail' },
          h(
            'div',
            { className: 'vp-section' },
            h('div', { className: 'vp-section-title' }, DICT.sectionChannel),
            h(
              'label',
              { className: `vp-radio-row${channel === 'assisted' ? ' on' : ''}` },
              h('input', {
                type: 'radio',
                name: 'vp-channel',
                checked: channel === 'assisted',
                onChange: () => setSettingsDraft(current => ({ ...(current || {}), channel: 'assisted' })),
              }),
              h(
                'div',
                null,
                h('div', { className: 'vp-radio-title' }, DICT.channelAssisted),
                h('div', { className: 'vp-radio-desc' }, DICT.channelAssistedDesc),
              ),
            ),
            h(
              'label',
              { className: `vp-radio-row${channel === 'webhook' ? ' on' : ''}` },
              h('input', {
                type: 'radio',
                name: 'vp-channel',
                checked: channel === 'webhook',
                onChange: () => setSettingsDraft(current => ({ ...(current || {}), channel: 'webhook' })),
              }),
              h(
                'div',
                null,
                h('div', { className: 'vp-radio-title' }, DICT.channelWebhook),
                h('div', { className: 'vp-radio-desc' }, DICT.channelWebhookDesc),
              ),
            ),
          ),
          h(
            'div',
            { className: 'vp-section' },
            h('div', { className: 'vp-section-title' }, '桥接配置'),
            h(
              'div',
              { className: 'vp-grid' },
              h(
                Field,
                { label: DICT.labelWebhookUrl, wide: true, hint: DICT.hintWebhookUrl },
                h('input', {
                  className: 'vp-input',
                  value: settings.webhookUrl || '',
                  placeholder: 'http://127.0.0.1:8848/publish',
                  onChange: event => setSettingsDraft(current => ({ ...(current || {}), webhookUrl: event.target.value })),
                }),
              ),
              h(
                Field,
                { label: DICT.labelWebhookToken, wide: true, hint: DICT.hintWebhookToken },
                h('input', {
                  className: 'vp-input',
                  type: 'password',
                  value: settings.webhookToken || '',
                  placeholder: '可选',
                  onChange: event => setSettingsDraft(current => ({ ...(current || {}), webhookToken: event.target.value })),
                }),
              ),
            ),
          ),
          h(
            'div',
            { className: 'vp-section' },
            h('div', { className: 'vp-section-title' }, DICT.sectionBrowser),
            h(
              'div',
              { className: 'vp-grid' },
              h(
                Field,
                { label: DICT.labelBrowserDir, wide: true, hint: DICT.hintBrowserDir },
                h('input', {
                  className: 'vp-input',
                  value: settings.browserDir || '',
                  placeholder: 'C:\\Program Files\\Google\\Chrome\\Application',
                  onChange: event => setSettingsDraft(current => ({ ...(current || {}), browserDir: event.target.value })),
                }),
              ),
              h(
                Field,
                { label: DICT.labelBrowserPort, hint: DICT.hintBrowserPort },
                h('input', {
                  className: 'vp-input',
                  type: 'number',
                  min: 1024,
                  max: 65535,
                  value: settings.browserPort || 9333,
                  onChange: event => setSettingsDraft(current => ({ ...(current || {}), browserPort: Number(event.target.value) || 9333 })),
                }),
              ),
              h(
                Field,
                { label: DICT.labelDouyinAccount, wide: true, hint: DICT.hintDouyinAccount },
                h('input', {
                  className: 'vp-input',
                  value: settings.douyinAccount || '',
                  placeholder: '例如：示例账号名 或 示例抖音号',
                  onChange: event => setSettingsDraft(current => ({ ...(current || {}), douyinAccount: event.target.value })),
                }),
              ),
              h(
                Field,
                { label: DICT.browserOpen, wide: true, hint: `${DICT.hintBrowserRestart}；${DICT.hintBrowserShow}` },
                h(
                  'div',
                  { className: 'vp-time-actions' },
                  h('button', { type: 'button', className: 'vp-btn primary', onClick: () => handleBrowser('open'), disabled: Boolean(busy) }, DICT.browserOpen),
                  h('button', { type: 'button', className: 'vp-btn', onClick: () => handleBrowser('show'), disabled: Boolean(busy) }, DICT.browserShow),
                  h('button', { type: 'button', className: 'vp-btn', onClick: () => handleBrowser('restart'), disabled: Boolean(busy) }, DICT.browserRestart),
                  h('button', { type: 'button', className: 'vp-btn', onClick: handleImportProfile, disabled: Boolean(busy) }, DICT.browserImportProfile),
                  h('button', { type: 'button', className: 'vp-btn danger', onClick: () => handleBrowser('close'), disabled: Boolean(busy) }, DICT.browserClose),
                ),
              ),
            ),
          ),
          h(
            'div',
            { className: 'vp-section' },
            h('div', { className: 'vp-section-title' }, DICT.sectionDefaults),
            h(
              'div',
              { className: 'vp-grid' },
              h(
                Field,
                { label: DICT.labelDefaultPlatforms, wide: true },
                h(
                  'div',
                  { className: 'vp-plats' },
                  platformIds.map(id => {
                    const chosen = Array.isArray(settings.defaultPlatforms) ? settings.defaultPlatforms : []
                    const on = chosen.includes(id)
                    return h(
                      'button',
                      {
                        key: id,
                        type: 'button',
                        className: `vp-plat${on ? ' on' : ''}`,
                        onClick: () => {
                          const next = on ? chosen.filter(entry => entry !== id) : [...chosen, id]
                          setSettingsDraft(current => ({ ...(current || {}), defaultPlatforms: next }))
                        },
                      },
                      on ? h('span', { className: 'vp-tick' }, '✓') : null,
                      platformLabel(id),
                    )
                  }),
                ),
              ),
              h(
                Field,
                { label: DICT.labelAutoDue, wide: true, hint: DICT.hintAutoDue },
                h(
                  'label',
                  { className: 'vp-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: settings.autoPublishDue !== false,
                    onChange: event => setSettingsDraft(current => ({ ...(current || {}), autoPublishDue: event.target.checked })),
                  }),
                  h('span', null, settings.autoPublishDue !== false ? '开启' : '关闭'),
                ),
              ),
              h(
                Field,
                { label: DICT.labelSound, wide: true, hint: DICT.hintSound },
                h(
                  'label',
                  { className: 'vp-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: settings.sound !== false,
                    onChange: event => setSettingsDraft(current => ({ ...(current || {}), sound: event.target.checked })),
                  }),
                  h('span', null, settings.sound !== false ? '开启' : '关闭'),
                ),
              ),
              h(
                Field,
                { label: DICT.labelWatchdog, hint: DICT.hintWatchdog },
                h(
                  'div',
                  { className: 'vp-loc' },
                  h('input', {
                    className: 'vp-input',
                    type: 'number',
                    min: 3,
                    max: 120,
                    value: Math.round((Number(settings.watchdogMs) || 10000) / 1000),
                    onChange: event => {
                      const seconds = Math.min(120, Math.max(3, Number(event.target.value) || 10))
                      setSettingsDraft(current => ({ ...(current || {}), watchdogMs: seconds * 1000 }))
                    },
                  }),
                  h('span', { className: 'vp-muted' }, '秒'),
                ),
              ),
            ),
            h(
              Field,
              { label: DICT.labelRetry, hint: DICT.hintRetry },
              h(
                'div',
                { className: 'vp-loc' },
                h('input', {
                  className: 'vp-input',
                  type: 'number',
                  min: 1,
                  max: 10,
                  value: Number(settings.maxAttemptsPerPlatform) || 4,
                  onChange: event => {
                    const tries = Math.min(10, Math.max(1, Number(event.target.value) || 4))
                    setSettingsDraft(current => ({ ...(current || {}), maxAttemptsPerPlatform: tries }))
                  },
                }),
                h('span', { className: 'vp-muted' }, '次'),
              ),
            ),
          ),
        ),
        h(
          'div',
          { className: 'vp-actions' },
          h('div', { className: 'vp-spacer' }),
          h('button', { type: 'button', className: 'vp-btn primary', onClick: saveSettings, disabled: Boolean(busy) }, DICT.saveSettings),
        ),
      )

      return h(
        'div',
        { className: 'vp-root' },
        h('style', null, CSS),
        header,
        noticeBar,
        batchBar,
        tab === 'settings' ? settingsPane : h('div', { className: 'vp-body' }, listPane, detailPane),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        try {
          ctx.locale.register(LOCALE_NS, { zh: DICT, en: DICT })
        } catch {
          /* locale 服务缺失时不影响面板本身 */
        }
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID, order: 20 }, Panel))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 20,
          label: () => translate('panel'),
        }, Icon))
      },
    }
  },
})
