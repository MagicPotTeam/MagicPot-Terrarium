import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Snackbar,
  Stack,
  Typography
} from '@mui/material'
import type { ModelKeyAsk, ModelKeySend } from '@shared/api/svcModelKeyConsent'
import { newAbortHandler } from '@shared/api/apiUtils/abortHandler'
import { api } from '@renderer/utils/windowUtils'
import React, { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { registerModelKeyDialog, type ModelKeyChoice } from './modelKeyConfirm'

/** A model key's way, as far as it can be told. */
function Sends({ sends }: { sends: ModelKeySend[] }) {
  const { t } = useTranslation()
  const plain = { interpolation: { escapeValue: false } }
  const known = sends.filter((send) => send.address !== undefined)
  const lines: string[] = []

  if (known.length === 0) lines.push(t('model_keys.goes_unknown'))
  else if (known.length < sends.length) {
    // Some can be named and there may be others: one sentence, not two that disagree.
    const address = [...new Set(known.map((send) => send.address))].join(', ')
    lines.push(t('model_keys.goes_to_maybe', { address, ...plain }))
    for (const { config, home, token } of known) {
      if (token) lines.push(t('model_keys.token_note'))
      else if (config && home !== undefined)
        lines.push(
          t(home === '' ? 'model_keys.config_local' : 'model_keys.config_says', {
            config,
            home,
            ...plain
          })
        )
    }
  } else
    for (const { address, config, home, token } of known) {
      const words = token
        ? 'model_keys.goes_to_token'
        : !config || home === undefined
          ? 'model_keys.goes_to'
          : home === ''
            ? 'model_keys.goes_to_unlike_local'
            : 'model_keys.goes_to_unlike'
      lines.push(t(words, { address, config, home, ...plain }))
    }

  return [...new Set(lines)].map((line) => (
    <Typography key={line} variant="body2" sx={{ wordBreak: 'break-all', fontWeight: 600 }}>
      {line}
    </Typography>
  ))
}

/** The question of `confirmModelKeys`. Closing it, Escape and Enter all mean: do not send. */
const ModelKeyDialog = (): React.JSX.Element | null => {
  const { t } = useTranslation()
  const [ask, setAsk] = useState<ModelKeyAsk | null>(null)
  const answer = useRef<((choice: ModelKeyChoice) => void) | null>(null)
  const [notSaved, setNotSaved] = useState(false)
  const [leaky, setLeaky] = useState<string[]>([])

  // Main tells of every file from ComfyUI that may still hold a key, wherever it was fetched.
  useEffect(() => {
    const [abortSender, abortReceiver] = newAbortHandler()
    try {
      void api()
        .svcModelKeyConsent?.watch(
          {},
          {
            abortReceiver,
            onData: ({ fileName }) =>
              setLeaky((files) => (files.includes(fileName) ? files : [...files, fileName]))
          }
        )
        .catch((error: unknown) =>
          console.warn('[ModelKeys] Warnings about keys in files cannot be received:', error)
        )
    } catch (error) {
      console.warn('[ModelKeys] Warnings about keys in files cannot be received:', error)
    }
    return () => abortSender.abort()
  }, [])

  useEffect(() => {
    const unregister = registerModelKeyDialog(
      (next) =>
        new Promise<ModelKeyChoice>((resolve) => {
          answer.current = resolve
          setNotSaved(false)
          setAsk(next)
        }),
      () => setNotSaved(true)
    )
    return () => {
      unregister()
      // A question that is open when the dialog goes away must not hold up the next one.
      answer.current?.('no')
      answer.current = null
    }
  }, [])

  const warning = leaky.length > 0 && (
    <Snackbar open anchorOrigin={{ vertical: 'top', horizontal: 'center' }}>
      <Alert severity="warning" onClose={() => setLeaky([])}>
        {t('model_keys.may_hold_key', { name: leaky.join(', ') })}
      </Alert>
    </Snackbar>
  )

  if (!ask) {
    if (!notSaved) return warning || null
    return (
      <Snackbar open anchorOrigin={{ vertical: 'top', horizontal: 'center' }}>
        <Alert severity="error" onClose={() => setNotSaved(false)}>
          {t('model_keys.not_saved')}
        </Alert>
      </Snackbar>
    )
  }

  // Only where the key goes is in question, not that ComfyUI gets it.
  const onlyAddress = ask.targets.every((target) =>
    target.reasons.every((reason) => reason === 'other-address')
  )

  const choose = (choice: ModelKeyChoice): void => {
    setAsk(null)
    answer.current?.(choice)
    answer.current = null
  }

  return (
    <Dialog open maxWidth="sm" fullWidth onClose={() => choose('no')}>
      {warning}
      <DialogTitle>{t(onlyAddress ? 'model_keys.title_address' : 'model_keys.title')}</DialogTitle>
      <DialogContent>
        <Stack spacing={1.5}>
          <Typography variant="body2">
            {ask.qApp
              ? t('model_keys.qapp', { name: ask.qApp, interpolation: { escapeValue: false } })
              : t('model_keys.no_qapp')}
          </Typography>
          {ask.targets.map((target) => (
            <div key={target.comfyBaseUrl}>
              <Typography variant="subtitle2">{target.comfyBaseUrl}</Typography>
              {target.reasons.map((reason) => (
                <Typography key={reason} variant="body2">
                  {t(`model_keys.reason.${reason}`)}
                </Typography>
              ))}
              <Sends sends={target.sends} />
              {target.unaddressed && (
                <Typography variant="body2" color="text.secondary">
                  {t('model_keys.unaddressed', { nodes: target.unaddressed.join(', ') })}
                </Typography>
              )}
              {target.refusals.map((refusal) => (
                <Typography key={refusal} variant="body2" color="text.secondary">
                  {t(`model_keys.why.${refusal}`)}
                </Typography>
              ))}
            </div>
          ))}
          {!onlyAddress && <Typography variant="body2">{t('model_keys.what_happens')}</Typography>}
          {ask.canAlways && (
            <Typography variant="caption" color="text.secondary">
              {t(onlyAddress ? 'model_keys.always_note_address' : 'model_keys.always_note')}
            </Typography>
          )}
          {ask.keyNotConfigured && (
            <Typography variant="caption" color="text.secondary">
              {t('model_keys.configure_key_note')}
            </Typography>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button variant="contained" autoFocus onClick={() => choose('no')}>
          {t('model_keys.do_not_send')}
        </Button>
        <Button onClick={() => choose('once')}>{t('model_keys.send_once')}</Button>
        {ask.canAlways && (
          <Button onClick={() => choose('always')}>{t('model_keys.send_always')}</Button>
        )}
      </DialogActions>
    </Dialog>
  )
}

export default ModelKeyDialog
