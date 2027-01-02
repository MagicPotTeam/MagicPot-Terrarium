import {
  ClearQAppKeysReq,
  ClearQAppKeysResp,
  OwnLlmKeyNodesReq,
  OwnLlmKeyNodesResp,
  DeleteQAppCfgReq,
  DeleteQAppCfgResp,
  DeleteQAppReq,
  DeleteQAppResp,
  GetQAppCfgReq,
  GetQAppCfgResp,
  ListQAppCfgsReq,
  ListQAppCfgsResp,
  QAppSvc,
  SaveQAppCfgReq,
  SaveQAppCfgResp,
  RenameQAppCfgReq,
  RenameQAppCfgResp
} from '@shared/api/svcQApp'
import { hasMaskedKey } from '@shared/comfy/maskedKey'
import { mainText } from '../i18n/mainText'
import { configuredModelKeys, ownKeyNodes } from '../comfy/llmKeySwap'
import { clearQAppKeys } from '../qApp/qAppKeys'
import { QAppStore } from '../qApp/store'

export class QAppSvcImpl implements QAppSvc {
  listQAppCfgs = async (req: ListQAppCfgsReq): Promise<ListQAppCfgsResp> => {
    const qAppStore = new QAppStore()
    const qAppItems = await qAppStore.listQAppKeys()

    return {
      qApps: qAppItems
    }
  }
  getQAppCfg = async (req: GetQAppCfgReq): Promise<GetQAppCfgResp> => {
    const qAppStore = new QAppStore()
    const { cfg, workflow, manifest } = await qAppStore.getQApp(req.key)
    return {
      cfg,
      workflow,
      manifest
    }
  }
  saveQAppCfg = async (req: SaveQAppCfgReq): Promise<SaveQAppCfgResp> => {
    // What was read from a record with its keys removed would write over the key that is saved.
    if (hasMaskedKey([req.cfg, req.workflow, req.manifest]))
      throw new Error(mainText('comfy.maskedKeySaved'))
    const qAppStore = new QAppStore()
    await qAppStore.saveQApp(req.key, req.cfg, req.workflow, req.manifest)
    return {}
  }
  ownLlmKeyNodes = async (req: OwnLlmKeyNodesReq): Promise<OwnLlmKeyNodesResp> => {
    const { getConfig } = await import('../config/config')
    const configured = configuredModelKeys(getConfig())
    return { nodeIds: ownKeyNodes(req.workflow, req.nodeIds, configured) }
  }

  clearQAppKeys = async (req: ClearQAppKeysReq): Promise<ClearQAppKeysResp> => {
    // Loaded here: config/config needs Electron, which the rest of this service does without.
    const { getConfig } = await import('../config/config')
    const configured = configuredModelKeys(getConfig())
    const { cfg, workflow, manifest } = req
    const cleared = clearQAppKeys(
      { cfg, workflow, manifest },
      { configured, keep: req.keepConfigured ? configured : [] }
    )
    if (!cleared) throw new Error(mainText('comfy.keysNotCleared'))
    const { content, removed, needsKey, lacksKey } = cleared
    return { ...content, removed, needsKey, lacksKey }
  }
  deleteQAppCfg = async (req: DeleteQAppCfgReq): Promise<DeleteQAppCfgResp> => {
    const qAppStore = new QAppStore()
    await qAppStore.deleteQApp(req.key)
    return {}
  }
  // 新增：实现前端调用的 deleteQApp
  deleteQApp = async (req: DeleteQAppReq): Promise<DeleteQAppResp> => {
    const qAppStore = new QAppStore()
    await qAppStore.deleteQApp(req.key)
    return { success: true }
  }
  renameQAppCfg = async (req: RenameQAppCfgReq): Promise<RenameQAppCfgResp> => {
    const qAppStore = new QAppStore()
    return { key: await qAppStore.renameQApp(req.key, req.name) }
  }
}
