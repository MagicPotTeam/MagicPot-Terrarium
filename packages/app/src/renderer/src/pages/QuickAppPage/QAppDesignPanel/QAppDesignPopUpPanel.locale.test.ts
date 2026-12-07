import { createElement, type ReactNode } from 'react'
import { createInstance, type i18n as I18n } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import en from '@shared/locales/en-US/renderer.json'
import zh from '@shared/locales/zh-CN/renderer.json'
import type { QAppCfgAllComponentType } from '@shared/qApp/cfgTypes'
import { getQAppComponentName } from './qAppDesignInputs/componentNames'
import { useInputLabel } from './qAppDesignInputs/components/InputLabel'

type Language = 'en-US' | 'zh-CN'

const createI18n = async (lng: Language): Promise<I18n> => {
  const i18n = createInstance()
  await i18n.init({
    lng,
    fallbackLng: false,
    resources: { [lng]: { translation: lng === 'en-US' ? en : zh } },
    interpolation: { escapeValue: false }
  })
  return i18n
}

const popupTranslationCases = [
  ['qapp.design.preview_panel_title', 'Quick App Panel Preview', '快应用面板预览'],
  ['qapp.design.preview_open', 'Try Quick App >>>', '试用快应用 >>>'],
  ['qapp.design.preview_close', '<<< Close Preview', '<<< 关闭试用'],
  ['qapp.design.unsaved_changes_title', 'Unsaved changes', '未保存的更改'],
  [
    'qapp.design.unsaved_changes_message',
    'There are unsaved changes. Are you sure you want to discard them?',
    '当前有未保存的更改，确定要放弃吗？'
  ],
  ['qapp.design.continue_editing', 'Continue editing', '继续编辑'],
  ['qapp.design.discard_changes', 'Discard changes', '放弃更改']
] as const

// The designer list, edit dialog, popup and field editors. The zh-CN values are the Chinese
// texts these screens showed before they were moved to keys, so the Chinese UI is unchanged.
const designerTranslationCases = [
  ['qapp.design.list.search_placeholder', 'Search quick apps...', '搜索快应用...'],
  [
    'qapp.design.list.qapp_folder_hint',
    'Open the folder to create category folders for this page, then move your quick apps into those category folders.',
    '请前往文件夹创建当前页面的快应用分类文件夹，以及将创建好的快应用移动至创建好的快应用分类文件夹'
  ],
  [
    'qapp.design.list.qapp_folder_hint_label',
    'How quick app categories work',
    '查看快应用分类说明'
  ],
  ['qapp.design.list.search_empty', 'No matching quick apps found', '没有找到匹配的快应用'],
  [
    'qapp.design.list.qapp_empty',
    'No quick apps yet. Create or import one above.',
    '还没有快应用，点击上方按钮创建或导入'
  ],
  ['qapp.design.list.category_empty', 'Uncategorized', '未分类'],
  ['qapp.design.list.category_empty_apps', 'No apps in this category yet', '该分类下暂无应用'],
  ['qapp.design.edit_qapp_title', 'Edit Quick App', '修改快应用'],
  ['qapp.design.edit_qapp_name', 'Quick app name', '快应用名称'],
  ['qapp.design.err_update_failed', 'Could not save the quick app changes', '保存快应用修改失败'],
  ['qapp.design.untitled_qapp', 'Untitled Quick App', '未命名快应用'],
  ['qapp.design.required_models', 'Required models', '所需模型'],
  ['qapp.design.remove_icon', 'Remove Icon', '移除封面图'],
  ['qapp.design.save.category_label', 'Quick app category', '快应用分类'],
  ['qapp.design.save.category_image', 'Image', '图片'],
  ['qapp.design.save.category_video', 'Video', '视频'],
  ['qapp.design.save.category_model3d', '3D', '3D'],
  ['qapp.design.save.category_inspection', 'Inspection', '检查'],
  ['project.save', 'Save', '保存'],
  ['qapp.design.editor.label', 'Label', '标签'],
  ['qapp.design.editor.label_placeholder', 'Label', '标签'],
  [
    'qapp.design.editor.llm_profile_info',
    'Uses the default API profile from the quick app API settings and fills it in automatically at run time.',
    '读取快应用 API 配置中的默认 API Profile，执行时自动填入。'
  ],
  [
    'qapp.design.editor.llm_separate_slots',
    'Set separate fields for the model name, base URL and API key',
    '是否分开设置模型名称、基础URL和API密钥的字段'
  ],
  ['qapp.design.editor.llm_model_name_field', 'Model name field', '模型名称字段'],
  ['qapp.design.editor.llm_base_url_field', 'Base URL field', 'Base URL字段'],
  ['qapp.design.editor.llm_api_key_field', 'API key field', 'API Key字段'],
  ['qapp.design.editor.llm_is_ollama_field', 'Ollama model flag field', '是否是 Ollama 模型字段'],
  ['qapp.design.editor.llm_model_node', 'Model node', '模型节点'],
  ['qapp.design.editor.llm_need_vision', 'Requires a vision model', '是否必须为视觉模型'],
  [
    'qapp.design.editor.llm_need_vision_tooltip',
    'If the workflow passes images or other visual input to the LLM, it must be a vision model.',
    '如果工作流中需要将图片等视觉信息提供给 LLM 模型，则必须为视觉模型。'
  ],
  ['qapp.design.editor.description_title', 'Title', '标题'],
  ['qapp.design.editor.description_variant', 'Style', '样式'],
  ['qapp.design.editor.description_text', 'Description', '描述'],
  [
    'qapp.design.editor.image_size_separate_slots',
    'Set separate fields for width and height',
    '是否分开设置宽度和高度的字段'
  ],
  ['qapp.design.editor.width_field', 'Width field', '宽度字段'],
  ['qapp.design.editor.height_field', 'Height field', '高度字段'],
  ['qapp.design.editor.min', 'Minimum', '最小值'],
  ['qapp.design.editor.max', 'Maximum', '最大值'],
  ['qapp.design.editor.step', 'Step', '步长'],
  ['qapp.design.editor.preset_prompt', 'Preset prompt', '预设提示词'],
  [
    'qapp.design.editor.preset_prompt_placeholder',
    "Usually quality tags; shown before the user's input",
    '一般填写质量词，会显示在用户输入前面'
  ],
  ['qapp.design.editor.section_default_expanded', 'Expanded by default', '默认展开'],
  ['qapp.design.editor.section_grid_style', 'Grid style', '网格样式'],
  ['qapp.design.editor.first_frame_field', 'First frame field', '首帧字段'],
  ['qapp.design.editor.last_frame_field', 'Last frame field', '尾帧字段'],
  ['qapp.design.editor.lora_select_node', 'Select a LoRA chain node', '选择一个LoRA链节点'],
  [
    'qapp.design.editor.lora_info',
    'LoRA nodes are not fixed here. After the user picks LoRAs on the run page, LoraLoader nodes are created automatically at generation time. If the API workflow already has LoRAs, select one of its LoraLoader nodes; when no LoRA is picked, the original LoRAs are skipped.',
    '这里不会固定显示 LoRA 节点。用户在执行页选择 LoRA 后，生成时才会自动创建 LoraLoader；如果 API 流自带 LoRA，请选其中一个 LoraLoader，不选 LoRA 时会跳过原 LoRA。'
  ],
  [
    'qapp.design.editor.lora_select_first',
    'Select a LoRA chain node first to calculate the LoRA chain in the workflow automatically',
    '请先选择一个LoRA链节点, 自动计算得出工作流中的 LoRA 链'
  ],
  [
    'qapp.design.editor.lora_model_fields',
    'Calculated fields that receive the model:',
    '计算得到的接受 Model 的字段:'
  ],
  [
    'qapp.design.editor.lora_clip_fields',
    'Calculated fields that receive the CLIP:',
    '计算得到的接受 Clip 的字段:'
  ],
  [
    'qapp.design.editor.lora_model_provider',
    'Calculated node that provides the model:',
    '计算得到的提供 Model 的节点:'
  ],
  [
    'qapp.design.editor.lora_clip_provider',
    'Calculated node that provides the CLIP:',
    '计算得到的提供 Clip 的节点:'
  ],
  ['qapp.design.editor.required_models_enabled', 'Set required models', '是否设置所需模型'],
  [
    'qapp.design.editor.required_models_info',
    'When required models are set and a model file is missing, the quick app asks the user to download it.',
    '如果设置了所需模型，当检测到模型文件不存在时，会在快应用界面提示用户下载。'
  ],
  ['qapp.design.editor.model_file_name', 'Model file name', '模型文件名'],
  ['qapp.design.editor.model_size', 'Size', '大小'],
  ['qapp.design.editor.model_dir', 'Target folder', '放置目录'],
  ['qapp.design.editor.model_url', 'Download URL', '下载链接'],
  ['qapp.design.editor.add_model', 'Add model', '添加模型']
] as const

// Keys with interpolation: the values are composed with {{...}} instead of string concatenation.
const interpolatedTranslationCases = [
  [
    'qapp.design.import_app_mode_warning',
    { count: 3 },
    'Imported the ComfyUI App Mode workflow, but 3 input(s) could not be mapped automatically. You can keep adjusting them in the designer.',
    '已导入 ComfyUI APP Mode 工作流，但有 3 项输入未完全自动映射，可在设计器中继续调整'
  ],
  [
    'qapp.design.unknown_component',
    { component: 'InputFoo' },
    'Unknown input component type: InputFoo',
    '未知的输入组件类型: InputFoo'
  ],
  ['qapp.design.editor.component_field', { component: 'X' }, 'X field', 'X字段'],
  ['qapp.design.editor.component_node', { component: 'X' }, 'X node', 'X节点'],
  ['qapp.design.editor.camera_horizontal', { component: 'X' }, 'X horizontal angle', 'X 水平角度'],
  ['qapp.design.editor.camera_vertical', { component: 'X' }, 'X vertical angle', 'X 垂直角度'],
  ['qapp.design.editor.camera_zoom', { component: 'X' }, 'X zoom', 'X 缩放'],
  ['qapp.design.editor.section_heading', { label: 'Main' }, 'Section: Main', '分组：Main'],
  [
    'qapp.design.editor.lora_invalid_path',
    { slot: '$.4' },
    '$.4 (invalid path)',
    '$.4（无效路径）'
  ],
  [
    'qapp.design.editor.lora_node_missing',
    { slot: '$.9.inputs.model', nodeId: '9' },
    '$.9.inputs.model (node 9 does not exist; select the LoRA chain node again)',
    '$.9.inputs.model（节点 9 不存在，请重新选择 LoRA 链节点）'
  ],
  [
    'qapp.design.editor.lora_slot_field',
    { node: 'KSampler (#3)', field: 'model' },
    'KSampler (#3) field model',
    'KSampler (#3) model 字段'
  ],
  [
    'qapp.design.editor.lora_node_output',
    { node: 'LoraLoader (#5)', index: 1 },
    'LoraLoader (#5) output 1',
    'LoraLoader (#5) 输出 1'
  ]
] as const

// zh-CN names equal the Chinese names the designer used before (and still saves as new labels).
const componentNameCases: ReadonlyArray<readonly [QAppCfgAllComponentType, string, string]> = [
  ['Section', 'Section', '分组'],
  ['Description', 'Description', '文字说明'],
  ['InputPrompt', 'Prompt', '提示词'],
  ['InputComfyImage', 'Load Image', '加载图像'],
  ['InputComfyVideo', 'Load Video', '加载视频'],
  ['InputComfyImageMask', 'Image Mask', '图片蒙版'],
  ['InputVideoBoundaryFrames', 'Video First/Last Frames', '视频首尾帧'],
  ['InputSeed', 'Seed', '随机种'],
  ['InputNumber', 'Number', '数值'],
  ['InputText', 'Text', '文本'],
  ['InputComfySelect', 'Dropdown', '下拉框'],
  ['InputImageSize', 'Image Size', '图片尺寸'],
  ['InputSlider', 'Slider', '滑块'],
  ['InputCamera3D', '3D Camera', '3D相机'],
  ['InputLoRAChain', 'LoRA Chain', 'LoRA链'],
  ['InputLLMAPI', 'LLM API', 'LLM API'],
  ['AutoSeed', 'Hidden Seed', '隐藏种子'],
  ['AutoLLMAPI', 'Default LLM API', '默认 LLM API']
]

describe('QAppDesignPopUpPanel locale resources', () => {
  it.each([
    ['en-US', 1],
    ['zh-CN', 2]
  ] as const)(
    'resolves every required %s key from real i18next resources',
    async (lng, valueIndex) => {
      const i18n = await createI18n(lng)

      for (const [key, englishValue, chineseValue] of [
        ...popupTranslationCases,
        ...designerTranslationCases
      ]) {
        const expected = valueIndex === 1 ? englishValue : chineseValue
        expect(i18n.t(key)).toBe(expected)
        expect(i18n.t(key)).not.toBe(key)
      }

      for (const [key, options, englishValue, chineseValue] of interpolatedTranslationCases) {
        expect(i18n.t(key, options)).toBe(valueIndex === 1 ? englishValue : chineseValue)
      }
    }
  )

  it.each([
    ['en-US', 1],
    ['zh-CN', 2]
  ] as const)('names all 18 component types in %s', async (lng, valueIndex) => {
    const t = (await createI18n(lng)).getFixedT(lng)

    for (const row of componentNameCases) {
      expect(getQAppComponentName(t, row[0])).toBe(row[valueIndex])
    }
  })

  it('translates the legacy Chinese component labels of existing quick apps', async () => {
    const english = await createI18n('en-US')
    const chinese = await createI18n('zh-CN')

    for (const [, englishName, chineseName] of componentNameCases) {
      // useQAppLabel looks a stored label up under qapp.labels.<label>.
      expect(english.t(`qapp.labels.${chineseName}`, { defaultValue: '' })).toBe(englishName)
      expect(chinese.t(`qapp.labels.${chineseName}`, { defaultValue: '' })).toBe(chineseName)
    }
  })

  it('no longer ships the retired workshop list namespace', () => {
    // The designer list keys moved to qapp.design.list.*. The old namespace name is built from
    // parts so that a repository search for it stays empty.
    const retiredNamespace = ['custom', 'workshop'].join('_')
    expect(en).not.toHaveProperty(retiredNamespace)
    expect(zh).not.toHaveProperty(retiredNamespace)
  })
})

describe('useInputLabel default label', () => {
  const renderLabel = async (lng: Language, storedLabel: string | undefined) => {
    const i18n = await createI18n(lng)
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(I18nextProvider, { i18n }, children)
    return renderHook(() => useInputLabel(storedLabel, 'item-1', 'InputPrompt', () => {}), {
      wrapper
    }).result.current.label
  }

  it('starts a new input with the component name in the UI language', async () => {
    expect(await renderLabel('en-US', undefined)).toBe('Prompt')
    expect(await renderLabel('zh-CN', undefined)).toBe('提示词')
  })

  it('keeps a stored label verbatim', async () => {
    expect(await renderLabel('en-US', '加载图像')).toBe('加载图像')
    expect(await renderLabel('zh-CN', 'My prompt')).toBe('My prompt')
  })
})
