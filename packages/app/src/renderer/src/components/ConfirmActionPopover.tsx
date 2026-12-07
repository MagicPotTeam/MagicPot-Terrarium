import React, { useId } from 'react'
import { Box, Button, Popover, Stack, Typography, type ButtonProps } from '@mui/material'

type ConfirmActionPopoverProps = {
  /** The control the popover opens from; `null` keeps it closed. */
  anchorEl: HTMLElement | null
  /** The question shown above the buttons. */
  message: React.ReactNode
  cancelLabel: string
  confirmLabel: string
  /** Colour of the contained confirm button. */
  confirmColor?: ButtonProps['color']
  /** Called by Cancel, Escape and a click outside; the owner clears its anchor here. */
  onClose: () => void
  /** Called after the popover closes when the confirm button is pressed. */
  onConfirm: () => void
}

/**
 * A small confirmation anchored to the control that asked for it, styled like the Settings
 * delete confirmation, for destructive actions whose button and wording must stay their own.
 */
const ConfirmActionPopover: React.FC<ConfirmActionPopoverProps> = ({
  anchorEl,
  message,
  cancelLabel,
  confirmLabel,
  confirmColor = 'error',
  onClose,
  onConfirm
}) => {
  const messageId = useId()

  return (
    <Popover
      open={Boolean(anchorEl)}
      anchorEl={anchorEl}
      onClose={onClose}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
      transformOrigin={{ vertical: 'top', horizontal: 'right' }}
      slotProps={{
        paper: {
          role: 'alertdialog',
          'aria-labelledby': messageId,
          sx: { borderRadius: 2, boxShadow: 4 }
        }
      }}
    >
      <Box sx={{ p: 1.5, maxWidth: 280 }}>
        <Typography id={messageId} sx={{ fontSize: 13 }}>
          {message}
        </Typography>
        <Stack direction="row" spacing={1} justifyContent="flex-end" sx={{ mt: 1.25 }}>
          <Button size="small" color="inherit" onClick={onClose}>
            {cancelLabel}
          </Button>
          <Button
            size="small"
            color={confirmColor}
            variant="contained"
            disableElevation
            onClick={() => {
              onClose()
              onConfirm()
            }}
          >
            {confirmLabel}
          </Button>
        </Stack>
      </Box>
    </Popover>
  )
}

export default ConfirmActionPopover
