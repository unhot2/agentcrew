import type { Agent } from '../src/types.ts'
import { state } from './db.ts'

/** Vercel AI Gateway의 판단(decisions) API. OpenAI 호환 형식이다 */
const DECISIONS_URL = 'https://ai-gateway.vercel.sh/v1/decisions'
/** 판단 모델(Laya)의 문맥 한도가 8K 토큰이라 작업 설명은 이만큼만 넘긴다 */
const MAX_INPUT_CHARS = 6000
const TIMEOUT_MS = 15_000

export type RoutingCandidate = { agent: Agent; detail: string }

export type RoutingResult = {
  agent: Agent
  confidence: number
  /** 후보별 확률 (높은 순) */
  probabilities: { agent: Agent; probability: number }[]
}

/** 화면 설정의 키가 없으면 환경 변수의 키를 쓴다 */
function apiKey() {
  return state.settings.routing.apiKey || process.env.AI_GATEWAY_API_KEY || ''
}

/** 판단 모델로 담당자를 고를 수 있는 상태인지 */
export function routingActive() {
  const r = state.settings.routing
  return r.enabled && !!r.model.trim() && !!apiKey()
}

/** 판단 모델 이름 (기록용). convaiinnovations/laya-free → laya-free */
export function routingModelName() {
  return state.settings.routing.model.split('/').pop() || state.settings.routing.model
}

type ChoiceAnswer = {
  type: 'choice'
  name: string | null
  choice: string
  confidence?: number
  probabilities?: { value: string; probability: number }[]
}

type DecisionResponse = {
  answers?: Array<ChoiceAnswer | { type: string; name: string | null }>
  error?: { message?: string }
}

/** 판단 모델에 선택 질문 하나를 묻는다. 키나 모델을 주면 저장된 값 대신 그것으로 부른다 */
async function decideChoice(
  input: string,
  instructions: string,
  choices: { value: string; description: string }[],
  { key = apiKey(), model = state.settings.routing.model.trim() }: { key?: string; model?: string } = {},
): Promise<ChoiceAnswer> {
  if (!key) throw new Error('AI Gateway API 키가 없습니다.')
  const res = await fetch(DECISIONS_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      input,
      questions: [{ type: 'choice', name: 'answer', instructions, choices }],
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const data = (await res.json().catch(() => ({}))) as DecisionResponse
  if (!res.ok) throw new Error(data.error?.message ?? `응답 코드 ${res.status}`)
  const answer = data.answers?.find((a) => a.name === 'answer') ?? data.answers?.[0]
  if (!answer) throw new Error('판단 결과가 비어 있습니다.')
  if (answer.type === 'refusal') throw new Error('판단 모델이 답을 거절했습니다.')
  if (answer.type !== 'choice' || !('choice' in answer)) throw new Error('예상하지 못한 판단 결과 형식입니다.')
  return answer as ChoiceAnswer
}

/** 설정 화면의 연결 확인. 간단한 질문을 한 번 묻고 결과를 한 줄로 돌려준다 */
export async function testRouting(draft: { apiKey?: string; model?: string } = {}) {
  const model = draft.model?.trim() || state.settings.routing.model.trim()
  const answer = await decideChoice(
    '로그인 화면 버튼 색이 디자인 시안과 다릅니다. CSS를 고쳐 주세요.',
    '이 작업을 맡을 담당자를 고르세요.',
    [
      { value: 'frontend', description: '화면 개발 담당. React, CSS' },
      { value: 'backend', description: '서버 개발 담당. API, 데이터베이스' },
    ],
    { key: draft.apiKey?.trim() || apiKey(), model },
  )
  const confidence = answer.confidence ?? answer.probabilities?.find((p) => p.value === answer.choice)?.probability
  const pct = typeof confidence === 'number' ? ` (확신 ${Math.round(confidence * 100)}%)` : ''
  return `${model.split('/').pop()} 응답 확인: 시험 질문에 '${answer.choice}'를 골랐습니다${pct}.`
}

/**
 * 하위 작업을 맡을 에이전트를 판단 모델이 고른다.
 * 후보가 하나면 부르지 않고 그 에이전트를 돌려준다. 실패하면 이유를 담아 예외를 던진다
 */
export async function chooseAssignee(
  work: { title: string; description: string; parentTitle?: string },
  candidates: RoutingCandidate[],
): Promise<RoutingResult> {
  if (candidates.length === 0) throw new Error('맡길 수 있는 하위 에이전트가 없습니다.')
  if (candidates.length === 1) {
    const only = candidates[0].agent
    return { agent: only, confidence: 1, probabilities: [{ agent: only, probability: 1 }] }
  }

  const input = [
    work.parentTitle && `상위 작업: ${work.parentTitle}`,
    `맡길 작업: ${work.title}`,
    work.description && `작업 설명:\n${work.description}`,
  ]
    .filter(Boolean)
    .join('\n\n')
    .slice(0, MAX_INPUT_CHARS)

  const answer = await decideChoice(
    input,
    '이 작업을 가장 잘 해낼 담당 에이전트를 고르세요. 각 에이전트의 직책과 담당 분야가 작업 내용과 맞는지를 가장 중요하게 보고, 비슷하면 맡은 일이 적은 쪽을 고르세요.',
    candidates.map((c) => ({ value: c.agent.id, description: c.detail })),
  )

  const byId = new Map(candidates.map((c) => [c.agent.id, c.agent]))
  const agent = byId.get(String(answer.choice))
  if (!agent) throw new Error(`후보에 없는 담당자를 골랐습니다: ${answer.choice}`)
  const probabilities = (answer.probabilities ?? [])
    .map((p) => ({ agent: byId.get(String(p.value)), probability: Number(p.probability) || 0 }))
    .filter((p): p is { agent: Agent; probability: number } => !!p.agent)
    .sort((a, b) => b.probability - a.probability)
  const confidence =
    typeof answer.confidence === 'number' ? answer.confidence : (probabilities.find((p) => p.agent === agent)?.probability ?? 0)
  return { agent, confidence, probabilities }
}
