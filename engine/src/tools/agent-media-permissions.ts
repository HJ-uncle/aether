/** Configuration metadata only. A connection-bound implementation is supplied separately by /chat. */
export const AGENT_MEDIA_PERMISSIONS = [
  { name: 'generate_image', displayName: '生成或编辑图片' },
  { name: 'generate_video', displayName: '生成视频' },
  { name: 'generate_audio', displayName: '生成配音' },
  { name: 'transcribe_audio', displayName: '转写音频' },
  { name: 'generate_music', displayName: '生成音乐' },
  { name: 'media_job_status', displayName: '查询媒体生成任务' },
] as const

export type AgentMediaToolName = (typeof AGENT_MEDIA_PERMISSIONS)[number]['name']
export const AGENT_MEDIA_TOOL_NAMES: readonly string[] = AGENT_MEDIA_PERMISSIONS.map(item => item.name)

export function isAgentMediaToolName(name: string): name is AgentMediaToolName {
  return AGENT_MEDIA_TOOL_NAMES.includes(name)
}
