// Windows, unpackaged candidate only. Prepare a new private run root with
// isolatedImageDesktopBuild.mjs and the offline-built codec (see plan.md).
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright'
import { fixtureConfig, isolatedImageEnvironment, assertIsolatedRuntime } from './isolatedImageDesktopAcceptance.mjs'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const privateRoot = path.resolve(repo, '../../.magicpot-trash/MagicPot')
const require = createRequire(import.meta.url)
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg2JLyHwAD6AIYhAHF9gAAAABJRU5ErkJggg==', 'base64')
const sha = b => createHash('sha256').update(b).digest('hex')
const profileId = 'isolated-image-responses' // Same id as the common isolation assertions; protocol checked separately below.
const createPrompt = 'Create one synthetic pixel.'
const rejectedPrompt = 'Denied synthetic edit.'
const editPrompt = 'Approved synthetic edit.'
const actionLabel = /^(Generate or edit an image|生成或编辑图片)$/u
const editLabel = /^(Edit recent images|编辑最近的图片)$/u
const generateLabel = /^(Generate new image|生成新图)$/u
const approveLabel = /^(Approve|批准)$/u
const denyLabel = /^(Deny|拒绝)$/u

async function startImages() {
  const calls = [], errors = []
  const server = http.createServer(async (req, res) => {
    // Count at receipt of headers, even if the body is later rejected or aborted.
    const call = { method: req.method, path: req.url, complete: false }
    calls.push(call)
    try {
      assert.equal(req.method, 'POST')
      assert.equal(req.headers.authorization, 'Bearer synthetic-placeholder')
      let size = 0
      const chunks = []
      for await (const chunk of req) {
        size += chunk.length
        assert(size <= 64 * 1024, 'Unexpectedly large synthetic request')
        chunks.push(chunk)
      }
      const body = Buffer.concat(chunks)
      if (req.url === '/v1/images/generations') {
        const data = JSON.parse(body.toString())
        assert.equal(data.prompt, createPrompt)
        assert.equal(data.model, 'gpt-image-2')
        assert.equal(data.images, undefined)
        assert.equal(data.messages, undefined)
      } else {
        assert.equal(req.url, '/v1/images/edits', 'No chat, discovery or other provider route is expected')
        const form = await new Response(body, { headers: { 'Content-Type': req.headers['content-type'] } }).formData()
        assert.equal(form.get('prompt'), editPrompt)
        assert.equal(form.get('model'), 'gpt-image-2')
        const files = [...form.values()].filter(value => typeof value !== 'string')
        assert.equal(files.length, 1)
        assert.equal(files[0].type, 'image/png')
        assert.deepEqual(Buffer.from(await files[0].arrayBuffer()), png)
        call.inputSha256 = sha(png)
      }
      call.complete = true
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }], output_format: 'png' }))
    } catch (error) {
      errors.push(String(error.message).slice(0, 200))
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end('{"error":{"message":"Fixture rejected this request"}}')
    }
  })
  server.requestTimeout = 15_000
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return { calls, errors, server, origin: 'http://127.0.0.1:' + server.address().port }
}

async function run(root) {
  assert.equal(process.platform, 'win32')
  assert.equal(path.dirname(root), privateRoot)
  assert.match(path.basename(root), /^[a-zA-Z0-9_-]+$/u)
  assert.equal(await fs.realpath(root), root)
  const appRoot = path.join(root, 'app'), data = path.join(root, 'storage/Data')
  const mainEntry = path.join(appRoot, 'out/main/index.js')
  const workerPath = path.join(root, 'codec-build/debug/canvas-thumbnail-sidecar.exe')
  for (const file of [mainEntry, workerPath]) {
    assert.equal(await fs.realpath(file), file)
    assert((await fs.stat(file)).isFile())
  }
  const pkg = JSON.parse(await fs.readFile(path.join(appRoot, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'magicpot-isolated-image-acceptance')
  assert.equal(pkg.main, 'bootstrap.cjs')
  assert.equal(pkg.type, 'commonjs')
  await fs.mkdir(path.join(root, 'storage')) // Refuse previously run or preseeded profiles.
  for (const d of ['storage/Data', 'storage/Projects', 'cwd', 'appdata', 'localappdata', 'temp', 'evidence', 'home']) {
    await fs.mkdir(path.join(root, d))
  }
  const mock = await startImages()
  const { origin, calls, errors } = mock, baseURL = origin + '/v1'
  let app, page, mainLog = '', pageLog = ''
  const report = { stage: 'config', counts: {}, provider: calls, fixtureErrors: errors }
  const counts = () => ({ generation: calls.filter(c => c.path === '/v1/images/generations').length,
    edit: calls.filter(c => c.path === '/v1/images/edits').length, other: calls.filter(c => !['/v1/images/generations', '/v1/images/edits'].includes(c.path)).length })
  const checkpoint = (stage, generation, edit) => {
    report.counts[stage] = counts()
    assert.deepEqual(report.counts[stage], { generation, edit, other: 0 }, stage)
    assert.deepEqual(errors, [])
  }
  try {
    const config = fixtureConfig(baseURL)
    config.llm_config.api_profiles = [{ id: profileId, provider: 'openai', model_name: 'gpt-image-1', model_use: 'image',
      call_type: 'api', api_mode: 'images', base_url: baseURL, api_key: 'synthetic-placeholder' }]
    await fs.writeFile(path.join(data, 'config.json'), JSON.stringify(config), { flag: 'wx' })
    const boot = { runRoot: root, mainEntry, workerPath, mockOrigin: origin, explicitImageFixture: true }
    await fs.writeFile(path.join(appRoot, 'bootstrap.cjs'), 'require(' + JSON.stringify(path.join(repo, 'scripts/chat/isolatedImageDesktopBootstrap.cjs')) + ').startIsolatedImageDesktop(' + JSON.stringify(boot) + ')\n', { flag: 'wx' })
    report.stage = 'launch'
    app = await electron.launch({ executablePath: require('electron'), cwd: path.join(root, 'cwd'), timeout: 60_000,
      args: [appRoot, '--user-data-dir=' + data, '--disk-cache-dir=' + path.join(data, 'cache'), '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--disable-background-networking', '--no-proxy-server'],
      env: isolatedImageEnvironment(root, path.resolve(root, '../../..'), path.basename(root)) })
    const append = chunk => { mainLog = (mainLog + chunk.toString()).slice(-50_000) }
    app.process().stdout?.on('data', append); app.process().stderr?.on('data', append)
    page = await app.firstWindow({ timeout: 40_000 })
    page.setDefaultTimeout(18_000)
    page.on('pageerror', err => { pageLog = (pageLog + '\n' + err.message).slice(-8000) })
    report.stage = 'isolation'
    await page.waitForFunction(() => window.api?.svcState && document.querySelector('#root')?.childElementCount, undefined, { timeout: 45_000 })
    await assertIsolatedRuntime(app, page, root, baseURL)
    const onlyMode = await page.evaluate(async () => (await window.api.svcState.getConfig({})).config.llm_config.api_profiles.map(p => [p.api_mode, p.model_use]))
    assert.deepEqual(onlyMode, [['images', 'image']])
    const project = 'tab-project-image-' + randomUUID(), paneId = 'agent-1', scope = project + '.' + paneId
    // Seed only an empty canvas layout, never a transcript, media receipt, approval or pane lease.
    await page.evaluate(({ project, paneId }) => {
      const route = '/canvas?id=' + project
      localStorage.setItem('agent.workspace.' + project, JSON.stringify([{ id: paneId, enabled: true }]))
      localStorage.setItem('agent.workspace.active.' + project, paneId)
      localStorage.setItem('app.hasLaunched', '1')
      localStorage.setItem('layout.state', JSON.stringify({ activeSidePanel: 'explorer', sidePanelWidth: 320,
        rightPanelVisible: true, bottomPanelVisible: false, bottomPanelActiveTab: 'terminal',
        openTabs: [{ id: project, label: 'Fixture', routePath: route, closable: true }], activeTabId: project, lastActiveProjectId: project, lastRoutePath: route }))
      window.history.replaceState(null, '', '#' + route)
    }, { project, paneId })
    await page.reload({ waitUntil: 'domcontentloaded' })
    report.stage = 'real composer'
    const pane = page.locator(`[data-agent-workspace-scope="${scope}"][data-agent-workspace-pane="${paneId}"]`)
    const input = pane.getByTestId('chat-composer-input'), open = pane.getByRole('button', { name: actionLabel })
    await open.waitFor({ state: 'visible', timeout: 45_000 })
    const sessionId = await page.evaluate(s => localStorage.getItem('chat.currentSessionId.' + s), scope)
    assert(sessionId)
    const images = pane.locator('[data-chat-message-index] img')
    assert.equal(await images.count(), 0)
    await input.fill(createPrompt)
    const send = pane.locator('[data-chat-send-btn]')
    if (await send.isEnabled()) await send.click()
    assert.equal(await input.inputValue(), createPrompt)
    await open.click()
    const choice = page.getByRole('dialog', { name: actionLabel })
    assert(await choice.getByRole('button', { name: editLabel }).isDisabled())
    checkpoint('openAndOrdinarySend', 0, 0)
    report.stage = 'explicit create'
    await choice.getByRole('button', { name: generateLabel }).click()
    await images.first().waitFor({ state: 'attached' })
    await open.waitFor()
    checkpoint('explicitCreate', 1, 0)
    // The canvas pane registers its own approval surface. The real ApprovalCenter
    // renders a prompt card here (the global modal is for unclaimed requests).
    const approval = pane.getByTestId('team-approval-card')
    for (const accepted of [false, true]) {
      const prompt = accepted ? editPrompt : rejectedPrompt
      report.stage = accepted ? 'approve edit' : 'deny edit'
      await input.fill(prompt)
      await open.click()
      await choice.getByRole('button', { name: editLabel }).click()
      await approval.waitFor()
      // Inspect the actual approval, not an unrelated card or merely its title.
      const details = await approval.locator('pre').textContent()
      for (const value of [prompt, 'image_gen', 'uploadsInputImages', origin, sessionId, sha(png)]) assert(details.includes(value), value)
      checkpoint(accepted ? 'beforeApproval' : 'beforeDenial', 1, 0)
      await approval.getByRole('button', { name: accepted ? approveLabel : denyLabel }).click()
      await approval.waitFor({ state: 'detached' })
      await open.waitFor()
      if (accepted) await images.nth(1).waitFor({ state: 'attached' })
      assert.equal(await images.count(), accepted ? 2 : 1)
      checkpoint(accepted ? 'afterApproval' : 'afterDenial', 1, accepted ? 1 : 0)
    }
    assert(calls.every(call => call.complete))
    report.stage = 'reload without replay'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await open.waitFor(); await images.nth(1).waitFor({ state: 'attached' })
    assert.equal(await page.evaluate(s => localStorage.getItem('chat.currentSessionId.' + s), scope), sessionId)
    checkpoint('restored', 1, 1)
    const final = await assertIsolatedRuntime(app, page, root, baseURL)
    assert.deepEqual(final.guard.pathErrors, []); assert.deepEqual(final.guard.renderProcessGone, [])
    report.blockedBackgroundRequests = final.guard.blockedRequestCount
    report.stage = 'complete'
  } catch (error) {
    report.error = String(error.message).slice(0, 3500)
    if (page && !page.isClosed()) {
      report.ui = await page.evaluate(() => ({ body: document.body.innerText.slice(-2500), visible: document.visibilityState,
        panes: [...document.querySelectorAll('[data-agent-workspace-scope]')].map(n => n.dataset.agentWorkspaceScope) })).catch(() => null)
    }
    throw error
  } finally {
    try {
      if (app) {
        const child = app.process(), timer = setTimeout(() => child.kill(), 12_000)
        try { await app.close() } finally { clearTimeout(timer) }
      }
    } finally {
      mock.server.closeAllConnections()
      await new Promise(resolve => mock.server.close(resolve))
      await fs.writeFile(path.join(root, 'evidence/result.json'), JSON.stringify(report, null, 2))
      await fs.writeFile(path.join(root, 'evidence/desktop.log'), mainLog + '\n---- renderer ----\n' + pageLog)
      console.log('explicit-image-desktop', JSON.stringify(report))
    }
  }
}

if (!process.argv[2]) throw Error('A newly built private run root is required.')
await run(path.resolve(process.argv[2]))
