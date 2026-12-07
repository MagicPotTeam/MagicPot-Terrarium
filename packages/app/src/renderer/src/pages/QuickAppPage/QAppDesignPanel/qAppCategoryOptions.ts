import type { TFunction } from 'i18next'

import type { QAppCategory } from '@shared/qApp/category'

type Translate = TFunction<'translation'>

export const getQAppCategoryOptions = (
  t: Translate
): Array<{ value: QAppCategory; label: string }> => [
  {
    value: 'image',
    label: t('qapp.design.save.category_image')
  },
  {
    value: 'video',
    label: t('qapp.design.save.category_video')
  },
  {
    value: 'model3d',
    label: t('qapp.design.save.category_model3d')
  },
  {
    value: 'inspection',
    label: t('qapp.design.save.category_inspection')
  }
]
