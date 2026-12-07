import { htmlSnapshotOperation } from '../htmlSnapshotOperations'
import AgentThreadHtmlSaved from './AgentThreadHtmlSaved'
import React, { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Box } from '@mui/material'
import { useTranslation } from 'react-i18next'
import type { AgentRouteLike } from '@shared/agent'
import type { AgentHtmlApp, AgentHtmlStorageStatus } from '@shared/api/agentThreadHtml'
import { api } from '../../../utils/windowUtils'
import {
  AgentAppLauncherActions,
  AgentAppLauncherCard,
  AgentAppLauncherLine
} from './AgentAppLauncherCard'
function HtmlAppRow({
  item,
  scope,
  canOpen,
  canSave,
  onChanged,
  children
}: {
  item: AgentHtmlApp
  scope: string
  canOpen: boolean
  canSave: boolean
  onChanged(): void
  children?: React.ReactNode
}) {
  const { t } = useTranslation(),
    live = useRef(true),
    locks = useRef({ open: false, close: false, save: false }),
    generation = useRef(0),
    saveGeneration = useRef(0)
  const [busy, setBusy] = useState({ open: false, close: false, save: false }),
    [error, setError] = useState(false)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  useEffect(() => {
    saveGeneration.current++
    if (!canSave) setError(false)
  }, [canSave])
  const act = async (open: boolean) => {
    const action = open ? 'open' : 'close'
    if (locks.current[action] || (open && locks.current.close)) return
    const owned = ++generation.current
    locks.current[action] = true
    setBusy({ ...locks.current })
    setError(false)
    const req = { ...JSON.parse(scope), appId: item.id, expectedRevision: item.revision }
    delete req.documentToken
    try {
      if (open) await api().svcLLMProxy.openAgentHtmlApp(req)
      else await api().svcLLMProxy.closeAgentHtmlApp(req)
    } catch {
      if (live.current && owned === generation.current) setError(true)
    } finally {
      locks.current[action] = false
      if (live.current) setBusy({ ...locks.current })
    }
  }
  const save = async () => {
    if (!canSave || Object.values(locks.current).some(Boolean)) return
    const owned = ++generation.current,
      saveOwned = saveGeneration.current
    locks.current.save = true
    setBusy({ ...locks.current })
    setError(false)
    try {
      const operationId = htmlSnapshotOperation(scope, 'save', [
        item.id,
        item.revision,
        item.savedRevision ?? 0
      ])
      await api().svcLLMProxy.saveAgentHtmlApp({
        ...JSON.parse(scope),
        appId: item.id,
        expectedRevision: item.revision,
        expectedStorageRevision: item.savedRevision ?? 0,
        operationId
      })
      if (live.current && owned === generation.current && saveOwned === saveGeneration.current)
        onChanged()
    } catch {
      if (live.current && owned === generation.current && saveOwned === saveGeneration.current)
        setError(true)
    } finally {
      locks.current.save = false
      if (live.current) setBusy({ ...locks.current })
    }
  }
  // Upstream's app launcher: the title and 打开 on one line; closing, saving and what went wrong under it.
  // A ready app has no state word: its 打开 button says it.
  return (
    <AgentAppLauncherCard
      testId="agent-html-app"
      title={item.title}
      state={item.status === 'ready' ? undefined : t(`chat.agent_html.status_${item.status}`)}
      openLabel={item.status === 'ready' ? t('chat.agent_html.open') : undefined}
      openTitle={t('chat.agent_html.notice')}
      openDisabled={!canOpen || busy.open || busy.close || busy.save}
      onOpen={() => void act(true)}
    >
      <AgentAppLauncherActions
        actions={[
          ['ready', 'opening', 'open'].includes(item.status) && {
            key: 'close',
            label: t('chat.agent_html.close'),
            disabled: busy.close,
            onClick: () => void act(false)
          },
          canSave &&
            item.snapshotReady !== false &&
            ['ready', 'closed'].includes(item.status) && {
              key: 'save',
              label: t('chat.agent_html.save_snapshot'),
              title: t('chat.agent_html.saved_notice'),
              disabled: busy.open || busy.close || busy.save,
              onClick: () => void save()
            }
        ]}
      />
      {error && (
        <AgentAppLauncherLine tone="error" detail={t('chat.agent_html.error')}>
          {t('chat.agent_html.error_short')}
        </AgentAppLauncherLine>
      )}
      {item.status === 'unknown' && (
        <AgentAppLauncherLine tone="warning" detail={t('chat.agent_html.unknown')}>
          {t('chat.agent_html.unknown_short')}
        </AgentAppLauncherLine>
      )}
      {children}
    </AgentAppLauncherCard>
  )
}
let lifecycleRevision = 0
/** Keeps the previous poll result when nothing changed, so an idle poll does not re-render the cards. */
const sameJson = (left: unknown, right: unknown) =>
  left === right || JSON.stringify(left) === JSON.stringify(right)
const isListedApp = (item: AgentHtmlApp) =>
  item.expiresAt > Date.now() || ['opening', 'open', 'stopping', 'unknown'].includes(item.status)
function HtmlApps({ scope, host }: { scope: string; host?: HTMLElement | null }) {
  const { t } = useTranslation(),
    [apps, setApps] = useState<AgentHtmlApp[]>([]),
    [storage, setStorage] = useState<AgentHtmlStorageStatus | undefined>()
  const [revision, setRevision] = useState(0)
  const [initializing, setInitializing] = useState(false),
    [storageError, setStorageError] = useState(false),
    live = useRef(true),
    initLock = useRef(false),
    storageGeneration = useRef(0)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  const [boundScope, setBoundScope] = useState<string | undefined>()
  useEffect(() => {
    const service = api().svcLLMProxy,
      revision = ++lifecycleRevision
    let current = true
    setBoundScope(undefined)
    try {
      const activation = service.setAgentHtmlScope({
        ...JSON.parse(scope),
        active: true,
        lifecycleRevision: revision
      })
      void Promise.resolve(activation)
        .then((result) => {
          if (current && result.documentToken)
            setBoundScope(
              JSON.stringify({ ...JSON.parse(scope), documentToken: result.documentToken })
            )
        })
        .catch(() => {
          if (current) setStorageError(true)
        })
    } catch {
      setStorageError(true)
    }
    return () => {
      current = false
      try {
        void service
          .setAgentHtmlScope({ ...JSON.parse(scope), active: false, lifecycleRevision: revision })
          .catch(() => undefined)
      } catch {
        /* Capability already unavailable. */
      }
    }
  }, [scope])
  const initialize = async () => {
    if (!boundScope || initLock.current) return
    const generation = ++storageGeneration.current
    initLock.current = true
    setInitializing(true)
    setStorageError(false)
    try {
      await api().svcLLMProxy.initializeAgentHtmlStorage(JSON.parse(boundScope))
      if (live.current) {
        const status = await api().svcLLMProxy.agentHtmlStorageStatus(JSON.parse(boundScope))
        if (live.current && generation === storageGeneration.current) setStorage(status)
      }
    } catch {
      if (live.current && generation === storageGeneration.current) setStorageError(true)
    } finally {
      initLock.current = false
      if (live.current) setInitializing(false)
    }
  }
  useEffect(() => {
    const service = api().svcLLMProxy
    if (!boundScope || typeof service.listAgentHtmlApps !== 'function') return
    let closed = false,
      timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      const generation = storageGeneration.current
      try {
        const result = await service.listAgentHtmlApps(JSON.parse(scope))
        if (!closed) {
          const next = result.apps.filter(isListedApp)
          setApps((previous) => (sameJson(previous, next) ? previous : next))
        }
        if (typeof service.agentHtmlStorageStatus === 'function') {
          const status = await service.agentHtmlStorageStatus(JSON.parse(boundScope))
          if (!closed && generation === storageGeneration.current && !initLock.current)
            setStorage((previous) => (sameJson(previous, status) ? previous : status))
        }
      } catch {
        if (!closed) {
          setApps((previous) => {
            const kept = previous.filter(isListedApp)
            return kept.length === previous.length ? previous : kept
          })
          if (generation === storageGeneration.current && !initLock.current) setStorage(undefined)
        }
      } finally {
        if (!closed) timer = setTimeout(() => void poll(), 1000)
      }
    }
    void poll()
    return () => {
      closed = true
      clearTimeout(timer)
    }
  }, [scope, boundScope, revision])
  const savedEnabled = storage?.initialized === true && storage.available && storage.saveEnabled
  // With no app card (an app leaves after 15 minutes and does not survive a restart) the thread's
  // saved snapshots are still drawn, each as a launcher card of its own, so they can always be
  // restored and deleted; with neither there is nothing to draw.
  if (!apps.length && !savedEnabled) return null
  const saved = (cards: boolean) =>
    boundScope ? (
      <AgentThreadHtmlSaved
        scope={boundScope}
        enabled={savedEnabled}
        cards={cards}
        revision={revision}
        onChanged={() => setRevision((value) => value + 1)}
      />
    ) : null
  // The thread's app storage: short lines in the body of the last app card, never a card of its own.
  const storageBody = storage?.enabled ? (
    <>
      {!storage.initialized && storage.canInitialize && (
        <>
          <AgentAppLauncherLine detail={t('chat.agent_html.initialize_notice')}>
            {t('chat.agent_html.initialize_notice_short')}
          </AgentAppLauncherLine>
          <AgentAppLauncherActions
            actions={[
              {
                key: 'initialize',
                label: t('chat.agent_html.initialize'),
                disabled: initializing || !storage.available,
                onClick: () => void initialize()
              }
            ]}
          />
        </>
      )}
      {(!storage.available || (!storage.initialized && !storage.canInitialize)) && (
        <AgentAppLauncherLine tone="warning" detail={t('chat.agent_html.storage_unavailable')}>
          {t('chat.agent_html.storage_unavailable_short')}
        </AgentAppLauncherLine>
      )}
      {storage.initialized && storage.unconfirmedRuns !== null && storage.unconfirmedRuns > 0 && (
        <AgentAppLauncherLine
          detail={t('chat.agent_html.run_slots', { count: storage.unconfirmedRuns })}
        >
          {t('chat.agent_html.run_slots_short', { count: storage.unconfirmedRuns })}
        </AgentAppLauncherLine>
      )}
      {storageError && (
        <AgentAppLauncherLine tone="error" detail={t('chat.agent_html.initialize_failed')}>
          {t('chat.agent_html.initialize_failed_short')}
        </AgentAppLauncherLine>
      )}
    </>
  ) : null
  // The saved snapshots are short lines in the body of the last app card, after its storage lines.
  const cards = (
    <>
      {apps.map((item, index) => (
        <HtmlAppRow
          key={item.id}
          item={item}
          scope={boundScope ?? scope}
          canOpen={storage?.enabled === true && storage.initialized && storage.available}
          canSave={savedEnabled}
          onChanged={() => setRevision((value) => value + 1)}
        >
          {index === apps.length - 1 ? (
            <>
              {storageBody}
              {saved(false)}
            </>
          ) : null}
        </HtmlAppRow>
      ))}
      {apps.length ? null : saved(true)}
    </>
  )
  // In the transcript tail (`host`) the cards are the host's own children, so an empty host stays
  // empty; drawn in place they share one column.
  if (host === undefined)
    return (
      <Box
        data-testid="agent-html-apps"
        sx={{ display: 'flex', flexDirection: 'column', gap: '8px', minWidth: 0 }}
      >
        {cards}
      </Box>
    )
  return host ? createPortal(cards, host) : null
}
/**
 * The agent's isolated HTML apps of this conversation, as app launcher cards at the end of the
 * transcript (`host`; without it they are drawn in place).
 */
export default function AgentThreadHtmlPanel({
  route,
  conversationId,
  active,
  host
}: {
  route?: AgentRouteLike
  conversationId?: string
  active: boolean
  host?: HTMLElement | null
}) {
  if (!active || !conversationId || route?.channel !== 'canvas' || route.scopeType !== 'thread')
    return null
  const scope = JSON.stringify({ route, conversationId })
  return <HtmlApps key={scope} scope={scope} host={host} />
}
