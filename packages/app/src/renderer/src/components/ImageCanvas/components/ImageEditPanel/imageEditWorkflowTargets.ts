/** Text keys of the image_edit.panel locale block that a workflow target can name. */
export type ImageEditWorkflowTextKey =
  | 'image_edit.panel.multi_angle_title'
  | 'image_edit.panel.multi_angle_desc'
  | 'image_edit.panel.multi_angle_launch'
  | 'image_edit.panel.image_template_caption'
  | 'image_edit.panel.image_to_video_title'
  | 'image_edit.panel.image_to_video_desc'
  | 'image_edit.panel.image_to_video_launch'
  | 'image_edit.panel.video_template_caption'

/**
 * A quick app the image edit panels open in the Quick App designer. `key` is the quick app
 * identifier (never translated); the other fields are translation keys the panels resolve with t().
 * A workflow whose template cannot be loaded shows image_edit.panel.unavailable with its title.
 */
export type ImageEditWorkflowTarget = {
  key: string
  titleKey: ImageEditWorkflowTextKey
  descriptionKey: ImageEditWorkflowTextKey
  entryLabelKey: ImageEditWorkflowTextKey
  launchLabelKey: ImageEditWorkflowTextKey
}

export const canLaunchImageEditWorkflow = (workflow: ImageEditWorkflowTarget) =>
  workflow.key.trim().length > 0

// Module-level constants: useImageEditWorkflowAvailability re-checks whenever it gets a new object.
export const IMAGE_PERSPECTIVE_WORKFLOW: ImageEditWorkflowTarget = {
  key: 'Qwen_多角度相机',
  titleKey: 'image_edit.panel.multi_angle_title',
  descriptionKey: 'image_edit.panel.multi_angle_desc',
  entryLabelKey: 'image_edit.panel.image_template_caption',
  launchLabelKey: 'image_edit.panel.multi_angle_launch'
}

export const VIDEO_PERSPECTIVE_WORKFLOW: ImageEditWorkflowTarget = {
  key: 'Wan2_2_I2V',
  titleKey: 'image_edit.panel.image_to_video_title',
  descriptionKey: 'image_edit.panel.image_to_video_desc',
  entryLabelKey: 'image_edit.panel.video_template_caption',
  launchLabelKey: 'image_edit.panel.image_to_video_launch'
}
