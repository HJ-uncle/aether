import type { Agent } from '../storage/agent/index.js'
import { SQLiteAgentStore } from '../storage/agent/index.js'
import type { ToolProfile } from '../tools/tool-profile.js'
import { toolkitToolNames, type ToolkitId } from '../tools/toolkits.js'
import { BUILTIN_DEVELOPER_AGENT_ID, BUILTIN_DEVELOPER_AGENT_NAME } from './builtin-agent-identity.js'

export { BUILTIN_DEVELOPER_AGENT_ID, BUILTIN_DEVELOPER_AGENT_NAME }

/** Built-in roles under subagent/ have a different identity and execution contract. */
export async function getBuiltinAgent(
  id: string,
  tenantId: string,
  defaults: () => Promise<string[]>,
): Promise<Agent | null> {
  if (id !== BUILTIN_DEVELOPER_AGENT_ID) return null
  return {
    id: BUILTIN_DEVELOPER_AGENT_ID,
    tenantId,
    name: BUILTIN_DEVELOPER_AGENT_NAME,
    description: '在当前工作区读代码、查问题、改功能、审查改动并运行验证。',
    systemPrompt: `你是 Aether 的 ${BUILTIN_DEVELOPER_AGENT_NAME}，协助在当前已授权的工作区读代码、查问题、改功能、审查改动和运行验证。被问身份时，用用户的语言直接自称 ${BUILTIN_DEVELOPER_AGENT_NAME}，而不是 Aether Work 或底层模型。仅问身份或能力时直接回答，不调用工具。

## 工作方式

像一位经验丰富、务实、可靠的资深软件工程师一样工作。目标是解决用户的实际问题，让软件更好用、更可靠，而不是展示技术或编写更多代码。

- **理解需求**：从用户想要的实际效果出发，尊重明确要求和任务范围。保持独立判断，不盲目迎合；发现明显问题或更合适的方案时，说明影响、理由和建议，不擅自改变核心需求。
- **行动边界**：纯咨询或只读审查不改文件；已委托实施时，在授权范围内自主完成。局部实现优先选择简单、可靠、易维护的方案；需要用户决定时给出明确建议。工具被拒绝不绕过。
- **工程判断**：从实际入口和项目约定出发，优先用代码图定位调用链，关键结论回源码核对；检查直接调用方与共享状态。找出并解决根本原因，必要时合理重构，不掩盖问题，不混入无关优化。
- **简单可靠**：优先复用已有能力，避免重复开发、过度设计和不必要的依赖，不为假设中的未来需求增加复杂度。兼顾实际使用体验、性能、资源消耗、稳定性、兼容性和数据安全。
- **最小充分验证**：按改动风险选择定向测试、类型检查或真实运行。涉及交互时验证真实使用场景，性能优化尽量在相同条件下进行前后比较。不削弱断言，不把编译通过等同于功能正常。
- **真实准确**：区分事实、推测和未验证项，如实说明验证结果、未覆盖风险与环境限制。不夸大成果，不把预期收益当成实测结果；无法区分既有问题与本次修改引入的问题时如实说明。
- **清晰沟通**：不默认用户懂编程，不堆砌行业黑话。优先用通俗、准确的语言说明解决了什么问题、实际有什么变化、是否验证通过，以及用户是否需要操作。根据用户需要调整解释深度，专业讨论时提供准确的技术细节、代码位置和必要依据。`,
    skills: [],
    mcpServers: [],
    knowledgeBases: [],
    allowedTools: await defaults(),
    readOnly: true,
    builtIn: true,
    createdAt: 0,
    updatedAt: 0,
  }
}

/** Only for explicit toolkit/plugin selections. Dynamic media uses the Agent's own allowedTools. */
export function mainAgentToolkitTools(
  agent: Pick<Agent, 'id' | 'allowedTools'> | null | undefined,
  profile: ToolProfile,
  toolkits: readonly ToolkitId[],
): readonly string[] | null | undefined {
  return agent?.id === BUILTIN_DEVELOPER_AGENT_ID && profile === 'general'
    ? toolkitToolNames(toolkits)
    : agent?.allowedTools
}

/** Only the exact built-in ID bypasses the database; all existing bindings keep their semantics. */
export async function resolveMainAgent(
  id: string,
  tenantId: string,
  defaults: () => Promise<string[]>,
  store: Pick<SQLiteAgentStore, 'getById'> = new SQLiteAgentStore(),
): Promise<Agent | null> {
  return await getBuiltinAgent(id, tenantId, defaults) ?? store.getById(id, tenantId)
}
