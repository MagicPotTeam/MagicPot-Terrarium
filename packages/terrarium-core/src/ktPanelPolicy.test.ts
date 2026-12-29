import { describe, expect, it } from 'vitest'
import {
  KtPanelRefusal,
  ktPanelAddsTimer,
  ktPanelSetsToWork,
  ktPanelCommandBody,
  ktPanelContent,
  ktPanelCreateBody,
  ktPanelEditBody,
  ktPanelAddressee,
  ktPanelFrame,
  ktPanelInventory,
  ktPanelModelName,
  ktPanelModelOf,
  ktPanelModels,
  ktPanelRegenerateBody,
  ktPanelGoOnBody,
  ktPanelGoOnAllBody,
  ktPanelInterruptBody,
  ktPanelRoute,
  ktPanelSocketRoute,
  ktPanelChangeFrame,
  ktPanelDiagnostics,
  ktPanelInputBody,
  ktPanelNotRun,
  ktPanelBroughtByPackage,
  ktPanelInstallBody,
  ktPanelProgramOf,
  ktPanelSwitchBody,
  ktPanelUninstallBody,
  ktPanelWithoutSecrets,
  ktPanelGemBody,
  ktPanelPlainNames,
  ktPanelPrefs,
  ktPanelTransitionBody,
  ktPanelMcpChanges,
  ktPanelMcpList,
  ktPanelMcpServer,
  ktPanelMcpText,
  ktPanelMcpUsage,
  ktPanelTriggerBody,
  ktPanelTyped,
  ktPanelUse,
  ktPanelWatchFrame,
  withKtPanelModelNames,
  ktPanelNamedFiles,
  ktPanelSaveName,
  ktPanelListsNotes,
  ktPanelNamesNoOtherProject,
  ktPanelChannelBody,
  ktPanelPearlBody,
  ktPanelAgentBody,
  ktPanelExtensions
} from './ktPanelPolicy'
import {
  KT_PANEL_MODELS_ELSEWHERE,
  KT_PANEL_NO_APP_UPDATE,
  KT_PANEL_NO_AUDIT,
  KT_PANEL_NO_COMPUTER,
  KT_PANEL_NO_STUDIO,
  KT_PANEL_ONLY_SHOWN
} from './ktPanelWords'

const S = '/api/sessions'
const C = `${S}/graph_1/creatures/general_1`
const refusal = (run: () => unknown): KtPanelRefusal => {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(KtPanelRefusal)
    return error as KtPanelRefusal
  }
  throw new Error('was not refused')
}

describe('requests', () => {
  it.each([
    ['GET', '/api/auth/capabilities', 'capabilities'],
    ['GET', '/api/configs/models', 'models'],
    ['GET', `${S}/open`, 'list'],
    ['GET', `${S}/active/graph_1`, 'read'],
    ['GET', `${C}/history`, 'read'],
    ['GET', `${C}/history?paged=true&limit=400`, 'read'],
    ['GET', `${C}/history/detail?turn_index=3`, 'read'],
    ['GET', `${C}/subagents/conversation?job_id=j`, 'read'],
    ['GET', `${S}/graph_1/subagents`, 'read'],
    ['GET', `${S}/graph_1/subagents/conversation?name=a`, 'read'],
    ['GET', `${S}/graph_1/artifacts/images/a%20b.png`, 'media'],
    ['GET', `${C}/command-inventory`, 'inventory'],
    ['DELETE', `${S}/active/graph_1`, 'close-session'],
    ['POST', `${S}/active/creature`, 'create'],
    ['POST', `${S}/saved%20one/resume`, 'resume'],
    ['POST', `${C}/model`, 'switch-model'],
    ['POST', `${C}/interrupt`, 'interrupt'],
    ['POST', `${C}/command`, 'command'],
    ['POST', `${C}/regenerate`, 'regenerate'],
    ['POST', `${C}/go-on`, 'go-on'],
    ['POST', `${S}/graph_1/go-on`, 'go-on-session'],
    ['POST', `${C}/messages/12/edit`, 'edit']
  ])('knows %s %s', (method, url, kind) => {
    const route = ktPanelRoute(method, url)
    expect(route?.kind).toBe(kind)
    if (route !== null && 'path' in route) expect(route.path).toBe(url)
    if (route !== null && 'sessionId' in route) expect(route.sessionId).toBe('graph_1')
  })

  it.each([
    ['GET', '/api/auth/host', 'host'],
    ['GET', '/api/auth/access', 'answer'],
    ['GET', '/api/configs/creatures', 'creatures'],
    ['GET', '/api/configs/creatures/before-start?path=magicpot', 'answer'],
    ['GET', '/api/configs/terrariums', 'terrariums'],
    ['GET', '/api/configs/server-info', 'folders'],
    ['GET', '/api/catalog/server-info/diagnostics', 'diagnostics'],
    ['GET', '/api/settings/ui-prefs', 'prefs'],
    ['POST', '/api/settings/ui-prefs', 'save-prefs'],
    ['GET', '/api/settings/default-model', 'default-model'],
    ['POST', '/api/settings/default-model', 'refused'],
    ['GET', '/api/sidebar', 'sidebar'],
    ['GET', '/api/sessions?limit=20&offset=0', 'saved-list'],
    ['GET', `${S}/open?since=&running=true`, 'list'],
    ['GET', `${S}/active`, 'active-list'],
    ['GET', `${S}/rooms`, 'rooms'],
    ['GET', '/api/projects?include_hidden=false', 'projects'],
    ['GET', '/api/runtime/graph', 'graph-snapshot'],
    ['GET', '/api/setup', 'setup'],
    ['POST', '/api/setup/detect', 'setup'],
    ['GET', '/api/given', 'answer'],
    ['GET', '/api/symbionts', 'answer'],
    ['GET', `${C}/input`, 'read'],
    ['GET', `${C}/asking`, 'read'],
    ['GET', `${C}/modules`, 'read'],
    ['GET', `${C}/plugins`, 'read'],
    ['GET', `${C}/jobs`, 'read'],
    ['GET', `${S}/graph_1/drives`, 'read'],
    ['GET', `${S}/graph_1/pearls`, 'read'],
    ['GET', '/api/files/tree?root=.&depth=2', 'files'],
    ['GET', '/api/files/find?root=.&query=a', 'files'],
    ['GET', '/api/files/read?path=a.txt', 'files'],
    ['GET', '/api/files/raw?path=a.png&session=graph_1&creature=general_1', 'files'],
    ['POST', `${S}/active/agents?wait=false`, 'create'],
    ['POST', `${S}/a/resume/preflight`, 'preflight'],
    ['DELETE', `${S}/active/graph_1?wait=false`, 'close-session'],
    ['POST', `${C}/input`, 'input'],
    ['POST', `${S}/graph_1/drives/d_1/transition`, 'drive-transition'],
    [
      'POST',
      '/api/files/upload?path=a.txt&session=graph_1&creature=general&folder=attachments',
      'upload'
    ]
  ])('knows what the page needs: %s %s', (method, url, kind) => {
    expect(ktPanelRoute(method, url)?.kind).toBe(kind)
  })

  it.each([
    '',
    'path=a.txt&session=s&creature=c',
    'path=a.txt&session=s&creature=c&folder=./',
    'path=a.txt&session=s&creature=c&folder=.%2Fsub',
    'path=a.txt&session=s&creature=c&folder=..',
    'path=a.txt&session=s&creature=c&folder=sub',
    'path=a.txt&session=s&creature=c&folder=.&replace=true',
    'path=a.txt&creature=c&folder=.',
    'path=a.txt&session=s&creature=c&folder=attachments&replace=true',
    'path=a.txt&creature=c&folder=attachments',
    'path=a.txt&session=s&folder=attachments',
    'path=..&session=s&creature=c&folder=attachments',
    'path=..%2Fa&session=s&creature=c&folder=attachments',
    'path=a%5Cb&session=s&creature=c&folder=attachments',
    'path=C%3Aa&session=s&creature=c&folder=attachments',
    'path=a.&session=s&creature=c&folder=attachments',
    'path=&session=s&creature=c&folder=attachments'
  ])('takes an upload only the two ways the page saves a file of an agent: %s', (query) => {
    expect(ktPanelRoute('POST', `/api/files/upload?${query}`)).toBeNull()
  })

  it.each([
    ['GET', '/api/files/raw'],
    ['GET', '/api/files/read?path=a&on_node=x'],
    ['GET', '/api/files/read?path=a&node=other'],
    ['GET', '/api/files/tree?root=.&depth=9'],
    ['GET', '/api/files/browse?path=C%3A%2F'],
    ['PUT', `${C}/asking`],
    ['GET', `${C}/memory/earlier`],
    ['GET', `${C}/memory?node=_host`],
    ['GET', `${C}/env?node=other`],
    ['GET', `${C}/working-dir?path=x`],
    ['GET', `${S}/graph_1/summary?only=other`],
    ['GET', `${S}/graph_1/summary?node=other`],
    ['GET', '/api/settings/media?node=other'],
    ['GET', '/api/settings/browser?node=other'],
    ['GET', '/api/settings/prices?model=a&node=other'],
    ['GET', '/api/studio/packages?on_node=other'],
    ['GET', '/api/studio/packages/name'],
    ['GET', '/api/settings/profiles'],
    ['POST', `${S}/graph_1/drives`],
    ['GET', '/api/configs/backends'],
    ['GET', '/'],
    ['PUT', `${C}/model`],
    ['POST', '/api/configs/models'],
    ['POST', `${S}/open`],
    ['POST', `${C}/chat`],
    ['POST', `${C}/subagents/helper/send`],
    ['POST', `${C}/plugins/magicpot_gate/toggle`],
    ['POST', `${C}/messages/1x/edit`],
    ['POST', `${C}/command?force=1`],
    ['DELETE', `${S}/active/graph_1/creatures`],
    ['GET', `${C}/history/detail/more`]
  ])('does not know %s %s', (method, url) => {
    expect(ktPanelRoute(method, url)).toBeNull()
  })

  it.each([
    `${S}/graph_1/artifacts/../../../configs/models`,
    `${S}/graph_1/artifacts/%2e%2e/%2e%2e/secret`,
    `${S}/graph_1/artifacts/a%2F..%2Fb`,
    `${S}/graph_1/artifacts/a%5Cb`,
    `${S}/graph_1/artifacts//a`,
    `${S}/graph_1/artifacts/a%00`,
    `${S}/graph_1/artifacts/%zz`,
    `${S}/open?a=1?b=2`,
    `${S}/open?a=1&a=2`,
    `${S}/open#x`,
    'http://127.0.0.1:8001/api/sessions/open'
  ])('takes only plain addresses: %s', (url) => {
    expect(ktPanelRoute('GET', url)).toBeNull()
  })

  const PEARL = '/api/pearls/magicpot_1/general/p_1'
  it.each([
    ['GET', `${C}/changes`, 'read'],
    ['GET', `${C}/undone`, 'read'],
    ['GET', `${C}/native-tool-options`, 'read'],
    ['GET', `${C}/jobs/j_1/output`, 'read'],
    ['GET', `${C}/pearls`, 'read'],
    ['GET', `${C}/pearls/saved-as`, 'read'],
    ['GET', `${C}/pearls/p_1/versions/v_1`, 'read'],
    ['GET', `${C}/pearls/p_1/versions/v_1/content`, 'bytes'],
    ['POST', `${C}/promote/j_1`, 'job'],
    ['POST', `${C}/tasks/j_1/stop`, 'job'],
    ['POST', `${C}/pearls`, 'pearl-write'],
    ['POST', `${C}/pearls/p_1/versions`, 'pearl-write'],
    ['POST', `${C}/pearls/p_1/versions/v_1/restore`, 'pearl-write'],
    ['POST', `${C}/pearls/p_1/versions/v_1/errors`, 'pearl-write'],
    ['DELETE', `${C}/pearls/p_1`, 'delete-pearl'],
    ['GET', '/api/pearls?limit=60', 'pearl-list'],
    ['GET', PEARL, 'saved-read'],
    ['GET', `${PEARL}/versions/v_1`, 'saved-read'],
    ['GET', `${PEARL}/versions/v_1/content`, 'saved-bytes'],
    ['POST', `${PEARL}/versions`, 'saved-pearl-write'],
    ['POST', `${PEARL}/versions/v_1/restore`, 'saved-pearl-write'],
    ['POST', `${PEARL}/state`, 'saved-pearl-write'],
    ['POST', `${PEARL}/messages`, 'saved-pearl-write'],
    ['DELETE', PEARL, 'delete-pearl'],
    ['GET', `${S}/a/deletion?team=true`, 'saved-read'],
    ['GET', `${S}/a/search/status`, 'saved-read'],
    ['POST', `${S}/a/search/prepare?wait=20`, 'saved-post'],
    ['GET', `${S}/marks`, 'marks'],
    ['PUT', `${S}/marks`, 'set-marks'],
    ['GET', `${S}/choices`, 'answer'],
    ['PUT', `${S}/a/title`, 'saved-write'],
    ['PUT', `${S}/a/summary/text`, 'saved-write'],
    ['DELETE', `${S}/a?artifacts=true&team=false&wait=false`, 'delete-saved'],
    ['POST', `${S}/deletion`, 'delete-several'],
    ['POST', `${S}/delete?wait=false`, 'delete-several'],
    ['POST', `${S}/active/agents/general_1/rename`, 'rename'],
    ['POST', `${S}/active/terrariums/graph_1/rename`, 'rename'],
    ['POST', `${S}/active/graph_1/creatures/general_1/rename`, 'rename'],
    ['POST', '/api/files/write', 'file-write'],
    ['POST', '/api/files/mkdir', 'file-write'],
    ['POST', '/api/files/rename', 'file-write'],
    ['POST', '/api/files/delete', 'file-write'],
    ['POST', '/api/files/upload?path=C%3A%2Fp%2Fa.txt&replace=true', 'file-upload']
  ])('knows the buttons of the page: %s %s', (method, url, kind) => {
    expect(ktPanelRoute(method, url)?.kind).toBe(kind)
  })

  it.each([
    ['GET', `${C}/triggers`, 'read'],
    ['POST', `${C}/triggers`, 'trigger-write'],
    ['PUT', `${C}/triggers/t_1`, 'trigger-write'],
    ['DELETE', `${C}/triggers/t_1`, 'trigger-delete']
  ])('knows the timed checks: %s %s', (method, url, kind) => {
    expect(ktPanelRoute(method, url)?.kind).toBe(kind)
  })

  it('keeps of a timed check only the fields that KohakuTerrarium takes', () => {
    expect(ktPanelTriggerBody({ prompt: 'p', every_minutes: 5, llm: 'x' })).toEqual({
      prompt: 'p',
      every_minutes: 5
    })
    expect(refusal(() => ktPanelTriggerBody({ every_minutes: 5 })).status).toBe(400)
  })

  it('searches a conversation by words', () => {
    for (const url of [
      `${S}/a/search?q=x&mode=auto&type=user&type=text`,
      `${S}/a/search?q=x&type=user&type=text`,
      `${S}/a/memory/search?mode=fts&q=x&mode=&type=user&type=text`
    ]) {
      const route = ktPanelRoute('GET', url)
      const asked = new URLSearchParams(
        route !== null && 'path' in route ? route.path.split('?')[1] : ''
      )
      expect(asked.getAll('mode')).toEqual(['fts'])
      expect(asked.getAll('type')).toEqual(['user', 'text'])
    }
  })

  it.each([
    `${S}/a/search?q=x&mode=semantic`,
    `${S}/a/search?q=x&mode=hybrid`,
    `${S}/a/memory/search?mode=fts&q=x&mode=semantic`,
    `${S}/a/search?q=x&mode=other`
  ])('says that %s cannot search by meaning', (url) => {
    expect(ktPanelRoute('GET', url)).toEqual(
      expect.objectContaining({ kind: 'refused', status: 400 })
    )
  })

  it.each([
    ['POST', `${C}/undo`],
    ['POST', `${C}/modules/plugin/permgate/toggle`],
    ['PUT', `${C}/modules/plugin/sandbox/options`],
    ['PUT', `${C}/native-tool-options`],
    ['POST', `${C}/plugins/computer/toggle`],
    ['GET', `${C}/artifact-path/a.png`],
    ['GET', `${S}/graph_1/artifact-path/a.png`],
    ['GET', '/api/pearls/a/b/c/give'],
    ['POST', '/api/pearls/a/b/c/give'],
    ['POST', `${S}/a/search/build`],
    ['POST', `${S}/a/summary/refresh`],
    ['PUT', `${S}/a/project`],
    ['POST', `${S}/import`],
    ['GET', `${S}/disk-usage`],
    ['POST', `${S}/left-files/delete`],
    ['POST', `${S}/old-files/delete`],
    ['GET', '/api/usage'],
    ['GET', '/api/usage/report']
  ])('keeps refusing %s %s', (method, url) => {
    expect(ktPanelRoute(method, url)).toBeNull()
  })

  it('accepts and says nothing on the socket of the guide', () => {
    expect(ktPanelSocketRoute('/ws/page')).toEqual({ kind: 'silent', path: '/ws/page' })
    expect(ktPanelSocketRoute('/ws/changes')).toEqual({ kind: 'changes', path: '/ws/changes' })
  })

  it('knows two sockets', () => {
    expect(ktPanelSocketRoute('/ws/runtime/graph')).toEqual({
      kind: 'graph',
      path: '/ws/runtime/graph'
    })
    expect(ktPanelSocketRoute('/ws/sessions/graph_1/creatures/general_1/chat')).toEqual({
      kind: 'chat',
      path: '/ws/sessions/graph_1/creatures/general_1/chat',
      sessionId: 'graph_1',
      creatureId: 'general_1'
    })
    for (const url of [
      '/ws/runtime/graph?all=1',
      '/ws/terminal',
      '/ws/sessions/graph_1/creatures/general_1/terminal',
      '/ws/sessions/../creatures/general_1/chat'
    ])
      expect(ktPanelSocketRoute(url)).toBeNull()
  })
})

describe('what the user sends', () => {
  it.each(['/goal do it all', '/plugin disable magicpot_gate', 'hello'])(
    'is passed on as a list of parts: %s',
    (text) => {
      const parts = [{ type: 'text', text }]
      expect(ktPanelContent(text)).toEqual(parts)
      expect(ktPanelFrame({ type: 'input', content: text }).content).toEqual(parts)
      expect(ktPanelFrame({ type: 'input', message: text }).content).toEqual(parts)
      expect(ktPanelFrame({ type: 'input_edit', event_id: 'e', content: text }).content).toEqual(
        parts
      )
      expect(ktPanelEditBody({ content: text }).content).toEqual(parts)
    }
  )

  it('keeps attached pictures and files', () => {
    const image = { url: 'data:image/png;base64,AAAA', detail: 'high' }
    const kept = { url: '/api/sessions/graph_1/artifacts/a.png' }
    expect(
      ktPanelContent([
        { type: 'text', text: 'see' },
        { type: 'image_url', image_url: image, meta: { source_name: 'a.png', other: 1 }, x: 1 },
        { type: 'image_url', image_url: kept },
        { type: 'file', file: { path: null, name: '..\\up/b.txt', data_base64: 'QQ==', x: 1 } },
        { type: 'file', file: { name: 'c.txt', content: 'c' } }
      ])
    ).toEqual([
      { type: 'text', text: 'see' },
      { type: 'image_url', image_url: image, meta: { source_name: 'a.png' } },
      { type: 'image_url', image_url: kept },
      {
        type: 'file',
        file: { name: 'b.txt', data_base64: 'QQ==', encoding: 'base64', is_inline: true }
      },
      { type: 'file', file: { name: 'c.txt', content: 'c' } }
    ])
  })

  it('cannot name a file of the computer', () => {
    for (const file of [
      { path: 'C:\\secret.txt' },
      { path: 'C:\\secret.txt', data_base64: 'QQ==' },
      { path: 'C:\\secret.txt', content: 'c' }
    ])
      expect(refusal(() => ktPanelContent([{ type: 'file', file }])).status).toBe(404)
    for (const url of [
      'file:///C:/secret.png',
      '/api/files/raw?path=C%3A%2Fsecret.png',
      `${S}/graph_1/artifacts/../../x`,
      'C:\\secret.png',
      'https://example.com/a.png',
      'data:text/html;base64,AAAA'
    ])
      expect(
        refusal(() => ktPanelContent([{ type: 'image_url', image_url: { url } }])).status
      ).toBe(404)
  })

  it('is refused when it is empty or unknown', () => {
    for (const content of [
      '',
      '  ',
      [],
      undefined,
      7,
      [{ type: 'audio' }],
      ['x'],
      [{ type: 'file', file: {} }]
    ])
      refusal(() => ktPanelContent(content))
  })

  it('holds only known fields, and the tab it is for as the page wrote it', () => {
    expect(
      ktPanelFrame({
        type: 'input',
        target: 'helper',
        content: 'a',
        event_id: 'c_1',
        branch_view: { 1: 2, x: 3, 4: 'y' },
        user: 'admin'
      })
    ).toEqual({
      type: 'input',
      target: 'helper',
      content: [{ type: 'text', text: 'a' }],
      event_id: 'c_1',
      branch_view: { 1: 2 }
    })
    expect(
      ktPanelFrame({
        type: 'ui_reply',
        target: 'helper',
        event_id: 'e',
        action_id: 'allow',
        values: { a: 1 },
        user: 'admin',
        ts: 5
      })
    ).toEqual({
      type: 'ui_reply',
      target: 'helper',
      event_id: 'e',
      action_id: 'allow',
      values: { a: 1 },
      ts: 5
    })
  })

  it.each([
    { type: 'input', content: 'a' },
    { type: 'input_edit', event_id: 'e', content: 'a' },
    { type: 'input_cancel', event_id: 'e' },
    { type: 'input_send', event_id: 'e' },
    { type: 'ui_reply', event_id: 'e' },
    { type: 'widget_msg', event_id: 'e', name: 'n' },
    { type: 'widget_state', event_id: 'e', state: {} }
  ])('keeps the tab of $type, and names none when the page names none', (frame) => {
    expect(ktPanelFrame({ ...frame, target: 'helper' }).target).toBe('helper')
    for (const target of [undefined, null, '', '  '])
      expect(ktPanelFrame({ ...frame, target })).not.toHaveProperty('target')
    for (const target of [1, {}, 'x'.repeat(301)])
      expect(refusal(() => ktPanelFrame({ ...frame, target })).status).toBe(400)
  })

  it('takes a waiting message back with all it held, when the page asks for that', () => {
    const frame = { type: 'input_cancel', target: 'helper', event_id: 'e' }
    expect(ktPanelFrame({ ...frame, give_back: true })).toEqual({ ...frame, give_back: true })
    for (const give_back of [undefined, false, 'yes', 1])
      expect(ktPanelFrame({ ...frame, give_back })).toEqual(frame)
  })

  it('passes on the answers that go with a message, each with its tab', () => {
    const answers = [
      { type: 'ui_reply', target: 'helper', event_id: 'a', action_id: 'deny', user: 'x' },
      { type: 'widget_msg', target: 'helper', event_id: 'b', name: 'ok', origin: 'renderer' },
      { type: 'input', content: 'smuggled' },
      'no'
    ]
    const sent = [
      { type: 'ui_reply', target: 'helper', event_id: 'a', action_id: 'deny', values: {} },
      {
        type: 'widget_msg',
        target: 'helper',
        event_id: 'b',
        name: 'ok',
        data: {},
        origin: 'renderer'
      }
    ]
    expect(ktPanelFrame({ type: 'input', content: 'a', answers }).answers).toEqual(sent)
    const body = ktPanelInputBody({ content: 'a', answers, target: 'other' })
    expect(body.answers).toEqual(sent)
    // By a request the address names the creature.
    expect(body).not.toHaveProperty('target')
  })

  it('can answer the question whether a tool may run', () => {
    expect(
      ktPanelFrame({
        type: 'widget_msg',
        event_id: 'e',
        name: 'allow_once',
        origin: 'renderer',
        user: 'admin',
        ts: 1
      })
    ).toEqual({
      type: 'widget_msg',
      event_id: 'e',
      name: 'allow_once',
      data: {},
      origin: 'renderer'
    })
    expect(ktPanelFrame({ type: 'widget_state', event_id: 'e', state: { a: 1 } })).toEqual({
      type: 'widget_state',
      event_id: 'e',
      state: { a: 1 }
    })
    const renderers = { 'kt.confirm': 1 }
    expect(ktPanelFrame({ type: 'client_hello', protocol: 1, renderers, ts: 1 })).toEqual({
      type: 'client_hello',
      protocol: 1,
      renderers
    })
  })

  // The code of a small app, which a model wrote, must not speak as the user.
  it.each(['app', 'App', '', undefined, 'user', 1])(
    'does not take a widget message of origin %j for a click of the user',
    (origin) => {
      const sent = ktPanelFrame({ type: 'widget_msg', event_id: 'e', name: 'n', origin })
      expect(sent.origin).toBe('app')
    }
  )

  it('is refused when its kind is not known', () => {
    for (const frame of [
      { type: 'widget_msg', event_id: 'e' },
      { type: 'widget_msg', name: 'allow_once' },
      { type: 'widget_state', event_id: 'e' },
      { type: 'client_hello' },
      { type: 'terminal' },
      { type: 'ui_reply' },
      { type: 'input_edit', content: 'a' },
      { type: 'input_cancel' },
      null,
      'input'
    ])
      refusal(() => ktPanelFrame(frame))
  })
})

describe('bodies', () => {
  it('creates with the creature and folder of MagicPot only', () => {
    const own = { configPath: 'own', workDir: 'project' }
    expect(ktPanelCreateBody({ config_path: 'x', pwd: 'C:\\', name: 'n', llm: 'y' }, own)).toEqual({
      config_path: 'own',
      pwd: 'project',
      name: 'n'
    })
    expect(ktPanelCreateBody(null, own)).toEqual({ config_path: 'own', pwd: 'project' })
  })

  it('runs again with known fields only', () => {
    const fields = {
      turn_index: 2,
      branch_view: { 1: 1 },
      request_id: 'r',
      target: { event_id: 'e', turn_index: 2, branch_id: 1 }
    }
    const cleared = { ...fields, on_busy: 'clear' }
    expect(ktPanelRegenerateBody({ ...cleared, model: 'x' })).toEqual(cleared)
    for (const field of [
      { on_busy: 'force' },
      { turn_index: -1 },
      { turn_index: '2' },
      { target: 'e' },
      { target: { turn_index: 1.5 } },
      { branch_view: { x: 1 } },
      { request_id: 5 }
    ])
      expect(refusal(() => ktPanelRegenerateBody({ ...fields, ...field })).status).toBe(400)
    expect(refusal(() => ktPanelInterruptBody({ send_now: 'x'.repeat(301) })).status).toBe(400)
    expect(ktPanelRegenerateBody(undefined)).toEqual({})
    expect(ktPanelEditBody({ ...cleared, content: 'a', user_position: 0 })).toEqual({
      ...cleared,
      content: [{ type: 'text', text: 'a' }],
      user_position: 0
    })
  })

  it('knows go-on only as a POST, and no other method of it', () => {
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE', 'HEAD'])
      expect(ktPanelRoute(method, `${C}/go-on`)).toBeNull()
    expect(ktPanelRoute('POST', `${C}/go-on`)).toMatchObject({ kind: 'go-on' })
    expect(ktPanelRoute('POST', `${C}/go-on?more=true`)).toBeNull()
    // Of a drive: nothing in the panel asks for it, so it stays refused.
    expect(ktPanelRoute('POST', `${S}/graph_1/drives/d1/go-on`)).toBeNull()
    // Of the whole session: a POST without a query, as the row of what a restart cut off sends it.
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE', 'HEAD'])
      expect(ktPanelRoute(method, `${S}/graph_1/go-on`)).toBeNull()
    expect(ktPanelRoute('POST', `${S}/graph_1/go-on?x=1`)).toBeNull()
    expect(ktPanelRoute('POST', `${S}/graph_1/go-on/`)).toBeNull()
  })

  it('lets a go-on say only whether more is wanted, and nothing else', () => {
    expect(ktPanelGoOnBody({})).toEqual({})
    expect(ktPanelGoOnBody({ more: false })).toEqual({ more: false })
    expect(ktPanelGoOnBody({ more: true })).toEqual({ more: true })
    for (const body of [
      undefined,
      'more',
      [],
      true,
      { more: 'true' },
      { more: 1 },
      { more: null },
      { more: true, extra: 1 },
      { target: { event_id: 'e' } }
    ])
      expect(refusal(() => ktPanelGoOnBody(body)).status).toBe(400)
  })

  it('lets the go-on of a whole session name only the one restart that cut off, by its id', () => {
    const id = 'cut_off:9f3a1c0d7e5b2a48'
    expect(ktPanelGoOnAllBody({ id })).toEqual({ id })
    for (const body of [
      undefined,
      {},
      { id: 'abc' },
      { id: 'cut_off:' },
      { id: 'cut_off:2026-12-27T09:12:33Z' },
      { id: `cut_off:${'x'.repeat(121)}` },
      { id: 'cut_off:a b' },
      { id: 'cut_off:a/b' },
      { id: 5 },
      { id: ['cut_off:a'] },
      { id: 'cut_off:a', more: true },
      { ids: ['cut_off:a'] },
      'cut_off:a'
    ])
      expect(refusal(() => ktPanelGoOnAllBody(body)).status).toBe(400)
  })

  it('keeps what a message sent by a request needs', () => {
    expect(ktPanelInputBody({ content: 'a', language: 'zh-CN', confirm: 'k', x: 1 })).toEqual({
      type: 'input',
      content: [{ type: 'text', text: 'a' }],
      language: 'zh-CN',
      confirm: 'k'
    })
  })

  it('lets a goal be paused, cancelled or go on, and nothing else', () => {
    expect(
      ktPanelTransitionBody({ target_status: 'paused', expected_revision: 2, evidence: 1 })
    ).toEqual({ target_status: 'paused', expected_revision: 2 })
    for (const body of [{ target_status: 'completed', expected_revision: 1 }, {}, null])
      expect(refusal(() => ktPanelTransitionBody(body)).status).toBe(404)
  })
})

const builtin = (name: string, aliases: string[] = [], source = 'builtin') => ({
  name,
  aliases,
  source
})
const inventory = {
  commands: [
    builtin('help', ['h', '?']),
    builtin('workspace', ['pwd', 'cwd']),
    builtin('model', ['llm']),
    builtin('goal', [], 'plugin')
  ],
  skills: [{ name: 'code-review' }, { name: 'model' }, { name: 'help' }]
}
const typed = (text: string) => ktPanelTyped([{ type: 'text', text }])
const use = (text: string, known: unknown = inventory) => ktPanelUse(typed(text)!, known)

describe('slash lines', () => {
  it('are read as KohakuTerrarium reads them', () => {
    expect(typed('/help')).toEqual({ name: 'help', args: '' })
    expect(typed('///WorkSpace   C:\\a b ')).toEqual({ name: 'workspace', args: 'C:\\a b ' })
    expect(typed('/ \t workspace x')).toEqual({ name: 'workspace', args: 'x' })
    expect(typed('/workspace\nx')).toEqual({ name: 'workspace', args: 'x' })
    expect(typed('/workspace\u3000x')).toEqual({ name: 'workspace', args: 'x' })
    // Python does not split at a byte order mark.
    expect(typed('/help\ufeffx')).toEqual({ name: 'help\ufeffx', args: '' })
  })

  it.each([
    ' /workspace C:\\other',
    '\n/workspace C:\\other',
    'see\n/workspace C:\\other',
    '\uff0fworkspace C:\\other',
    '/',
    '//  ',
    'hello'
  ])('are not what KohakuTerrarium takes as a message: %j', (text) => {
    expect(typed(text)).toBeNull()
  })

  it('are only a single text part', () => {
    expect(
      ktPanelTyped([
        { type: 'text', text: '/workspace x' },
        { type: 'text', text: '' }
      ])
    ).toBeNull()
    expect(ktPanelTyped([{ type: 'file', file: { name: '/workspace x' } }])).toBeNull()
  })

  it.each([
    '/help',
    '/h',
    '/?',
    '/status',
    '/info',
    '/jobs',
    '/channels',
    '/system_prompt',
    '/sysprompt',
    '/system-prompt',
    '/compact',
    '/clear --force',
    '/branch 1 2',
    '/br',
    '/fork name',
    '/skill show x',
    '/skills',
    '/repair-images',
    '/workspace',
    '/pwd',
    '//CWD  ',
    '/plugin',
    '/plugins',
    '/stop',
    '/start',
    '/tool_options',
    '/tool-options read',
    '/module',
    '/mod list plugins',
    '/modules show x',
    '/memory',
    '/memory set a b',
    '/pad keep a',
    '/triggers',
    '/trigger remove 1',
    '/triggers every 30m go',
    '/trigger daily 09:00 go',
    '/persistent',
    '/persistent status',
    '/persistent OFF',
    '/persistent on',
    '/goal',
    '/goal show 1',
    '/goal list',
    '/goal pause 1',
    '/GOAL cancel 1',
    '/goal complete 1',
    '/drives',
    '/drives list',
    '/drives show 1',
    '/drives pause 1 --revision 2',
    '/drives cancel 1'
  ])('run without asking the model: %s', (text) => {
    expect(use(text)).toBe('runs')
  })

  it.each([
    '/regen',
    '/regenerate',
    '/retry',
    '/edit 1 again',
    '/unsent send 1',
    '/btw what is this',
    '/goal write the report',
    '/goal set --autonomy manual x',
    '/goal resume 1',
    '/drives resume 1 --revision 2',
    '/code-review this'
  ])('count as sending a message: %s', (text) => {
    expect(use(text)).toBe('turn')
  })

  it.each([
    '/workspace C:\\other',
    '/pwd ..',
    '///WORKSPACE C:\\other',
    '/ cwd C:\\other',
    '/workspace\nC:\\other',
    '/model',
    '/llm openai/x',
    '/MODEL x',
    '/env',
    '/environment',
    '/settings',
    '/config',
    '/exit',
    '/quit',
    '/q',
    '/bud',
    '/give-back',
    '/give_back',
    '/computer',
    '/more',
    '/plugin enable x',
    '/plugins toggle gems',
    '/stop other',
    '/start other',
    '/tool_options read a=1',
    '/tool-options a=1',
    '/module enable x',
    '/mod toggle x',
    '/module "enable" x',
    '/memory from other',
    '/memory delete a',
    '/memory CLEAR',
    '/scratchpad from x',
    '/goal assign x y',
    '/goal ASSIGN x y',
    '/drives create x',
    '/drives wake 1',
    '/drives progress 1',
    '/drives assign 1 x',
    '/unknown',
    '/etc/hosts is wrong',
    '/help\ufeffx',
    '/package-command'
  ])('are refused: %j', (text) => {
    expect(use(text)).toBe('refused')
  })

  it('take neither a command nor a skill for granted', () => {
    expect(use('/help', null)).toBe('refused')
    expect(use('/code-review', { commands: [], skills: [] })).toBe('refused')
    // A package has put its own command in the place of one of these.
    for (const command of [builtin('help', [], 'package'), builtin('mine', ['compact'], 'package')])
      expect(use(`/${command.aliases[0] ?? command.name}`, { commands: [command] })).toBe('refused')
    // Listed or not, a command that is refused is not reached as a skill of the same name.
    expect(use('/model', { commands: [], skills: [{ name: 'model' }] })).toBe('refused')
  })

  it('are refused in the language of the page', () => {
    expect(ktPanelNotRun('workspace', 'zh-CN')).toContain('MagicPot 里不能用 /workspace')
    expect(ktPanelNotRun('workspace', 'en')).toContain('not available in MagicPot')
    expect(ktPanelNotRun('workspace', undefined)).toContain('model picker')
  })
})

describe('commands by a request', () => {
  it('follow the same list', () => {
    expect(ktPanelCommandBody({ command: 'help', args: '', x: 1 }, inventory)).toEqual({
      use: 'runs',
      body: { command: 'help', args: '' }
    })
    expect(
      ktPanelCommandBody(
        { command: 'goal', args: 'do it', language: 'zh', typed: '/goal do it' },
        inventory
      )
    ).toEqual({
      use: 'turn',
      body: { command: 'goal', args: 'do it', language: 'zh', typed: '/goal do it' }
    })
    // Typed by another name of the command, it is still the line of that command.
    expect(ktPanelCommandBody({ command: 'help', typed: '/h' }, inventory).body).toEqual({
      command: 'help',
      args: '',
      typed: '/h'
    })
    expect(ktPanelCommandBody({ command: 'help', typed: '' }, inventory).body).toEqual({
      command: 'help',
      args: ''
    })
    // A line that is another command would leave a wrong record.
    for (const typed of ['/workspace x', 'help', 7])
      expect(refusal(() => ktPanelCommandBody({ command: 'help', typed }, inventory)).message).toBe(
        'The typed line is not the command that would run.'
      )
  })

  it.each([
    { command: 'workspace', args: 'C:\\other' },
    { command: 'workspace', args: '  C:\\other' },
    { command: 'plugin', args: 'disable magicpot_gate' },
    { command: 'compact plugin', args: '' },
    { command: '/compact', args: '' },
    { command: 'Help', args: '' },
    { command: 'help', args: {} },
    { args: 'x' },
    null
  ])('refuse %j', (body) => {
    expect(refusal(() => ktPanelCommandBody(body, inventory)).status).toBe(404)
  })
})

it('offers only commands that can be used, and none that a plugin has replaced', () => {
  const compact = { name: 'compact', aliases: [], source: 'builtin' }
  const goal = { name: 'goal', source: 'plugin' }
  const skills = [{ name: 'a', enabled: true }]
  expect(
    ktPanelInventory({
      commands: [
        compact,
        { name: 'clear', source: 'plugin' },
        { name: 'model', source: 'builtin' },
        goal
      ],
      skills,
      more: 1
    })
  ).toEqual({ commands: [compact, goal], skills })
  expect(ktPanelInventory(null)).toEqual({ commands: [], skills: [] })
})

describe('what the page is told and may watch', () => {
  it('leaves out preferences that name a folder', () => {
    expect(
      ktPanelPrefs({
        theme: 'dark',
        zoom: 1.5,
        recent: ['C:\\Users\\x\\other'],
        last: { dir: '\\\\host\\share' },
        'kt.split:/home/x/p': 1
      })
    ).toEqual({ theme: 'dark', zoom: 1.5 })
    expect(ktPanelPrefs({ link: 'http://example.com/a' })).toEqual({
      link: 'http://example.com/a'
    })
    expect(ktPanelPrefs(null)).toEqual({})
  })

  it('shows little of the diagnostics', () => {
    expect(
      ktPanelDiagnostics({
        version: '3.0.0',
        daemon: { pid: 1, mode: 'serve', home: 'C:\\x' },
        platform: { raw: 'win32', python: 'C:\\x' },
        paths: { config: 'C:\\x' }
      })
    ).toEqual({ version: '3.0.0', daemon: { pid: 1, mode: 'serve' }, platform: { raw: 'win32' } })
  })

  it('passes on which kinds are watched and which changed, never content', () => {
    expect(ktPanelWatchFrame({ watch: ['open_sessions', 'drives:s1', 'a b', 1], x: 1 })).toEqual({
      watch: ['open_sessions', 'drives:s1']
    })
    expect(ktPanelWatchFrame({ type: 'input' })).toBeNull()
    expect(ktPanelChangeFrame({ type: 'changed', kinds: ['a'], rows: [1] })).toEqual({
      type: 'changed',
      kinds: ['a']
    })
  })
})

describe('models', () => {
  const models = [
    { label: 'deepseek-chat', contextTokens: 1000, route: { apiKey: 'secret' } },
    { label: '@cf/meta/llama', contextTokens: 2000, route: { apiKey: 'secret' } },
    { label: 'deepseek-chat', contextTokens: 3000, route: { apiKey: 'secret' } }
  ]

  it('are listed without keys, the first as the default, and found again by name', () => {
    const listed = ktPanelModels(models)
    expect(JSON.stringify(listed)).not.toContain('secret')
    expect(listed.map((entry) => [entry.name, entry.max_context, entry.is_default])).toEqual([
      ['deepseek-chat', 1000, true],
      ['@cf/meta/llama', 2000, false],
      ['deepseek-chat (2)', 3000, false]
    ])
    for (const [index, entry] of listed.entries()) {
      expect(ktPanelModelOf(models, `${entry.provider}/${entry.name}`)).toBe(models[index])
      expect(ktPanelModelName(models, models[index]!)).toBe(`${entry.provider}/${entry.name}`)
    }
    for (const selector of ['magicpot/general_1', 'openai/deepseek-chat', '', undefined])
      expect(ktPanelModelOf(models, selector)).toBeUndefined()
  })

  it('show under their own names, and ids stay ids', () => {
    const nameOf = (id: string) => (id === 'general_1' ? 'magicpot/deepseek-chat' : undefined)
    const session = {
      creatures: [{ creature_id: 'general_1', model: 'general_1', llm_name: 'magicpot/general_1' }],
      text: 'Switched to magicpot/general_1, not magicpot/general_10.',
      model: 'general_2',
      count: 1,
      none: null
    }
    expect(withKtPanelModelNames(session, nameOf)).toEqual({
      creatures: [
        {
          creature_id: 'general_1',
          model: 'magicpot/deepseek-chat',
          llm_name: 'magicpot/deepseek-chat'
        }
      ],
      text: 'Switched to magicpot/deepseek-chat, not magicpot/general_10.',
      model: 'general_2',
      count: 1,
      none: null
    })
  })
})

describe('MCP servers of the user', () => {
  const M = '/api/settings/mcp'

  it.each([
    ['GET', M, 'mcp-list'],
    ['GET', `${M}?node=_host`, 'mcp-list'],
    ['POST', M, 'mcp-add'],
    ['POST', `${M}/read`, 'mcp-read'],
    ['PATCH', `${M}/files`, 'mcp-change'],
    ['DELETE', `${M}/files`, 'mcp-change'],
    ['POST', `${M}/files/test`, 'mcp-test'],
    ['GET', `${M}/files/usage`, 'mcp-usage']
  ])('are reached by %s %s', (method, url, kind) => {
    expect(ktPanelRoute(method, url)?.kind).toBe(kind)
  })

  it.each(['magicpot', 'MagicPot', '%20magicpot%20', 'MAGICPOT%09', 'magic%20pot'])(
    'do not include the one of MagicPot, however written: %s',
    (name) => {
      for (const [method, rest] of [
        ['PATCH', ''],
        ['DELETE', ''],
        ['POST', '/test'],
        ['GET', '/usage']
      ] as const)
        expect(ktPanelRoute(method, `${M}/${name}${rest}`)).toBeNull()
      expect(
        refusal(() => ktPanelMcpServer({ name: decodeURIComponent(name), command: 'x' }, 'en'))
          .status
      ).toBe(404)
    }
  )

  it('refuse a field that does not fit, and pass on `null`, which clears one', () => {
    for (const field of [
      { headers: { B: 2 } },
      { args: ['a', 1] },
      { connect_timeout: '5' },
      { command: 'x'.repeat(4001) },
      { based_on: 'x' }
    ])
      expect(refusal(() => ktPanelMcpChanges(field, 'en')).status).toBe(400)
    expect(ktPanelMcpChanges({ connect_timeout: null }, 'en')).toEqual({ connect_timeout: null })
  })

  it('keep only the fields that KohakuTerrarium keeps', () => {
    expect(
      ktPanelMcpServer(
        {
          name: 'files',
          transport: 'stdio',
          command: 'node',
          args: ['a.js'],
          env: { A: '1' },
          bearer_token_env_var: 'KT_AUTH_HOST_TOKEN',
          connect_timeout: 5,
          other: 1
        },
        'en'
      )
    ).toEqual({
      name: 'files',
      transport: 'stdio',
      command: 'node',
      args: ['a.js'],
      env: { A: '1' },
      connect_timeout: 5
    })
  })

  const places = (value: string): Record<string, unknown>[] => [
    { command: value },
    { args: ['a', value] },
    { env: { A: value } },
    { env: { [value]: 'a' } },
    { url: `http://x/?t=${value}` },
    { headers: { Authorization: `Bearer ${value}` } },
    { cwd: value }
  ]

  it.each([
    '${KT_AUTH_HOST_TOKEN}',
    // KohakuTerrarium takes a command line apart and drops its quotes before it fills in.
    'srv --key ${K""T_AUTH_HOST_TOKEN}',
    "srv --key ${K''T_AUTH_HOST_TOKEN}",
    'srv --key ${MAGIC""POT_KT_MODEL_TOKEN}',
    '$""{KT_AUTH_HOST_TOKEN}',
    '${MAG\u0131CPOT_KT_MODEL_TOKEN}',
    '${A:$}{MAGICPOT_KT_MODEL_TOKEN}',
    '${GITHUB_TOKEN}',
    'a { and a $'
  ])('may not hold both a dollar and a brace: %s', (value) => {
    for (const place of places(value)) {
      expect(refusal(() => ktPanelMcpServer({ name: 'x', ...place }, 'en')).status).toBe(404)
      expect(refusal(() => ktPanelMcpChanges(place, 'en')).status).toBe(404)
    }
  })

  it.each(['pa$word', '--flag={"a":1}', '$HOME/x', '{name}', 'KT_AUTH_HOST_TOKEN'])(
    'may hold this: %s',
    (value) => {
      for (const place of places(value))
        expect(() => ktPanelMcpServer({ name: 'x', ...place }, 'en')).not.toThrow()
    }
  )

  it('say in the language of the page what is wrong', () => {
    const server = { name: 'x', command: '${A}' }
    expect(refusal(() => ktPanelMcpServer(server, 'zh-CN')).message).toContain('不能引用环境变量')
    expect(refusal(() => ktPanelMcpServer(server, 'en')).message).toContain('Fill in the value')
  })

  it('may be edited when what they were has a variable, which is only compared', () => {
    const basedOn = { name: 'x', env: { P: '${PATH}' } }
    expect(ktPanelMcpChanges({ url: 'u', based_on: basedOn }, 'en')).toEqual({
      url: 'u',
      based_on: basedOn
    })
  })

  // KohakuTerrarium builds `Bearer ${name}` out of this one, and the others are its other names.
  it.each(['bearer_token_env_var', 'http_headers', 'environment', 'type'])(
    'never pass %s on to KohakuTerrarium',
    (field) => {
      const sent = { name: 'x', url: 'u', [field]: 'KT_AUTH_HOST_TOKEN' }
      expect(Object.keys(ktPanelMcpServer(sent, 'en'))).not.toContain(field)
      expect(Object.keys(ktPanelMcpChanges(sent, 'en'))).not.toContain(field)
    }
  )

  it('are read from pasted text, which is checked when the server is saved', () => {
    const text = '{"a": {"env": {"T": "${env:HOME}"}}}'
    expect(ktPanelMcpText({ text })).toEqual({ text })
  })

  it('are listed without the one of MagicPot, and their users as KohakuTerrarium says', () => {
    expect(
      ktPanelMcpList({ servers: [{ name: 'magicpot' }, { name: 'MagicPot ' }, { name: 'a' }] })
    ).toEqual({ servers: [{ name: 'a' }] })
    expect(ktPanelMcpUsage([{ name: 'c', kind: 'creature', path: 'C:\\x', other: 1 }])).toEqual([
      { name: 'c', kind: 'creature', path: 'C:\\x' }
    ])
  })
})

describe('names of agents, teams and channels', () => {
  it.each([
    { name: '${KT_AUTH_HOST_TOKEN}' },
    { config_path: 'C:/x/${MAGICPOT_KT_MODEL_URL}' },
    { listen_channels: ['a', '${X}'] },
    { description: '${X}' },
    { attention: { rule: '${X}' } }
  ])('may not be filled in by KohakuTerrarium: %j', (body) => {
    expect(refusal(() => ktPanelPlainNames(body, 'en')).status).toBe(404)
  })

  it('leave messages and templates alone', () => {
    const body = { name: 'a', content: 'it costs ${PRICE}', prompt: '$5: {content}' }
    expect(ktPanelPlainNames(body, 'en')).toBe(body)
  })

  it('holds for what /spawn is given', () => {
    const known = { commands: [], skills: [] }
    expect(ktPanelUse(typed('/spawn C:/team')!, known)).toBe('runs')
    expect(ktPanelUse(typed('/spawn C:/${MAGICPOT_KT_MODEL_URL}')!, known)).toBe('refused')
  })
})

describe('Gems', () => {
  const G = '/api/gems'

  it.each([
    ['GET', G, 'gems'],
    ['POST', G, 'gem-create'],
    ['GET', `${G}/options`, 'gem-options'],
    ['GET', `${G}/options/month?model=x&gem=g1`, 'gem-options'],
    ['GET', `${G}/g1`, 'gem'],
    ['PATCH', `${G}/g1`, 'gem'],
    ['DELETE', `${G}/g1`, 'gem'],
    ['POST', `${G}/g1/open`, 'gem'],
    ['POST', `${G}/g1/wake`, 'gem'],
    ['POST', `${G}/g1/rest`, 'gem'],
    ['POST', `${G}/g1/questions/q1`, 'gem'],
    ['POST', `${G}/g1/results/r1/opened`, 'gem'],
    ['POST', `${G}/g1/work`, 'gem'],
    ['PATCH', `${G}/g1/work/i1`, 'gem'],
    ['DELETE', `${G}/g1/work/i1`, 'gem'],
    ['GET', `${G}/g1/diary`, 'gem'],
    ['GET', `${G}/g1/chat`, 'gem'],
    ['GET', `${G}/g1/chat/symbols`, 'gem'],
    ['GET', `${G}/g1/chat/symbols/picture?name=a`, 'gem'],
    ['GET', '/api/looks', 'looks'],
    ['GET', '/api/looks/l1/idle.webp', 'looks']
  ])('are reached by %s %s', (method, url, kind) => {
    expect(ktPanelRoute(method, url)?.kind).toBe(kind)
  })

  it.each([
    ['POST', `${G}/g1/chat/links`],
    ['DELETE', `${G}/g1/chat/links/l1`],
    ['POST', `${G}/g1/chat/links/l1/check`],
    ['PATCH', `${G}/g1/chat/links/l1/places/p`],
    ['GET', `${G}/g1/chat/links`],
    ['POST', `${G}/g1`],
    ['POST', '/api/looks'],
    ['POST', '/api/looks/drafts'],
    ['DELETE', '/api/looks/l1'],
    ['GET', `${G}/g1/anything`]
  ])('keep out %s %s', (method, url) => {
    expect(ktPanelRoute(method, url)).toBeNull()
  })

  it('look after the folder of the project and start with the model of MagicPot', () => {
    const set = { folders: ['C:/p'], model: 'magicpot/agent', creature: undefined, fresh: true }
    const sent = {
      name: 'helper',
      purpose: 'Watch what ${it} costs',
      model: 'openai/x',
      looks_after: ['C:/other'],
      creature: 'x',
      page_zone: 'UTC',
      other: 1
    }
    expect(ktPanelGemBody(sent, set, 'en')).toEqual({
      name: 'helper',
      page_zone: 'UTC',
      purpose: 'Watch what ${it} costs',
      model: 'magicpot/agent',
      looks_after: ['C:/p']
    })
    const kept = ktPanelGemBody(sent, { ...set, folders: undefined }, 'en')
    expect(kept).not.toHaveProperty('looks_after')
    expect(refusal(() => ktPanelGemBody({ name: '${A}' }, set, 'en')).status).toBe(404)
  })
})

describe('the user’s answer to a question of KohakuTerrarium', () => {
  // The gate counts an answer that says who gave it as not given by the user.
  it.each([
    { type: 'ui_reply', event_id: 'e', action_id: 'allow_once', user: 'someone' },
    { type: 'widget_msg', event_id: 'e', name: 'allow_once', user: 'someone', data: {} },
    { type: 'widget_state', event_id: 'e', state: {}, user: 'someone' }
  ])('never says who gave it: %j', (frame) => {
    const sent = ktPanelFrame(frame)
    expect(sent.type).toBe(frame.type)
    expect(Object.keys(sent)).not.toContain('user')
  })
})

describe('extension packages and programs', () => {
  const C = '/api/sessions/graph_1/creatures/main_1'

  it.each([
    ['GET', '/api/registry', 'ask'],
    ['GET', '/api/registry/newer', 'ask'],
    ['GET', '/api/registry/extensions', 'ask'],
    ['GET', '/api/registry/extensions/plugin/x', 'ask'],
    ['GET', '/api/registry/pkg/parts', 'ask'],
    ['GET', '/api/catalog/marketplace/packages', 'ask'],
    ['GET', '/api/catalog/marketplace/packages/a', 'ask'],
    ['GET', '/api/catalog/marketplace/search?q=a&tag=b', 'ask'],
    ['GET', '/api/catalog/marketplace/sources', 'ask'],
    ['POST', '/api/catalog/marketplace/refresh', 'ask'],
    ['POST', '/api/registry/install', 'install'],
    ['POST', '/api/catalog/marketplace/install', 'install'],
    ['POST', '/api/catalog/marketplace/install-file?filename=a.zip', 'install-file'],
    ['POST', '/api/registry/uninstall', 'uninstall'],
    ['POST', '/api/registry/pkg/update', 'update'],
    ['POST', '/api/registry/pkg/update?on_node=_host', 'update'],
    ['POST', '/api/registry/update-all', 'update'],
    ['GET', '/api/programs?lang=zh', 'ask'],
    ['POST', '/api/programs/codex/prepare?lang=zh&wait=false', 'prepare'],
    ['GET', '/api/settings/codex-status', 'ask'],
    ['POST', '/api/settings/codex-login-stream?way=browser', 'codex-login'],
    ['POST', '/api/settings/codex-login-stream?way=code', 'codex-login'],
    ['POST', `${C}/plugins/p/toggle`, 'switch'],
    ['POST', `${C}/modules/tool/t/toggle`, 'switch'],
    ['GET', `${C}/modules/plugin/p/options`, 'switch'],
    ['PUT', `${C}/modules/plugin/p/options`, 'switch']
  ])('are reached by %s %s', (method, url, kind) => {
    expect(ktPanelRoute(method, url)?.kind).toBe(kind)
  })

  it.each([
    ['POST', '/api/registry/bring'],
    ['POST', '/api/registry/pkg/update?on_node=other'],
    ['GET', '/api/registry/pkg/files'],
    ['PUT', '/api/registry/pkg/files/a.py'],
    ['POST', '/api/registry/pkg/copy'],
    ['POST', '/api/catalog/marketplace/sources'],
    ['DELETE', '/api/catalog/marketplace/sources?target=x'],
    ['POST', '/api/catalog/marketplace/install-file?filename=../a.zip'],
    ['POST', '/api/catalog/marketplace/install-file?filename=a.exe'],
    ['POST', '/api/catalog/marketplace/install-file?filename=a.zip&on_node=other'],
    ['POST', '/api/programs/other/prepare'],
    ['POST', '/api/programs/codex/prepare?node=other'],
    ['GET', '/api/programs/codex/kept'],
    ['POST', '/api/programs/codex/kept'],
    ['DELETE', '/api/programs/codex/sign-in'],
    ['POST', '/api/settings/codex-login-stream?way=browser&node=other'],
    ['POST', '/api/settings/codex-login-stream?way=other'],
    ['POST', `${C}/modules/native_tool/x/toggle`]
  ])('keep out %s %s', (method, url) => {
    expect(ktPanelRoute(method, url)).toBeNull()
  })

  it('has no socket to sign in to a program', () => {
    expect(ktPanelSocketRoute('/ws/programs/codex/sign-in')).toBeNull()
  })

  it.each([
    'https://example.com/a.git',
    'https://example.com/a.git@v1',
    'http://127.0.0.1:1/a.zip',
    '@kt-biome',
    '@source/kt-biome@1.2.0'
  ])('installs from %s', (source) => {
    expect(ktPanelInstallBody({ url: source }, 'address', 'en')).toEqual({ url: source })
    expect(ktPanelInstallBody({ spec: source, editable: false }, 'market', 'en')).toEqual({
      spec: source,
      editable: false
    })
  })

  it.each([
    'C:\\x\\package',
    './package',
    'package',
    'file:///C:/x',
    'ssh://host/a.git',
    'git://host/a.git',
    'git@host:a.git',
    '\\\\host\\share\\a.zip',
    '//host/share/a.zip',
    'https://x/${KT_AUTH_HOST_TOKEN}',
    'https://x/a b',
    'http://x\\..\\y'
  ])('does not install from %s', (source) => {
    for (const from of ['address', 'market'] as const)
      expect(
        refusal(() => ktPanelInstallBody({ url: source, spec: source }, from, 'en')).status
      ).toBe(404)
  })

  it('installs neither on another computer nor as a link to a folder', () => {
    for (const body of [
      { spec: '@a', on_node: 'other' },
      { spec: '@a', editable: true },
      { spec: '@a', name: '../x' },
      { spec: '@a', name: '..' }
    ])
      expect(() => ktPanelInstallBody(body, 'market', 'en')).toThrow(KtPanelRefusal)
    expect(() => ktPanelUninstallBody({ name: '..' })).toThrow(KtPanelRefusal)
    expect(ktPanelUninstallBody({ name: 'pkg', on_node: '_host' })).toEqual({ name: 'pkg' })
  })

  it('switches only what an installed package brings, never what KohakuTerrarium does', () => {
    const extensions = [
      { kind: 'plugin', name: 'note' },
      { kind: 'tool', name: 'finder' },
      { kind: 'plugin', name: 'permgate' },
      { kind: 'plugin', name: 'magicpot_gate' },
      { kind: 'plugin', name: 'computer' }
    ]
    expect(ktPanelBroughtByPackage(extensions, 'plugin', 'note')).toBe(true)
    expect(ktPanelBroughtByPackage(extensions, 'tool', 'finder')).toBe(true)
    expect(ktPanelBroughtByPackage(extensions, 'tool', 'note')).toBe(false)
    for (const name of ['permgate', 'magicpot_gate', 'computer', 'browser', 'sandbox', 'other'])
      expect(ktPanelBroughtByPackage(extensions, 'plugin', name)).toBe(false)
    expect(refusal(() => ktPanelSwitchBody('PUT', { values: { a: '${X}' } }, 'en')).status).toBe(
      404
    )
    expect(ktPanelSwitchBody('POST', { enabled: false, other: 1 }, 'en')).toEqual({
      enabled: false
    })
  })

  it('knows whose account a model is on', () => {
    expect(ktPanelProgramOf('codex/gpt')).toBe('codex')
    expect(ktPanelProgramOf('claude-code/opus')).toBe('claude-code')
    expect(ktPanelProgramOf('agy/x')).toBe('agy')
    expect(ktPanelProgramOf('magicpot/codex')).toBeUndefined()
    expect(ktPanelProgramOf(undefined)).toBeUndefined()
  })

  it('keeps long words of printed text from the page', () => {
    const token = 'a'.repeat(43)
    const none = (text: string): string => text
    expect(ktPanelWithoutSecrets({ detail: `failed: T=${token} end`, name: token }, none)).toEqual({
      detail: 'failed: T=… end',
      name: token
    })
  })

  it('takes out the tokens it knows also where nothing else would', () => {
    const redact = (text: string): string => text.split('s3cret').join('[REDACTED]')
    expect(
      ktPanelWithoutSecrets({ notes: ['KT_SESSION_TOKEN=s3cret', 's3cret', 'a b'] }, redact)
    ).toEqual({ notes: ['KT_SESSION_TOKEN=[REDACTED]', '[REDACTED]', 'a b'] })
  })
})

describe('the creature that a tab of the page means', () => {
  const member = (creature_id: string, name: string, more: Record<string, unknown> = {}) => ({
    creature_id,
    name,
    ...more
  })
  const members = [
    member('magicpot_1', 'main', { is_privileged: true, config_name: 'magicpot' }),
    member('helper_2', 'helper', { config_name: 'trial-helper', former_ids: ['helper_0'] }),
    member('beta', 'second', { config_name: 'worker' })
  ]
  const none = (): undefined => undefined
  const meant = (called: string, list: unknown = members, bound = 'magicpot_1') =>
    ktPanelAddressee(list, called, bound, (id) =>
      id === 'helper_2' ? new Set(['old-name']) : none()
    )

  it.each([
    ['main', 'magicpot_1'],
    ['helper', 'helper_2'],
    ['helper_2', 'helper_2'],
    ['trial-helper', 'helper_2'],
    ['old-name', 'helper_2'],
    ['helper_0', 'helper_2'],
    ['root', 'magicpot_1'],
    ['beta', 'beta']
  ])('finds %s', (called, id) => {
    expect(meant(called)).toBe(id)
  })

  it('takes a current name before an earlier one, and the given-up id for its new holder', () => {
    const renamed = [...members, member('other_3', 'old-name')]
    expect(meant('old-name', renamed)).toBe('other_3')
    // `beta` was called so and is now `second`; another creature is called `beta` now.
    const taken = [...members, member('other_3', 'beta')]
    const known = (id: string) => (id === 'beta' ? new Set(['beta']) : undefined)
    expect(ktPanelAddressee(taken, 'beta', 'magicpot_1', known)).toBe('other_3')
    expect(ktPanelAddressee(taken, 'beta', 'magicpot_1', none)).toBe('beta')
  })

  it.each([
    ['nobody', members],
    ['', members],
    ['helper', [...members, member('other_3', 'helper')]],
    ['main', [...members, member('other_3', 'main')]],
    ['worker', [...members, member('other_3', 'x', { config_name: 'worker' })]],
    ['helper', 'not a list']
  ])('finds nobody for %j when that is none or two', (called, list) => {
    expect(meant(called, list)).toBeUndefined()
  })
})

describe('the days of a timed check', () => {
  const body = (days: unknown) => ({ prompt: 'p', daily_at: '09:00', days })

  it('pass as many as there are, weekdays, days of a month and `last` together', () => {
    const ten = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun', 1, 15, 'last']
    expect(ktPanelTriggerBody(body(ten)).days).toEqual(ten)
    const all = [...ten.slice(0, 7), ...Array.from({ length: 31 }, (_, i) => i + 1), 'last']
    expect(ktPanelTriggerBody(body(all)).days).toEqual(all)
  })

  it.each([
    ['more than there are', Array.from({ length: 40 }, () => 1)],
    ['one of another kind', ['mon', {}]],
    ['a part of a day', [1.5]],
    ['no list', 'mon']
  ])('are refused whole for %s, never shortened', (_what, days) => {
    expect(refusal(() => ktPanelTriggerBody(body(days))).status).toBe(400)
  })

  it.each([
    { every_minutes: -1 },
    { hourly_at: '5' },
    { daily_at: 900 },
    { prompt: 'x'.repeat(100_001) }
  ])('and a time that does not fit is refused, not left out: %j', (field) => {
    expect(refusal(() => ktPanelTriggerBody({ prompt: 'p', ...field })).status).toBe(400)
  })
})

describe('how the reader has set a block of an answer', () => {
  const frame = {
    type: 'inline_ui_state',
    target: 'helper',
    ui_turn: 1,
    ui_branch: 1,
    block: '0123abcd.0',
    state: { done: true },
    confirm: 'c-1'
  }

  it('is passed on for the tab it is in', () => {
    expect(ktPanelFrame({ ...frame, ts: 5, user: 'x' })).toEqual(frame)
    expect(ktPanelFrame({ ...frame, confirm: '' })).not.toHaveProperty('confirm')
  })

  it.each([
    { ui_turn: '1' },
    { ui_branch: -1 },
    { block: 5 },
    { block: 'x'.repeat(41) },
    { state: [] },
    { state: null },
    { confirm: 5 }
  ])('is refused when a field does not fit: %j', (field) => {
    expect(refusal(() => ktPanelFrame({ ...frame, ...field })).status).toBe(400)
  })
})

describe('a file that the page saves, and files that it names', () => {
  it('takes exactly "." as the folder of a canvas saved as a file', () => {
    expect(
      ktPanelRoute('POST', '/api/files/upload?path=a.md&session=s&creature=c&folder=.')
    ).toEqual({ kind: 'upload', name: 'a.md', folder: '.', sessionId: 's', creatureId: 'c' })
  })

  it.each([
    '.mcp.json',
    '.kt',
    ' .env',
    '..',
    'a/b.md',
    'a\\b.md',
    'C:x.md',
    'a.md.',
    'a.md ',
    'NUL',
    'con.md',
    'Com1.txt',
    'lpt9 .md',
    'a\nb'
  ])('does not save under the name %j, and says why in both languages', (name) => {
    expect(() => ktPanelSaveName(name, 'en')).toThrow('This file name cannot be used')
    expect(() => ktPanelSaveName(name, 'zh-CN')).toThrow('不能用这个文件名存')
  })

  it.each(['a.md', 'Plan_ phase 1.md', '画布 一.md', 'console.log', 'nullable.ts', 'com10.txt'])(
    'saves under the name %j',
    (name) => expect(() => ktPanelSaveName(name, 'en')).not.toThrow()
  )

  const named = {
    type: 'file',
    file: { name: 'b.zip', mime: 'application/zip', path: 'C:/a/b.zip', size: 11 }
  }

  it('passes a path on only when it is one of those looked at', () => {
    expect(
      ktPanelNamedFiles([named, { type: 'text', text: 'x' }, { type: 'file', file: {} }])
    ).toEqual(['C:/a/b.zip'])
    expect(() => ktPanelContent([named])).toThrow('not named by a path')
    const other = new Map([['C:/a/other', 'C:/a/other']])
    expect(() => ktPanelContent([named], other)).toThrow('not named by a path')
    expect(() => ktPanelInputBody({ content: [named] })).toThrow('not named by a path')
    expect(() => ktPanelEditBody({ content: [named] })).toThrow('not named by a path')
    expect(() => ktPanelFrame({ type: 'input', content: [named] })).toThrow('not named by a path')
    const files = new Map([['C:/a/b.zip', 'C:/a/b.zip']])
    // What is passed on is the path that the gateway gives for the one that is named.
    expect(ktPanelContent([named], new Map([['C:/a/b.zip', 'C:/kept/b.zip']]))).toEqual([
      { ...named, file: { ...named.file, path: 'C:/kept/b.zip' } }
    ])
    expect(ktPanelContent([named], files)).toEqual([named])
    expect(() =>
      ktPanelContent([{ type: 'file', file: { ...named.file, data_base64: 'YQ==' } }], files)
    ).toThrow('Unsupported message content.')
  })
})

describe('what the pages of settings and tools read, and may not change', () => {
  const C = '/api/sessions/graph_1/creatures/general_1'

  it.each([
    [`${C}/memory`, 'memory'],
    [`${C}/working-dir`, 'read'],
    [`${C}/env`, 'variables'],
    ['/api/sessions/graph_1/summary', 'saved-read'],
    ['/api/sessions/graph_1/summary?agent=a', 'saved-read'],
    ['/api/sessions/graph_1/summary?only=subagents', 'saved-read'],
    ['/api/settings/prices?model=magicpot%2Fa', 'ask'],
    ['/api/studio/packages?with_missing=true', 'ask'],
    ['/api/settings/module-defaults', 'ask'],
    ['/api/settings/compact-model', 'ask'],
    ['/api/settings/media', 'ask'],
    ['/api/settings/browser', 'ask'],
    ['/api/settings/codex-usage', 'ask'],
    ['/api/settings/grok-usage', 'ask']
  ])('reads %s', (url, kind) => {
    expect(ktPanelRoute('GET', url)?.kind).toBe(kind)
  })

  it.each([
    '/api/sessions/old/history',
    '/api/sessions/old/history?paged=true&limit=400',
    '/api/sessions/old/history/main',
    '/api/sessions/old/history/main?paged=true&limit=400&turn_index=3',
    '/api/sessions/old/history/main/detail?turn_index=3',
    '/api/sessions/old/summary?agent=a',
    '/api/sessions/old/exchanges?limit=1',
    '/api/sessions/old/turns?limit=200',
    '/api/sessions/old/events?limit=200&types=a',
    '/api/sessions/old/timeline'
  ])('lets the page read %s of a saved conversation, as this project has it', (url) => {
    expect(ktPanelRoute('GET', url)).toEqual({ kind: 'saved-read', path: url, savedName: 'old' })
  })

  it.each([
    '/api/sessions/old/tree',
    '/api/sessions/old/diff?other=another',
    '/api/sessions/old/export',
    '/api/sessions/old/file',
    '/api/sessions/old/search/prepare',
    '/api/sessions/old/history/main/other',
    '/api/sessions/old/history/main/detail/x',
    '/api/sessions/old/summary?node=other'
  ])('still answers nothing to %s', (url) => {
    expect(ktPanelRoute('GET', url)).toBeNull()
  })

  it.each([
    ['POST', '/api/sessions/old/history'],
    ['POST', '/api/sessions/old/turns'],
    ['PUT', '/api/sessions/old/summary'],
    ['DELETE', '/api/sessions/old/events']
  ])('does not let the page change a saved conversation with %s %s', (method, url) => {
    expect(ktPanelRoute(method, url)).toBeNull()
  })

  it('reads a name and a target as they are written, and keeps the path as it came', () => {
    for (const target of ['creatures', 'open', 'general_1', 'ch%3Amain']) {
      expect(ktPanelRoute('GET', `/api/sessions/old/history/${target}`)).toEqual({
        kind: 'saved-read',
        path: `/api/sessions/old/history/${target}`,
        savedName: 'old'
      })
      expect(ktPanelRoute('GET', `/api/sessions/old/history/${target}/detail`)).toEqual({
        kind: 'saved-read',
        path: `/api/sessions/old/history/${target}/detail`,
        savedName: 'old'
      })
    }
  })

  it.each([
    '/api/sessions/a%2Fb/history',
    '/api/sessions/a%5Cb/history',
    '/api/sessions/..%2Fanother/history',
    '/api/sessions/old/history/..%2F..%2Fanother',
    '/api/sessions/old/history/..%2F..%2Fanother/detail',
    '/api/sessions/old/history%2Fmain',
    '/api/sessions/old/history/%2E%2E%2Fanother/detail'
  ])('answers nothing where a name or a target has an encoded slash or dot in it: %s', (url) => {
    expect(ktPanelRoute('GET', url)).toBeNull()
  })

  it('says that KohakuTerrarium has no provider of a model of its own here', () => {
    expect(ktPanelRoute('GET', '/api/settings/backends')).toEqual({
      kind: 'answer',
      value: { backends: [], stored_in: '' }
    })
  })

  it.each([
    ['GET', '/api/audit', 404, KT_PANEL_NO_AUDIT],
    ['POST', '/api/audit/ask', 404, KT_PANEL_NO_AUDIT],
    ['POST', '/api/studio/workspace/open', 404, KT_PANEL_NO_STUDIO],
    ['GET', '/api/app/state', 404, KT_PANEL_NO_APP_UPDATE],
    ['POST', '/api/app/update', 404, KT_PANEL_NO_APP_UPDATE],
    ['GET', '/api/settings/computer', 404, KT_PANEL_NO_COMPUTER],
    ['GET', '/api/settings/computer/desks', 404, KT_PANEL_NO_COMPUTER],
    ['PUT', '/api/settings/computer', 404, KT_PANEL_NO_COMPUTER],
    ['POST', '/api/settings/default-model', 403, KT_PANEL_MODELS_ELSEWHERE],
    ['POST', '/api/settings/compact-model', 403, KT_PANEL_MODELS_ELSEWHERE],
    ['PUT', '/api/settings/compact-idle', 403, KT_PANEL_MODELS_ELSEWHERE],
    ['POST', '/api/settings/profiles', 403, KT_PANEL_MODELS_ELSEWHERE],
    ['DELETE', '/api/settings/profiles/a/b', 403, KT_PANEL_MODELS_ELSEWHERE],
    ['POST', '/api/settings/backends', 403, KT_PANEL_MODELS_ELSEWHERE],
    ['DELETE', '/api/settings/backends/a', 403, KT_PANEL_MODELS_ELSEWHERE],
    ['POST', '/api/settings/keys', 403, KT_PANEL_MODELS_ELSEWHERE],
    ['PUT', '/api/settings/module-defaults/plugin/x', 403, KT_PANEL_ONLY_SHOWN],
    ['POST', '/api/settings/media/set-up', 403, KT_PANEL_ONLY_SHOWN],
    ['DELETE', '/api/settings/media/converter', 403, KT_PANEL_ONLY_SHOWN],
    ['PUT', '/api/settings/browser', 403, KT_PANEL_ONLY_SHOWN],
    ['POST', '/api/settings/codex-reset-consume', 403, KT_PANEL_ONLY_SHOWN],
    ['PUT', `${C}/memory`, 403, KT_PANEL_ONLY_SHOWN],
    ['POST', `${C}/memory/take-over`, 403, KT_PANEL_ONLY_SHOWN],
    ['PUT', `${C}/working-dir`, 403, KT_PANEL_ONLY_SHOWN]
  ])('refuses %s %s with its reason', (method, url, status, message) => {
    expect(ktPanelRoute(method, url)).toEqual({ kind: 'refused', status, message })
  })

  it.each([
    [{ kept: null }, true],
    [{ kept: { former: [] } }, true],
    [{ kept: { former: [{ name: 'old', folder: 'C:/old', notes: 2 }] } }, false],
    [{ kept: {} }, false],
    [{ kept: { former: {} } }, false],
    [{ kept: { former: '' } }, false],
    [{ kept: { former: null } }, false],
    [{ kept: 'x' }, false],
    [{ notes: [] }, false],
    [[], false],
    ['', false],
    [undefined, false]
  ])('tells whether the notes %j name no other project', (memory, clean) => {
    expect(ktPanelNamesNoOtherProject(memory)).toBe(clean)
  })

  const inventory = {
    commands: [{ name: 'memory', aliases: ['scratchpad', 'pad'], source: 'builtin' }],
    skills: []
  }

  it.each([
    ['memory', '', true],
    ['scratchpad', '', true],
    ['pad', '  ', true],
    ['memory', '""', true],
    ['memory', ' " ', true],
    ['memory', '\u0085', true],
    ['memory', 'show', false],
    ['memory', 'list', false],
    ['memory', 'set a b', false],
    ['status', '', false]
  ])('knows whether /%s %j lists the notes', (name, args, lists) => {
    expect(ktPanelListsNotes({ name, args }, inventory)).toBe(lists)
  })
})

describe('the tab of a channel, `ch:<name>`', () => {
  const S = '/api/sessions/graph_1'
  const TAB = `${S}/creatures/ch%3Ateam`

  it('reads the history of the channel by it, with the questions of an agent’s', () => {
    expect(ktPanelRoute('GET', `${TAB}/history?stream=channel&limit=2&before=9`)).toEqual({
      kind: 'channel-history',
      path: `${TAB}/history?stream=channel&limit=2&before=9`,
      sessionId: 'graph_1',
      channel: 'team'
    })
    expect(ktPanelRoute('GET', `${TAB}/history/detail?stream=channel&ref=1&history_id=h`)).toEqual(
      expect.objectContaining({ kind: 'channel-history', channel: 'team' })
    )
  })

  it.each([
    ['GET', `${TAB}/history/detail/more`],
    ['GET', `${TAB}/memory`],
    ['GET', `${TAB}/env`],
    ['GET', `${TAB}/working-dir`],
    ['GET', `${TAB}/jobs`],
    ['GET', `${TAB}/asking`],
    ['GET', `${TAB}/command-inventory`],
    ['POST', `${TAB}/input`],
    ['POST', `${TAB}/regenerate`],
    ['POST', `${TAB}/command`],
    ['POST', `${TAB}/model`],
    ['POST', `${TAB}/interrupt`],
    ['POST', `${TAB}/history`],
    ['PUT', `${TAB}/memory`],
    ['POST', '/api/sessions/topology/graph_1/creatures/ch%3Ateam/wire'],
    ['GET', '/api/sessions/wiring/graph_1/creatures/ch%3Ateam/outputs'],
    ['POST', '/api/sessions/active/graph_1/creatures/ch%3Ateam/rename'],
    ['DELETE', '/api/sessions/active/graph_1/creatures/ch%3Ateam'],
    ['GET', `${S}/creatures/ch%3A/history`],
    ['GET', `${S}/creatures/ch%3A../history`],
    ['GET', `${S}/creatures/ch%3Aa..b/history`],
    ['GET', `${S}/creatures/ch%3Aa%2Fb/history`],
    ['GET', `${S}/creatures/ch%3Aa%5Cb/history`],
    ['GET', `${S}/creatures/ch%3Aa%00/history`],
    ['GET', `${S}/creatures/ch%3Aa%0A/history`],
    ['GET', `${S}/creatures/ch%3A${'a'.repeat(201)}/history`]
  ])('asks nothing else of a channel: %s %s', (method, url) => {
    expect(ktPanelRoute(method, url)).toBeNull()
  })

  it('has no socket by it', () => {
    for (const last of ['chat', 'pty'])
      expect(ktPanelSocketRoute(`/ws/sessions/graph_1/creatures/ch%3Ateam/${last}`)).toBeNull()
  })
})

describe('what the page sends is passed on as it is, or refused', () => {
  const said = (run: () => unknown): string => refusal(run).message
  const send = (fields: Record<string, unknown>) =>
    ktPanelFrame({ type: 'input', content: 'hi', ...fields })

  it.each([
    [{}],
    [{ path: 'src/a.ts' }],
    [{ path: 'src/a.ts', lines: [2, 4], text: 'x\ny', unsaved: true }],
    [{ path: 'a', machine: '_host' }]
  ])('takes the open file %j', (viewing) => {
    expect(send({ viewing }).viewing).toEqual(viewing)
  })

  it.each([
    'a.ts',
    { path: 7 },
    { path: '' },
    { path: 'a', lines: [1] },
    { path: 'a', lines: [1, -1] },
    { path: 'a', text: 'x'.repeat(1_000_001) },
    { path: 'a', quote: 'x' }
  ])('refuses the open file %j', (viewing) => {
    expect(said(() => send({ viewing }))).toBe('This cannot be passed on as it is: viewing.')
  })

  it('takes a text of exactly its length, and says which one is too long', () => {
    const channel = (description: string) => ktPanelChannelBody('change', { description })
    expect(channel('x'.repeat(2000))).toEqual({ description: 'x'.repeat(2000) })
    expect(channel('')).toEqual({ description: '' })
    expect(said(() => channel('x'.repeat(2001)))).toBe(
      'Too long: description may have at most 2000 characters.'
    )
    expect(said(() => ktPanelChannelBody('add', { name: 'x'.repeat(201) }))).toBe(
      'Too long: name may have at most 200 characters.'
    )
    expect(said(() => ktPanelChannelBody('add', { name: 'a', channel_type: 7 }))).toBe(
      'This cannot be passed on as it is: channel_type.'
    )
    for (const field of ['reply_to', 'message_id'])
      expect(
        said(() => ktPanelChannelBody('send', { content: 'x', [field]: 'x'.repeat(301) }))
      ).toBe(`Too long: ${field} may have at most 300 characters.`)
    expect(said(() => send({ event_id: 'x'.repeat(301) }))).toBe(
      'Too long: event_id may have at most 300 characters.'
    )
    expect(said(() => send({ confirm: 'x'.repeat(101) }))).toBe(
      'Too long: confirm may have at most 100 characters.'
    )
    expect(
      said(() => ktPanelFrame({ type: 'ui_reply', event_id: 'e', action_id: 'x'.repeat(301) }))
    ).toBe('Too long: action_id may have at most 300 characters.')
    const file = { name: `${'x'.repeat(300)}.txt`, content: 'x' }
    expect(said(() => ktPanelContent([{ type: 'file', file }]))).toBe(
      'Too long: name may have at most 300 characters.'
    )
    expect(said(() => ktPanelPearlBody('version', { title: 'x'.repeat(1001) }))).toBe(
      'Too long: title may have at most 1000 characters.'
    )
  })

  it('joins no agent without a channel that it names', () => {
    const join = (listen_channels: unknown) => ktPanelAgentBody({ name: 'a', listen_channels }, 'm')
    expect(join(['team'])).toEqual(expect.objectContaining({ listen_channels: ['team'] }))
    expect(join(undefined)).toEqual(expect.objectContaining({ listen_channels: [] }))
    for (const wrong of ['team', [7], ['team', ''], ['x'.repeat(201)]])
      expect(refusal(() => join(wrong)).status).toBe(400)
  })

  it('leaves it to KohakuTerrarium how many errors of a canvas are kept, and how long', () => {
    const errors = Array.from({ length: 101 }, () => ({ message: 'x'.repeat(5000), line: 1 }))
    expect(ktPanelPearlBody('errors', { errors })).toEqual({ errors })
    for (const wrong of ['x', [null], [['x']]])
      expect(refusal(() => ktPanelPearlBody('errors', { errors: wrong })).status).toBe(400)
  })

  it('passes on why a goal is changed, and under which key', () => {
    const body = { target_status: 'paused', expected_revision: 2 }
    const more = { status_reason: 'later', idempotency_key: 'k1' }
    expect(ktPanelTransitionBody({ ...body, ...more })).toEqual({ ...body, ...more })
    expect(ktPanelTransitionBody({ ...body, status_reason: '' })).toEqual(body)
    expect(said(() => ktPanelTransitionBody({ ...body, status_reason: 'x'.repeat(2001) }))).toBe(
      'Too long: status_reason may have at most 2000 characters.'
    )
    expect(said(() => ktPanelTransitionBody({ ...body, idempotency_key: 3 }))).toBe(
      'This cannot be passed on as it is: idempotency_key.'
    )
  })

  it('keeps preferences with a backslash, and none that names a folder', () => {
    const kept = {
      pattern: '\\d+\\.ts',
      nested: JSON.stringify({ find: '\\w+', size: 3 }),
      site: 'https://example.com/a',
      zoom: 1.5
    }
    const gone = {
      drive: 'C:\\work\\other',
      share: '\\\\host\\share\\a',
      home: '/home/someone/x',
      inside: JSON.stringify({ recent: ['D:/other'] }),
      list: [{ at: 'E:\\x' }],
      'C:\\key': 1
    }
    expect(ktPanelPrefs({ ...kept, ...gone })).toEqual(kept)
  })
})

describe('the kinds of changes that the page watches', () => {
  it('passes on every kind that the page asks for', () => {
    const watch = [
      'active_sessions',
      'joining',
      'open_sessions',
      'packages',
      'pearls',
      'prefs',
      'projects',
      'returns',
      'saved_sessions',
      'settings',
      'session:graph_1c40effa438c'
    ]
    expect(ktPanelWatchFrame({ watch })).toEqual({ watch })
  })
})

describe('the screens of extension packages', () => {
  const LIST = '/api/extensions/ui'

  it('lists them and switches one', () => {
    expect(ktPanelRoute('GET', LIST)).toEqual({ kind: 'extensions', path: LIST })
    expect(ktPanelRoute('PUT', `${LIST}/pack`)).toEqual({
      kind: 'extension-switch',
      path: `${LIST}/pack`,
      name: 'pack'
    })
  })

  it.each([
    ['POST', `${LIST}/asset-token`],
    ['GET', `${LIST}/pack`],
    ['DELETE', `${LIST}/pack`],
    ['PUT', LIST],
    ['GET', `${LIST}?x=1`],
    ['GET', '/api/ext/pack'],
    ['GET', '/api/ext/pack/assets/index.js'],
    ['POST', '/api/ext/pack/run'],
    ['GET', '/api/extensions/owner/state'],
    ['PUT', '/api/extensions/owner/state'],
    ['POST', '/api/extensions/owner/state?x=1'],
    ['POST', '/api/extensions/owner/state/more'],
    ['POST', '/api/extensions/owner/call'],
    ['POST', '/api/extensions/owner']
  ])('serves nothing of a package: %s %s', (method, url) => {
    expect(ktPanelRoute(method, url)).toBeNull()
  })

  it('reads the state of an owner, for the budget page', () => {
    const path = '/api/extensions/owner/state'
    expect(ktPanelRoute('POST', path)).toEqual({ kind: 'budget', path })
  })

  it('has no socket for them', () => {
    expect(ktPanelSocketRoute('/ws/extensions/owner')).toBeNull()
  })

  const row = (kind: string) => ({
    kind,
    id: 'a',
    label: 'A',
    icon: 'i',
    description: 'd',
    order: 2,
    minDensity: 'compact',
    dock: true,
    owner: 'o',
    renderer: 'r',
    status: { api: '/x' },
    action: { run: ['x'] },
    overlay: { w: 1 }
  })
  const record = {
    package: 'pack',
    sdk: '^1',
    enabled: true,
    error: null,
    entry: 'index.js',
    frame: 'f.html',
    styles: ['a.css'],
    builtin: true,
    desktop_pet: true,
    contributes: [row('tab'), row('panel'), row('settings'), row('overlay'), row('command')]
  }

  it('keeps only what a row is made of', () => {
    const { packages, away } = ktPanelExtensions({ packages: [record] })
    expect(away).toEqual([])
    const kept = { id: 'a', label: 'A', icon: 'i', description: 'd', order: 2 }
    const more = { minDensity: 'compact', dock: true, owner: 'o' }
    expect(packages).toEqual([
      {
        package: 'pack',
        sdk: '^1',
        enabled: true,
        error: null,
        contributes: ['tab', 'panel', 'settings'].map((kind) => ({ kind, ...kept, ...more }))
      }
    ])
  })

  it.each(['http://127.0.0.1:5173/entry.js', 'http://localhost:5173', 'http://[::1]:5173/', ''])(
    'lists a package whose development address is %j, without it',
    (dev) => {
      const { packages, away } = ktPanelExtensions({ packages: [{ ...record, dev_url: dev }] })
      expect([away, packages.length]).toEqual([[], 1])
      expect(JSON.stringify(packages)).not.toContain('5173')
    }
  )

  it.each([
    'https://example.com/x.js',
    'http://127.0.0.1.example.com/',
    'http://127.0.0.1@example.com/',
    'http://localhost.example.com',
    'https://127.0.0.1:1/',
    'file:///C:/x.js',
    7
  ])('leaves out a package whose development address is %j', (dev) => {
    expect(ktPanelExtensions({ packages: [{ ...record, dev_url: dev }] })).toEqual({
      packages: [],
      away: ['pack']
    })
  })
})

describe('commands that add a timed task', () => {
  const adds = (name: string, args = '') => ktPanelAddsTimer({ name, args }, { commands: [] })

  it('are those of the triggers with a time, under either name', () => {
    for (const args of ['every 30m go', 'hourly 15 go', 'daily 09:00 go']) {
      expect(adds('triggers', args)).toBe(true)
      expect(adds('trigger', args)).toBe(true)
    }
    for (const args of ['', 'remove 1']) expect(adds('triggers', args)).toBe(false)
    expect(adds('start')).toBe(false)
  })
})

describe('commands that set an agent to work', () => {
  const works = (name: string, args = '') => ktPanelSetsToWork({ name, args }, { commands: [] })

  it.each([
    ['start', ''],
    ['spawn', 'worker'],
    ['triggers', 'every 30m go'],
    ['trigger', 'hourly 15 go'],
    ['triggers', 'daily 09:00 go'],
    ['persistent', 'on'],
    ['something_new', '']
  ])('/%s %s does', (name, args) => {
    expect(works(name, args)).toBe(true)
  })

  it.each([
    ['help', ''],
    ['status', ''],
    ['jobs', ''],
    ['compact', ''],
    ['clear', ''],
    ['stop', ''],
    ['triggers', ''],
    ['triggers', 'remove 1'],
    ['persistent', 'off'],
    ['persistent', 'status'],
    ['goal', ''],
    ['goal', 'pause'],
    ['drives', 'list']
  ])('/%s %s does not', (name, args) => {
    expect(works(name, args)).toBe(false)
  })
})
