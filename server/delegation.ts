import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import type { Agent, Task, TaskPriority } from '../src/types.ts'
import { bracketTaskKeys, taskKey } from '../src/taskStore.ts'
import { log, persist, state } from './db.ts'
import { notify } from './notify.ts'
import { chooseAssignee, routingActive, routingModelName } from './routing.ts'

/** 에이전트 도구(MCP 서버)가 부를 서버 주소. 서버가 뜰 때 정한다 */
let apiUrl = 'http://127.0.0.1:5180'

export function setApiUrl(url: string) {
  apiUrl = url
}

type Grant = { runId: string; agentId: string; taskId: string; canDelegate: boolean }

/** 실행 중에만 유효한 토큰. 에이전트는 이 토큰으로 승인을 요청하고, 팀이 있으면 자기 팀에만 일을 맡길 수 있다 */
const grants = new Map<string, Grant>()

export function issueGrant(grant: Grant) {
  const token = randomUUID()
  grants.set(token, grant)
  return { token, apiUrl, tools: toolsFor(grant).map((t) => t.function.name) }
}

/** 이 실행에서 쓸 수 있는 도구. 승인 요청은 누구나, 위임 도구는 위임할 수 있을 때만 */
function toolsFor(grant: Grant) {
  return grant.canDelegate ? [...delegationTools(), APPROVAL_TOOL] : [APPROVAL_TOOL]
}

export function agentTools(token: string) {
  const grant = grants.get(token)
  return grant ? toolsFor(grant) : []
}

export function revokeGrant(token: string) {
  grants.delete(token)
}

/** 에이전트 아래에 있는 모든 에이전트 (직속 + 그 아래) */
export function descendantsOf(agentId: string): Agent[] {
  const out: Agent[] = []
  const queue = [agentId]
  while (queue.length) {
    const id = queue.shift()!
    for (const a of state.agents) {
      if (a.reportsTo === id && !out.includes(a)) {
        out.push(a)
        queue.push(a.id)
      }
    }
  }
  return out
}

export function hasTeam(agentId: string) {
  return state.agents.some((a) => a.reportsTo === agentId)
}

/**
 * 에이전트에게 주는 위임 도구 (OpenAI 함수 호출 형식, MCP 서버도 이 정의를 그대로 쓴다).
 * 판단 모델이 켜져 있으면 담당자는 판단 모델이 고르고, assignee_id는 확신이 낮을 때 쓰는 추천으로만 받는다
 */
function delegationTools() {
  const routed = routingActive()
  return [
    {
      type: 'function' as const,
      function: {
        name: 'list_team',
        description: '나에게 보고하는 하위 에이전트 목록과 역할, 지금 맡은 일의 수를 본다.',
        parameters: { type: 'object', properties: {} },
      },
    },
    {
      type: 'function' as const,
      function: {
        name: 'create_task',
        description: routed
          ? '하위 작업을 만들어 맡긴다. 담당 에이전트는 판단 모델이 작업 내용과 팀원 역할을 보고 고른다. 지금 작업의 하위 작업으로 만들어지고, 담당 에이전트가 자기 차례에 실행한다.'
          : '하위 에이전트에게 작업을 맡긴다. 지금 작업의 하위 작업으로 만들어지고, 담당 에이전트가 자기 차례에 실행한다.',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '작업 제목' },
            description: { type: 'string', description: '무엇을 어떻게 할지, 완료 기준까지 자세히' },
            assignee_id: {
              type: 'string',
              description: routed
                ? '(선택) 추천 담당자 id. 판단 모델의 확신이 낮거나 판단에 실패했을 때 이 에이전트에게 맡긴다'
                : 'list_team으로 확인한 하위 에이전트 id',
            },
            priority: { type: 'string', enum: ['urgent', 'high', 'medium', 'low'] },
          },
          required: routed ? ['title', 'description'] : ['title', 'description', 'assignee_id'],
        },
      },
    },
    {
      type: 'function' as const,
      function: {
        name: 'list_subtasks',
        description: '지금 작업에서 맡긴 하위 작업들의 상태와 마지막 실행 결과를 본다.',
        parameters: { type: 'object', properties: {} },
      },
    },
  ]
}

/** 사람의 확인이 필요할 때 승인 메뉴에 요청을 올리는 도구. 위임과 상관없이 모든 에이전트가 쓴다 */
const APPROVAL_TOOL = {
  type: 'function' as const,
  function: {
    name: 'request_approval',
    description:
      '사람의 확인이나 결정이 필요할 때 승인 메뉴에 승인 요청을 올린다. 승인되면 이 작업이 다시 실행되어 이어서 진행한다.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '무엇을 승인받는지 한 줄로 (예: 메인 화면 디자인 초안)' },
        details: {
          type: 'string',
          description: '확인할 내용, 결과물 파일 위치, 고를 선택지, 승인되면 다음에 할 일을 자세히',
        },
      },
      required: ['title', 'details'],
    },
  },
}

export const AGENT_TOOL_NAMES = [...delegationTools(), APPROVAL_TOOL].map((t) => t.function.name)

const PRIORITIES = new Set<TaskPriority>(['urgent', 'high', 'medium', 'low'])

function openCount(agentId: string) {
  return state.tasks.filter(
    (t) => t.assigneeId === agentId && (t.status === 'todo' || t.status === 'in_progress' || t.status === 'in_review'),
  ).length
}

export function lastResult(task: Task, max = 600) {
  const events = task.runs[task.runs.length - 1]?.events ?? []
  const result = [...events].reverse().find((e) => e.kind === 'result')
  if (result && result.kind === 'result' && result.text.trim()) return result.text.slice(0, max)
  // Codex 등 result.text가 비어 있는 어댑터는 assistant text 이벤트를 합쳐서 쓴다
  const text = events
    .filter((e): e is Extract<typeof e, { kind: 'text' }> => e.kind === 'text')
    .map((e) => e.text)
    .join('\n\n')
    .trim()
  return text.slice(0, max)
}

/** 에이전트 도구 실행. 토큰으로 누가 어떤 작업에서 부르는지 확인한다 */
export async function callAgentTool(
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; isError: boolean }> {
  const grant = grants.get(token)
  if (!grant) return { text: '이 실행의 권한이 끝났습니다.', isError: true }
  const agent = state.agents.find((a) => a.id === grant.agentId)
  const parent = state.tasks.find((t) => t.id === grant.taskId)
  if (!agent || !parent) return { text: '에이전트나 작업을 찾을 수 없습니다.', isError: true }

  if (name === 'request_approval') {
    const title = String(args.title ?? '').trim()
    const details = String(args.details ?? '').trim()
    if (!title) return { text: '무엇을 승인받는지 title에 적으세요.', isError: true }
    // 같은 작업에 기다리는 요청이 있으면 새로 만들지 않고 내용을 바꾼다
    const existing = state.approvals.find((a) => a.taskId === parent.id && a.status === 'pending')
    if (existing) Object.assign(existing, { reason: title, details, source: 'agent', requestedAt: new Date().toISOString() })
    else {
      state.approvals.unshift({
        id: randomUUID(),
        taskId: parent.id,
        agentId: agent.id,
        reason: title,
        details,
        source: 'agent',
        status: 'pending',
        requestedAt: new Date().toISOString(),
        decidedAt: null,
      })
    }
    log('approval', `${agent.name}가 ${taskKey(parent)}에서 승인을 요청했습니다: ${title}`, { taskId: parent.id, agentId: agent.id })
    notify('approval.requested', `${agent.name}: ${taskKey(parent)} ${title} 승인 요청`, { taskId: parent.id })
    persist()
    return {
      text: '승인 메뉴에 요청을 올렸습니다. 승인 전에 해야 할 일은 더 하지 말고, 지금까지 한 일을 요약하고 끝내세요. 승인되면 이 작업이 다시 실행됩니다.',
      isError: false,
    }
  }

  if (!grant.canDelegate) return { text: `이 실행에서는 쓸 수 없는 도구입니다: ${name}`, isError: true }
  const team = descendantsOf(agent.id)

  /** 팀원 한 명을 설명하는 글. list_team과 판단 모델의 선택지 설명에 같이 쓴다 */
  const describe = (a: Agent) => {
    const boss = a.reportsTo === agent.id ? '직속' : `${state.agents.find((x) => x.id === a.reportsTo)?.name ?? ''} 아래`
    const auto = a.heartbeatEnabled ? '자동 실행 켜짐' : '자동 실행 꺼짐(사람이 실행해야 함)'
    return `${a.name} (${a.title || '직책 없음'}, ${boss}) | ${a.description || '설명 없음'} | 맡은 일 ${openCount(a.id)}개 | ${auto}`
  }

  if (name === 'list_team') {
    if (team.length === 0) return { text: '하위 에이전트가 없습니다.', isError: false }
    const lines = team.map((a) => `- id: ${a.id} | ${describe(a)}`)
    return { text: lines.join('\n'), isError: false }
  }

  if (name === 'create_task') {
    // 에이전트가 제목 앞에 붙이는 상위 작업 번호는 [AC-10]처럼 묶는다
    const title = bracketTaskKeys(String(args.title ?? '').trim())
    const description = String(args.description ?? '').trim()
    const suggestedId = String(args.assignee_id ?? '').trim()
    const suggested = team.find((a) => a.id === suggestedId)
    if (!title) return { text: '제목이 필요합니다.', isError: true }
    if (suggestedId && !suggested) return { text: '하위 에이전트에게만 맡길 수 있습니다. list_team으로 id를 확인하세요.', isError: true }

    // 판단 모델이 켜져 있으면 담당자를 판단 모델이 고른다.
    // 확신이 낮거나 실패하면 위임한 에이전트의 추천을 쓰고, 추천도 없으면 추천을 넣어 다시 부르게 한다
    let assignee = suggested
    let routingNote = ''
    if (routingActive()) {
      const model = routingModelName()
      const min = state.settings.routing.minConfidence
      try {
        const routed = await chooseAssignee(
          { title, description, parentTitle: parent.title },
          team.map((a) => ({ agent: a, detail: describe(a) })),
        )
        const pct = (n: number) => `${Math.round(n * 100)}%`
        if (routed.confidence >= min) {
          assignee = routed.agent
          routingNote = `${model}가 ${routed.agent.name}을(를) 골랐습니다 (확신 ${pct(routed.confidence)})`
        } else if (suggested) {
          routingNote = `${model}의 확신이 낮아(${routed.agent.name} ${pct(routed.confidence)}) 추천한 ${suggested.name}에게 맡겼습니다`
        } else {
          const top = routed.probabilities
            .slice(0, 3)
            .map((p) => `${p.agent.name}(id: ${p.agent.id}) ${pct(p.probability)}`)
            .join(', ')
          return {
            text: `판단 모델(${model})의 확신이 낮아 담당자를 정하지 못했습니다 (${top || `${routed.agent.name} ${pct(routed.confidence)}`}). list_team을 보고 assignee_id를 넣어 다시 맡기세요.`,
            isError: true,
          }
        }
      } catch (err) {
        const reason = (err as Error).message
        log('task', `${agent.name}의 위임에서 판단 모델(${model}) 호출이 실패했습니다: ${reason}`, { taskId: parent.id, agentId: agent.id })
        if (!suggested) {
          return { text: `판단 모델(${model}) 호출이 실패했습니다: ${reason}. list_team을 보고 assignee_id를 넣어 다시 맡기세요.`, isError: true }
        }
        routingNote = `${model} 호출이 실패해 추천한 ${suggested.name}에게 맡겼습니다`
      }
    }
    if (!assignee) return { text: '하위 에이전트에게만 맡길 수 있습니다. list_team으로 id를 확인하세요.', isError: true }
    const priority = PRIORITIES.has(args.priority as TaskPriority) ? (args.priority as TaskPriority) : parent.priority
    const now = new Date().toISOString()
    const task: Task = {
      id: randomUUID(),
      number: Math.max(0, ...state.tasks.map((t) => t.number)) + 1,
      title,
      description,
      status: 'todo',
      priority,
      assigneeId: assignee.id,
      projectId: parent.projectId ?? null,
      parentTaskId: parent.id,
      createdAt: now,
      updatedAt: now,
      runs: [],
    }
    state.tasks.unshift(task)
    // 담당 에이전트가 다음 하트비트를 기다리지 않고 곧 일을 시작하게 한다
    if (assignee.heartbeatEnabled) assignee.lastHeartbeatAt = undefined
    const note = routingNote ? ` (${routingNote})` : ''
    log('task', `${agent.name}가 ${taskKey(parent)}에서 ${assignee.name}에게 ${taskKey(task)} ${title}을 맡겼습니다.${note}`, {
      taskId: task.id,
      agentId: assignee.id,
    })
    notify('task.delegated', `${agent.name} → ${assignee.name}: ${taskKey(task)} ${title}`, { taskId: task.id })
    persist()
    const when = assignee.heartbeatEnabled ? '곧 실행됩니다' : '자동 실행이 꺼져 있어 사람이 실행해야 합니다'
    return { text: `${taskKey(task)}을 ${assignee.name}에게 맡겼습니다 (${when}).${note} id: ${task.id}`, isError: false }
  }

  if (name === 'list_subtasks') {
    const children = state.tasks.filter((t) => t.parentTaskId === parent.id)
    if (children.length === 0) return { text: '아직 맡긴 하위 작업이 없습니다.', isError: false }
    const lines = children.map((t) => {
      const who = state.agents.find((a) => a.id === t.assigneeId)?.name ?? '담당 없음'
      const result = lastResult(t)
      return `- ${taskKey(t)} ${t.title} | ${who} | 상태: ${t.status}${result ? `\n  마지막 결과: ${result}` : ''}`
    })
    return { text: lines.join('\n'), isError: false }
  }

  return { text: `알 수 없는 도구: ${name}`, isError: true }
}

const MCP_SERVER = fileURLToPath(new URL('./mcp-agentcrew.mjs', import.meta.url))

/** Claude Code, Codex에 붙일 MCP 서버 실행 정보 */
export function mcpServerSpec(d: { token: string; apiUrl: string }) {
  return {
    command: process.execPath,
    args: [MCP_SERVER],
    env: { AGENTCREW_URL: d.apiUrl, AGENTCREW_TOKEN: d.token },
  }
}

/** 하위 에이전트가 있는 에이전트에게 덧붙이는 안내. 소규모 작업은 직접 처리하고 필요한 경우만 위임하게 한다 */
export function delegationGuide() {
  if (routingActive()) {
    return `## 팀에 일 맡기기
당신에게는 하위 에이전트가 있습니다. 필요할 때 agentcrew 도구를 쓸 수 있습니다.
- list_team: 하위 에이전트와 역할을 확인합니다.
- create_task: 하위 작업을 만들어 맡깁니다. 제목과 자세한 설명(완료 기준 포함)을 넣으면 담당자는 판단 모델이 팀원의 역할을 보고 고릅니다. assignee_id에 추천 담당자를 넣어 두면 판단 모델의 확신이 낮을 때 그 에이전트에게 맡깁니다.
- list_subtasks: 이 작업에서 맡긴 일의 진행 상황과 결과를 봅니다.

위임 기준 (중요):
- 소규모 작업이거나 한 사람이 몇 단계 안에 끝낼 수 있는 일은 위임하지 말고 직접 처리하세요.
- 서로 다른 전문 분야를 병렬로 처리해야 하거나 독립적인 큰 단위로 나눌 필요가 있을 때만 create_task로 위임하세요. 작은 일을 잘게 쪼개거나 불필요하게 여러 단계로 넘기지 마세요.
- 일을 맡겼으면 기다리지 말고, 누구에게 무엇을 맡겼는지 요약하고 끝내세요.`
  }
  return `## 팀에 일 맡기기
당신에게는 하위 에이전트가 있습니다. 필요할 때 agentcrew 도구를 쓸 수 있습니다.
- list_team: 하위 에이전트와 역할을 확인합니다.
- create_task: 하위 에이전트에게 일을 맡깁니다. 제목, 자세한 설명(완료 기준 포함), 담당 id를 넣습니다.
- list_subtasks: 이 작업에서 맡긴 일의 진행 상황과 결과를 봅니다.

위임 기준 (중요):
- 소규모 작업이거나 한 사람이 몇 단계 안에 끝낼 수 있는 일은 위임하지 말고 직접 처리하세요.
- 서로 다른 전문 분야를 병렬로 처리해야 하거나 독립적인 큰 단위로 나눌 필요가 있을 때만 list_team으로 팀을 확인해 create_task로 위임하세요. 작은 일을 잘게 쪼개거나 불필요하게 여러 단계로 넘기지 마세요.
- 일을 맡겼으면 기다리지 말고, 누구에게 무엇을 맡겼는지 요약하고 끝내세요.`
}

/** 팀이 있지만 작업에서 위임을 막았을 때 덧붙이는 안내 */
export const NO_DELEGATION_GUIDE = `## 직접 처리하기
이 작업은 위임이 금지되어 있습니다. 하위 에이전트에게 맡기지 말고 직접 처리하세요.`

/** 승인 요청 도구를 쓸 수 있는 에이전트에게 덧붙이는 안내 */
export const APPROVAL_GUIDE = `## 승인 받기
사람의 확인이나 결정이 필요하면 agentcrew 도구의 request_approval로 승인 메뉴에 요청을 올리세요.
- title에는 무엇을 승인받는지 한 줄로, details에는 확인할 내용, 결과물 파일 위치, 고를 선택지, 승인되면 다음에 할 일을 적습니다.
- 요청을 올렸으면 승인 전에 하면 안 되는 일은 하지 말고, 지금까지 한 일을 요약하고 끝내세요.
- 승인되면 이 작업이 다시 실행되고, 승인 결과와 사람의 코멘트를 받아 이어서 진행합니다.
- 결과 글에 "승인해 주세요"라고 적기만 하면 사람에게 전달되지 않습니다. 반드시 request_approval을 쓰세요.`
