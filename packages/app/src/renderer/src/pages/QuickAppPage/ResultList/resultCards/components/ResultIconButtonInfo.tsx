import InfoOutlined from '@mui/icons-material/InfoOutlined'
import { useTranslation } from 'react-i18next'
import ResultIconButtonBase from './ResultIconButtonBase'
import { ResultItem } from '@shared/qApp/resultTypes'

type ResultIconButtonInfoProps = {
  setInfoPromptId: (promptId: string) => void
  result: ResultItem
}

const ResultIconButtonInfo = ({ setInfoPromptId, result }: ResultIconButtonInfoProps) => {
  const { t } = useTranslation()
  return (
    <ResultIconButtonBase
      tooltip={t('quickapp.results.details')}
      onClick={() => setInfoPromptId(result.promptId)}
      Icon={InfoOutlined}
    />
  )
}

export default ResultIconButtonInfo
