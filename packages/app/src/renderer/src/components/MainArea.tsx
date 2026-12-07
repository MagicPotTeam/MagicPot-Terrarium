// packages/app/src/renderer/src/components/MainArea.tsx
import React, { Suspense } from 'react'
import { Box, CircularProgress } from '@mui/material'
import { Routes, Route, useLocation } from 'react-router-dom'
import { routes } from '../routes'
import ErrorBoundary from './ErrorBoundary'

const MainArea: React.FC = () => {
  const location = useLocation()
  // Project canvas tabs share '/canvas' and differ by '?id=', so the page and its error boundary
  // follow pathname + search: switching tab remounts the page and clears a crash shown for the
  // previous one.
  const routeKey = location.pathname + location.search

  return (
    <Box
      sx={{
        flex: 1,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        minWidth: 0,
        minHeight: 0
      }}
    >
      {/* 内容区 */}
      <Box
        sx={{
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          bgcolor: 'background.default',
          minHeight: 0
        }}
      >
        <Routes>
          {routes.map((route) => (
            <Route
              key={route.id}
              path={route.path}
              element={
                // Outside the Suspense so a rejected lazy page chunk is caught here too.
                <ErrorBoundary resetKey={routeKey}>
                  <Suspense
                    fallback={
                      <Box
                        sx={{
                          flex: 1,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          minHeight: 0
                        }}
                      >
                        <CircularProgress size={28} />
                      </Box>
                    }
                  >
                    <route.Page key={routeKey} />
                  </Suspense>
                </ErrorBoundary>
              }
            />
          ))}
        </Routes>
      </Box>
    </Box>
  )
}

// MainArea takes no props and follows the route through useLocation. Memoised so that Layout
// state (panel widths and heights, panel visibility) does not re-render the active page.
export default React.memo(MainArea)
