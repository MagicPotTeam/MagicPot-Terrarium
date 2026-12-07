import { Box, Paper } from '@mui/material'
import React from 'react'
import QAppDesignPanel from './QAppDesignPanel/QAppDesignPanel'
import { QAppContextProvider } from './components/QAppContext'

type QAppDesignPageProps = {
  /** Opens this quick app in the editor on mount, as the route state `loadQAppKey` does. */
  initialLoadQAppKey?: string
}

const QAppDesignPage: React.FC<QAppDesignPageProps> = ({ initialLoadQAppKey }) => {
  return (
    <Box
      sx={{
        flex: 1,
        minHeight: 0,
        display: 'flex',
        bgcolor: 'background.default'
      }}
    >
      <Paper
        sx={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          bgcolor: 'background.default',
          boxShadow: 'none'
        }}
      >
        <QAppContextProvider qAppKey="__design_temp__" skipServerFetch>
          <Box
            sx={{
              flex: 1,
              display: 'flex',
              flexDirection: 'column',
              minHeight: 0,
              overflow: 'hidden'
            }}
          >
            <QAppDesignPanel initialLoadQAppKey={initialLoadQAppKey} />
          </Box>
        </QAppContextProvider>
      </Paper>
    </Box>
  )
}

export default QAppDesignPage
