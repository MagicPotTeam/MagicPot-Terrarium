import { Box, Button, Collapse, TextField, Typography } from '@mui/material'
import ModalLayout from '@renderer/components/ModalLayout'
import { useComfyStatusSelector } from '@renderer/store/hooks/comfyStatus'
import type { ComfyHistory } from '@shared/comfy/types'
import type { TFunction } from 'i18next'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { normalizeQAppErrorMessage } from '../utils/qAppErrorMessage'

type ErrorModalProps = {
  promptId: string | null
  setPromptId: (promptId: string | null) => void
}

const readErrorReasons = (status: ComfyHistory['status'], t: TFunction): string[] =>
  status.messages.flatMap((message) => {
    if (message[0] === 'prompt_error') {
      return [normalizeQAppErrorMessage(message[1].error.message, t)]
    }
    if (message[0] === 'execution_error') {
      return [normalizeQAppErrorMessage(message[1].exception_message, t)]
    }
    return []
  })

export default function ErrorModalInfo({ promptId, setPromptId }: ErrorModalProps) {
  const { t } = useTranslation()
  const [showDetails, setShowDetails] = useState(false)
  // Only the error status of the open prompt is read, so progress and result updates do not
  // re-render the modal.
  const errorPromptStatus = useComfyStatusSelector((s) => s.errorPromptStatus)
  const status = promptId ? errorPromptStatus[promptId] : null
  const reasons = status ? readErrorReasons(status, t) : []

  const close = () => {
    setShowDetails(false)
    setPromptId(null)
  }

  return (
    <ModalLayout noButton buttonText="" open={!!promptId} setOpen={close}>
      <Box
        sx={{
          display: 'flex',
          flexDirection: 'column',
          gap: 2,
          p: 4,
          width: '100%',
          overflow: 'auto'
        }}
      >
        {status && (
          <>
            <Typography variant="h2" color="error">
              {t('qapp.error_modal.title')}
            </Typography>
            <Typography variant="h4">{t('qapp.error_modal.task_id')}</Typography>
            <Typography variant="body1">{promptId}</Typography>
            <Typography variant="h4">{t('qapp.error_modal.reason')}</Typography>
            {reasons.length > 0 ? (
              reasons.map((reason, index) => (
                <Typography variant="body1" key={index}>
                  {reason}
                </Typography>
              ))
            ) : (
              <Typography variant="body1">{t('qapp.error_modal.no_details')}</Typography>
            )}
            <Box>
              <Button
                variant="text"
                size="small"
                aria-expanded={showDetails}
                onClick={() => setShowDetails((value) => !value)}
              >
                {t('qapp.error_modal.technical_details')}
              </Button>
              <Collapse in={showDetails} unmountOnExit>
                <TextField
                  multiline
                  value={JSON.stringify(status, null, 2)}
                  fullWidth
                  minRows={10}
                  slotProps={{ input: { readOnly: true } }}
                  sx={{ mt: 1 }}
                />
              </Collapse>
            </Box>
          </>
        )}
        {!status && <Typography variant="body1">{t('qapp.error_modal.no_details')}</Typography>}
        <Box sx={{ mt: 'auto', display: 'flex', justifyContent: 'flex-end' }}>
          <Button onClick={close}>{t('qapp.error_modal.close')}</Button>
        </Box>
      </Box>
    </ModalLayout>
  )
}
