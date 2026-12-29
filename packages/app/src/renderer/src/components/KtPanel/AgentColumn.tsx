import React, { useEffect, useState } from 'react'
import { useConfig } from '@renderer/hooks/useConfig'
import { api } from '@renderer/utils/windowUtils'
import AgentWorkspace from '../AgentWorkspace'
import KtPanel from './KtPanel'
import { leaveCanvasSendsToOwnPanel } from './canvasSend'

/**
 * The Agent column: the page of KohakuTerrarium while it answers the Agent conversations and is
 * installed, MagicPot's own panel in every other case.
 */
const AgentColumn: React.FC<
  React.ComponentProps<typeof AgentWorkspace> & {
    /** Says that this column holds KohakuTerrarium's page, which closing it would end. */
    onPageHeld?(projectId: string, held: boolean): void
  }
> = ({ onPageHeld, ...props }) => {
  const { config } = useConfig()
  const wanted =
    config?.project_trace_config?.enable_agent_kohakuterrarium === true && !config.use_remote_llm
  // Conversations that are opened from elsewhere are kept by MagicPot, so its own panel shows them.
  // It then stays until the project is opened again.
  const [opensExisting, setOpensExisting] = useState(false)
  if (props.existingConversationOpen?.request !== undefined && !opensExisting)
    setOpensExisting(true)
  const [available, setAvailable] = useState<boolean>()

  useEffect(() => {
    setAvailable(undefined)
    if (!wanted) return
    let mounted = true
    api()
      .svcKtPanel.status({})
      .then((status) => status.available)
      .catch(() => false)
      .then((result) => {
        if (mounted) setAvailable(result)
      })
    return () => {
      mounted = false
    }
  }, [wanted])

  const own = !wanted || opensExisting || available === false
  useEffect(() => (own ? leaveCanvasSendsToOwnPanel() : undefined), [own])

  const holdsPage = !own && available === true
  const { projectId } = props
  useEffect(() => {
    if (!holdsPage) return
    onPageHeld?.(projectId, true)
    return () => onPageHeld?.(projectId, false)
  }, [holdsPage, projectId, onPageHeld])

  if (own) return <AgentWorkspace {...props} />
  // Not known yet: neither panel, or the other one would start and be taken away again.
  return available === true ? <KtPanel projectId={props.projectId} /> : null
}

export default AgentColumn
