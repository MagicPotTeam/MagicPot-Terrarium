import { Box, Button, Typography } from '@mui/material'
import type { ListModelKeyConsentsResp } from '@shared/api/svcModelKeyConsent'
import { useMessage } from '@renderer/hooks/useMessage'
import { api } from '@renderer/utils/windowUtils'
import React, { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

/** The "Always send" answers about model keys, each with a way to take it back. */
const ModelKeyConsents = (): React.JSX.Element | null => {
  const { t } = useTranslation()
  const { notifyError } = useMessage()
  const [consents, setConsents] = useState<ListModelKeyConsentsResp['consents']>([])

  const refresh = useCallback(async () => {
    const service = api().svcModelKeyConsent
    if (service) setConsents((await service.list({})).consents)
  }, [])

  const report = useCallback(
    (error: unknown) => notifyError(error instanceof Error ? error.message : String(error)),
    [notifyError]
  )

  useEffect(() => {
    void refresh().catch(report)
  }, [refresh, report])

  const revoke = (id: string): void => {
    void api().svcModelKeyConsent.revoke({ id }).then(refresh).catch(report)
  }

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
      <Typography variant="body2">{t('model_keys.consents.title')}</Typography>
      {consents.length === 0 && (
        <Typography variant="caption" color="text.secondary">
          {t('model_keys.consents.none')}
        </Typography>
      )}
      {consents.map((one) => (
        <Box key={one.id} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Typography variant="caption" sx={{ flex: 1, wordBreak: 'break-all' }}>
            {one.qAppKey} · {one.comfyBaseUrl}
            <br />
            {one.modelConfigNames
              .map((name) => name ?? t('model_keys.consents.deleted'))
              .join(', ')}
            <br />
            {one.destinations
              ? one.destinations
                  .map((origin) =>
                    origin === 'none'
                      ? t('model_keys.consents.no_address')
                      : origin.replace('//this-computer:', '//127.0.0.1:')
                  )
                  .join(', ')
              : t('model_keys.consents.stale')}
          </Typography>
          <Button size="small" onClick={() => revoke(one.id)}>
            {t('model_keys.consents.revoke')}
          </Button>
        </Box>
      ))}
    </Box>
  )
}

export default ModelKeyConsents
