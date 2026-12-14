import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type {
  ActivityEntry,
  Agent,
  Approval,
  Artifact,
  Connector,
  Goal,
  Project,
  Routine,
  Settings,
  Skill,
  Task,
} from '../src/types.ts'

export type State = {
  agents: Agent[]
  tasks: Task[]
  projects: Project[]
  goals: Goal[]
  routines: Routine[]
  approvals: Approval[]
  activity: ActivityEntry[]
  artifacts: Artifact[]
  skills: Skill[]
  connectors: Connector[]
  settings: Settings
  /** 마지막으로 월간 예산을 확인·초기화한 연월 (YYYY-MM) */
  budgetMonth?: string
}

const DATA_FILE = resolve(process.env.AGENTCREW_DATA ?? 'data/agentcrew.json')
export const MAX_ACTIVITY = 1000
export const MAX_ARTIFACTS = 500
export const MAX_APPROVAL_HISTORY = 200
export const MAX_RUNS_PER_TASK = 20

export const DEFAULT_SETTINGS: Settings = {
  workspaceBase: 'C:\\Users\\unhot\\Desktop\\workspace',
  taskPrefix: 'AC',
  automationEnabled: true,
  enabledAdapters: [],
  routing: {
    enabled: false,
    model: 'typesafe-ai/jev',
    minConfidence: 0.5,
    apiKey: '',
  },
}

const TOGGLEABLE = ['hermes', 'lmstudio', 'ollama']

function load(): State {
  const raw = existsSync(DATA_FILE) ? (JSON.parse(readFileSync(DATA_FILE, 'utf8')) as Partial<State>) : {}
  // 켜짐 설정이 생기기 전 데이터라면, 이미 에이전트가 쓰고 있는 어댑터는 켜 둔 것으로 본다
  const enabledAdapters =
    raw.settings?.enabledAdapters ??
    TOGGLEABLE.filter((t) => (raw.agents ?? []).some((a) => a.adapter.type === t)) as Settings['enabledAdapters']
  return {
    agents: raw.agents ?? [],
    tasks: raw.tasks ?? [],
    projects: raw.projects ?? [],
    goals: raw.goals ?? [],
    routines: raw.routines ?? [],
    approvals: raw.approvals ?? [],
    activity: raw.activity ?? [],
    artifacts: raw.artifacts ?? [],
    skills: raw.skills ?? [],
    connectors: raw.connectors ?? [],
    budgetMonth: raw.budgetMonth,
    settings: {
      ...DEFAULT_SETTINGS,
      ...raw.settings,
      enabledAdapters,
      routing: { ...DEFAULT_SETTINGS.routing, ...raw.settings?.routing },
    },
  }
}

export const state: State = load()

export function monthKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

// 서버가 실행 도중 꺼졌다면 그때 실행 중이던 기록은 끝난 것으로 정리한다
let recovered = false
for (const task of state.tasks) {
  for (const run of task.runs) {
    if (run.status !== 'running') continue
    run.status = 'failed'
    run.events.push({ kind: 'error', text: '서버가 재시작되어 실행이 중단됐습니다.' })
    recovered = true
  }
}
for (const agent of state.agents) {
  if (agent.status === 'running') {
    agent.status = 'idle'
    recovered = true
  }
  if (agent.status !== 'paused' && agent.monthlyBudget > 0 && agent.spentThisMonth >= agent.monthlyBudget) {
    if (agent.status !== 'over-budget') {
      agent.status = 'over-budget'
      recovered = true
    }
  }
}

const changeListeners = new Set<() => void>()

/** 데이터가 바뀌어 저장될 때마다 알림을 받는다 (화면 동기화용) */
export function onChange(listener: () => void) {
  changeListeners.add(listener)
  return () => {
    changeListeners.delete(listener)
  }
}

let timer: ReturnType<typeof setTimeout> | null = null

/** 변경 후 호출한다. 실행 로그처럼 잦은 변경은 묶어서 한 번에 쓴다 */
export function persist() {
  if (timer) return
  timer = setTimeout(flush, 200)
}

export function flush() {
  if (timer) clearTimeout(timer)
  timer = null
  mkdirSync(dirname(DATA_FILE), { recursive: true })
  // 쓰는 도중 꺼져도 파일이 깨지지 않게 임시 파일에 쓴 뒤 바꿔치기한다
  const tmp = `${DATA_FILE}.tmp`
  writeFileSync(tmp, JSON.stringify(state, null, 2))
  renameSync(tmp, DATA_FILE)
  for (const l of changeListeners) l()
}

if (recovered) flush()

/** 월이 바뀌면 이번 달 사용 금액을 0으로 초기화하고 예산 초과 상태를 해제한다 */
export function resetMonthlyBudgetIfNeeded(now = new Date()) {
  const current = monthKey(now)
  if (!state.budgetMonth) {
    state.budgetMonth = current
    persist()
    return false
  }
  if (state.budgetMonth === current) return false
  state.budgetMonth = current
  for (const agent of state.agents) {
    agent.spentThisMonth = 0
    if (agent.status === 'over-budget') agent.status = 'idle'
  }
  log('system', `${current}월이 되어 모든 에이전트의 월간 사용량을 초기화했습니다.`)
  return true
}

/** 처리 완료된 승인 기록이 한도를 넘지 않도록 오래된 것부터 정리한다 (pending은 모두 유지) */
export function trimApprovals() {
  const pending = state.approvals.filter((a) => a.status === 'pending')
  const decided = state.approvals.filter((a) => a.status !== 'pending').slice(0, MAX_APPROVAL_HISTORY)
  if (pending.length + decided.length < state.approvals.length) {
    state.approvals = [...pending, ...decided].sort((a, b) => b.requestedAt.localeCompare(a.requestedAt))
  }
}

/** 활동 기록을 남긴다. 오래된 것부터 지워 최대 개수를 유지한다 */
export function log(type: string, message: string, refs: Omit<ActivityEntry, 'id' | 'at' | 'type' | 'message'> = {}) {
  state.activity.unshift({ id: randomUUID(), at: new Date().toISOString(), type, message, ...refs })
  if (state.activity.length > MAX_ACTIVITY) state.activity.length = MAX_ACTIVITY
  persist()
}

export function isEmpty() {
  return state.agents.length === 0 && state.tasks.length === 0 && state.projects.length === 0
}

export function dataFilePath() {
  return DATA_FILE
}
