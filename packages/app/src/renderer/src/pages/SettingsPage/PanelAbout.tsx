import {
  Box,
  Button,
  Card,
  CardContent,
  Divider,
  List,
  ListItem,
  ListItemIcon,
  ListItemText,
  Typography
} from '@mui/material'
import CodeIcon from '@mui/icons-material/Code'
import InfoIcon from '@mui/icons-material/Info'
import { useTranslation } from 'react-i18next'
import { PACKAGE_VERSION } from '@shared/config/viteEnv'
import ExternalLink from '@renderer/components/ExternalLInk'
import { useConfig } from '@renderer/hooks/useConfig'
import { useMessage } from '@renderer/hooks/useMessage'
import { api } from '@renderer/utils/windowUtils'
import SettingSection from './components/SettingSection'
import type { PanelProps } from './PanelProps'

const SOURCE_CODE_URL = 'https://github.com/MagicPotTeam/MagicPot-Terrarium'
const KOHAKU_TERRARIUM_URL = 'https://github.com/Kohaku-Lab/KohakuTerrarium'
const KT_PANEL_URL = `${KOHAKU_TERRARIUM_URL}/tree/20b3762d91d90ae533dfe9576003e9d6838fd801/extensions/vscode`
const LICENSE_URL = `${SOURCE_CODE_URL}/blob/master/LICENSE`
// Both ship in `licenses` of the resources folder (scripts/build-kt-panel-licenses.mjs).
const KT_LICENSE_FILE = 'LICENSE.KohakuTerrarium.txt'
const KT_PANEL_NOTICES_FILE = 'THIRD_PARTY_KT_PANEL.txt'

const PanelAbout: React.FC<PanelProps> = () => {
  const { t } = useTranslation()
  const { buildEnv } = useConfig()
  const { notifyError } = useMessage()

  /** Opens a text of the app with whatever the system opens text files with. */
  const openShippedText = async (name: string): Promise<void> => {
    const folder = buildEnv.pathMap.resources
    const file = folder ? window.path.join(folder, 'licenses', name) : name
    try {
      if (!folder || !(await api().svcShell.fileExists(file))) {
        notifyError(t('about.license_file_missing', { file }))
        return
      }
      // Says why it could not, and nothing when it could.
      const problem = await api().svcShell.openPath(file)
      if (problem) notifyError(t('about.license_file_failed', { file, problem }))
    } catch (error) {
      const problem = error instanceof Error ? error.message : String(error)
      notifyError(t('about.license_file_failed', { file, problem }))
    }
  }
  const textButton = (name: string, label: string) => (
    <Button
      size="small"
      sx={{ display: 'flex', p: 0, mt: 0.5, textTransform: 'none' }}
      onClick={() => void openShippedText(name)}
    >
      {label}
    </Button>
  )

  return (
    <Box sx={{ p: 2 }}>
      <SettingSection title="">
        <Card sx={{ mb: 3 }}>
          <CardContent>
            <Typography variant="h6" sx={{ mb: 2, color: 'primary.main' }}>
              {t('about.title_app')}
            </Typography>
            <Typography
              variant="body2"
              color="text.secondary"
              sx={{ mb: 2, whiteSpace: 'pre-line' }}
            >
              {t('about.description_app')}
            </Typography>
          </CardContent>
        </Card>

        <List>
          <ListItem>
            <ListItemIcon>
              <InfoIcon color="primary" />
            </ListItemIcon>
            <ListItemText primary={t('about.version_label')} secondary={PACKAGE_VERSION} />
          </ListItem>
          <Divider />
          <ListItem>
            <ListItemIcon>
              <CodeIcon color="primary" />
            </ListItemIcon>
            <ListItemText
              primary={t('about.developer_label')}
              secondary={t('about.developer_name')}
            />
          </ListItem>
          <Divider />
          <ListItem>
            <ListItemIcon>
              <InfoIcon color="primary" />
            </ListItemIcon>
            <ListItemText primary={t('about.license_label')} secondary={t('about.license_name')} />
          </ListItem>
          <Divider />
          <ListItem>
            <ListItemIcon>
              <CodeIcon color="primary" />
            </ListItemIcon>
            <ListItemText
              primary={t('about.source_code_label')}
              secondary={<ExternalLink href={SOURCE_CODE_URL}>{SOURCE_CODE_URL}</ExternalLink>}
            />
          </ListItem>
          <Divider />
          <ListItem>
            <ListItemIcon>
              <InfoIcon color="primary" />
            </ListItemIcon>
            <ListItemText
              primary={t('about.license_text_label')}
              secondary={
                <ExternalLink href={LICENSE_URL}>{t('about.license_text_action')}</ExternalLink>
              }
            />
          </ListItem>
          <Divider />
          <ListItem>
            <ListItemIcon>
              <InfoIcon color="primary" />
            </ListItemIcon>
            <ListItemText
              primary={t('about.kohaku_label')}
              secondary={
                <>
                  {t('about.kohaku_notice')}{' '}
                  <ExternalLink href={KOHAKU_TERRARIUM_URL}>{KOHAKU_TERRARIUM_URL}</ExternalLink>
                  {textButton(KT_LICENSE_FILE, t('about.kt_license_open'))}
                </>
              }
            />
          </ListItem>
          <Divider />
          <ListItem>
            <ListItemIcon>
              <InfoIcon color="primary" />
            </ListItemIcon>
            <ListItemText
              primary={t('about.kt_panel_label')}
              secondary={
                <>
                  {t('about.kt_panel_notice')}{' '}
                  <ExternalLink href={KT_PANEL_URL}>{KT_PANEL_URL}</ExternalLink>
                  {textButton(KT_PANEL_NOTICES_FILE, t('about.kt_panel_notices_open'))}
                </>
              }
            />
          </ListItem>
          <Divider />
          <ListItem>
            <ListItemIcon>
              <InfoIcon color="primary" />
            </ListItemIcon>
            <ListItemText
              primary={t('about.warranty_label')}
              secondary={t('about.warranty_text')}
            />
          </ListItem>
        </List>
      </SettingSection>
    </Box>
  )
}

export default PanelAbout
