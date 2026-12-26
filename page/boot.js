(() => {
  const staticRefresh = document.getElementById('magpie-static-service-refresh')
  if (staticRefresh) {
    window.stop()
    staticRefresh.remove()
  }

  const messages = {
    en: {
      title: 'Continuity',
      connecting: 'Connecting to Continuity probe service…',
      remote: 'Upgrade Magpie for remote plugin services, or forward the service port over SSH.',
      invalidPort: 'Invalid Continuity service port.',
      failed: 'Could not connect',
      fallback: 'If the page does not open, copy this address into a browser on this computer:',
      copyAddress: 'Copy address',
      copied: 'Address copied.',
    },
    zh: {
      title: '长聊续航',
      connecting: '正在连接长聊续航检测服务…',
      remote: '请升级 Magpie 以支持远程插件服务，或通过 SSH 转发本机端口。',
      invalidPort: '长聊续航服务端口无效。',
      failed: '连接失败',
      fallback: '如果页面未打开，请将此地址复制到本机浏览器：',
      copyAddress: '复制地址',
      copied: '地址已复制。',
    },
  }

  let text = messages.en
  const status = document.getElementById('status')
  function followLanguage(theme) {
    const lang = String(theme?.lang || 'en').toLowerCase()
    text = lang.startsWith('zh') ? messages.zh : messages.en
    document.documentElement.lang = lang.startsWith('zh') ? 'zh-CN' : 'en'
    document.title = text.title
    document.getElementById('title').textContent = text.title
    status.textContent = text.connecting
  }

  return (async () => {
    const theme = await window.magpie?.ready
    followLanguage(theme)
    window.magpie?.onTheme?.(followLanguage)
    const config = (await window.magpie?.options?.get?.()) || {}
    const link = document.getElementById('static-service-link')
    document.getElementById('static-fallback').hidden = true

    let service = window.magpie?.service
    let localFallback = ''
    if (!service) {
      const host = String(location.hostname || '').toLowerCase().replace(/^\[|\]$/g, '')
      const local = !host || host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\./.test(host)
      if (!local) {
        status.textContent = text.remote
        return
      }
      const port = Number(config.port ?? 3486)
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(text.invalidPort)
      service = `http://127.0.0.1:${port}/`
      localFallback = service
      if (link) link.href = service
    }

    const url = new URL(service, location.href)
    url.searchParams.set('uiOrigin', url.origin)
    if (theme) {
      url.searchParams.set('theme', theme.dark ? 'dark' : 'light')
      if (theme.wall) url.searchParams.set('wall', '1')
      if (theme.lang) url.searchParams.set('lang', theme.lang)
    }

    if (localFallback) {
      const showFallback = () => {
        status.textContent = text.fallback
        const field = document.getElementById('service-url')
        field.value = localFallback
        field.onclick = () => field.select()
        const copy = document.getElementById('copy-service-url')
        copy.textContent = text.copyAddress
        copy.onclick = async () => {
          try {
            await navigator.clipboard.writeText(localFallback)
            status.textContent = text.copied
          } catch {
            field.focus()
            field.select()
          }
        }
        document.getElementById('fallback').hidden = false
      }
      const delays = [1000, 2000, 4000]
      const connect = (attempt) => {
        location.replace(url.href)
        if (attempt < delays.length) setTimeout(() => connect(attempt + 1), delays[attempt])
        else setTimeout(showFallback, 4000)
      }
      connect(0)
    } else {
      location.replace(url.href)
    }
  })().catch((err) => {
    status.textContent = `${text.failed}: ${String(err?.message || err)}`
  })
})()
