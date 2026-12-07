import Add from '@mui/icons-material/Add'
import { Divider, MenuItem } from '@mui/material'
import { useTranslation } from 'react-i18next'
import { QAppCfgAutoType, QAppCfgInputType } from '@shared/qApp/cfgTypes'
import { qAppDesignAutoMap, qAppDesignInputMap, qAppDesignMetaMap } from './qAppDesignInputs'
import { getQAppComponentName } from './qAppDesignInputs/componentNames'
import { DropdownButton } from '@renderer/components/DropdownButton'

type ButtonAddAutoItemProps = {
  addAutoItem: (component: QAppCfgAutoType) => void | Promise<void>
}

export const ButtonAddAutoItem = ({ addAutoItem }: ButtonAddAutoItemProps) => {
  const { t } = useTranslation()
  return (
    <DropdownButton
      variant="text"
      size="large"
      color="inherit"
      disableElevation
      buttonChildren={<Add />}
    >
      {({ handleClose }) => [
        ...Object.keys(qAppDesignAutoMap).map((key) => (
          <MenuItem
            key={key}
            onClick={() => {
              addAutoItem(key as QAppCfgAutoType)
              handleClose()
            }}
          >
            {getQAppComponentName(t, key as QAppCfgAutoType)}
          </MenuItem>
        ))
      ]}
    </DropdownButton>
  )
}
