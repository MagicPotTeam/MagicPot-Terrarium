import {
  ListCustomSkillsReq,
  ListCustomSkillsResp,
  SaveCustomSkillReq,
  SaveCustomSkillResp,
  DeleteCustomSkillReq,
  DeleteCustomSkillResp,
  BatchSaveCustomSkillsReq,
  BatchSaveCustomSkillsResp,
  CustomSkillSvc
} from '@shared/api/svcCustomSkill'
import { CustomSkillStore } from '../customSkill/store'

export class CustomSkillSvcImpl implements CustomSkillSvc {
  listCustomSkills = async (_req: ListCustomSkillsReq): Promise<ListCustomSkillsResp> => {
    const cli = new CustomSkillStore()
    const { skills, categories } = await cli.listSkills()
    return { skills, categories }
  }

  saveCustomSkill = async (req: SaveCustomSkillReq): Promise<SaveCustomSkillResp> => {
    const cli = new CustomSkillStore()
    await cli.saveSkill(req.skill)
    return {}
  }

  deleteCustomSkill = async (req: DeleteCustomSkillReq): Promise<DeleteCustomSkillResp> => {
    const cli = new CustomSkillStore()
    await cli.deleteSkill(req.id)
    return {}
  }

  batchSaveCustomSkills = async (
    req: BatchSaveCustomSkillsReq
  ): Promise<BatchSaveCustomSkillsResp> => {
    const cli = new CustomSkillStore()
    await cli.batchSave(req.skills, req.categories)
    return {}
  }
}
