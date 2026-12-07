import type { TFunction } from 'i18next'
import type { QAppCfgAllComponentType } from '@shared/qApp/cfgTypes'

type Translate = TFunction<'translation'>

/**
 * Display name of a quick-app component type, from the qapp.design.component.<Type> keys. Used for
 * the add-item menus, the field-editor labels and the default label of a newly added input.
 */
export const getQAppComponentName = (t: Translate, type: QAppCfgAllComponentType): string =>
  t(`qapp.design.component.${type}`)
