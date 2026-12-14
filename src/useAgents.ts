import { useEffect, useRef, useState } from 'react'
import { api, type ServerState } from './api'
import { askConfirm } from './components/ConfirmDialog'
import { createAgent } from './store'
import type { Agent } from './types'

type SetList = (kind: 'agents', update: (list: Agent[]) => Agent[]) => void

/** 키 순서와 상관없이 같은 값이면 같은 문자열이 되게 한다 (서버가 돌려준 객체는 키 순서가 다르다) */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** 서버가 관리하는 값(사용 금액, 실행 상태, 하트비트 시각)은 편집 여부 비교에서 뺀다 */
function editable(agent: Agent | null) {
  if (!agent) return 'null'
  const { spentThisMonth: _spent, lastHeartbeatAt: _beat, ...rest } = agent
  return stableStringify({ ...rest, status: agent.status === 'running' || agent.status === 'over-budget' ? 'idle' : agent.status })
}

/** 에이전트 목록과 에이전트 화면의 편집 상태. 저장 버튼을 눌러야 서버에 저장한다 */
export function useAgents(agents: Agent[], setList: SetList, settings: ServerState['settings']) {
  const [selectedId, setSelectedId] = useState<string | null>(() => agents[0]?.id ?? null)
  const [draft, setDraft] = useState<Agent | null>(() => agents[0] ?? null)

  const saved = agents.find((a) => a.id === selectedId) ?? null
  const prevSavedRef = useRef<Agent | null>(saved)
  // 새로 추가했지만 아직 저장 안 한 에이전트도 변경 사항으로 본다
  const dirty = draft !== null && editable(draft) !== editable(saved)

  // 서버나 다른 화면(스킬 삭제, 예산 초기화 등)에서 바뀐 내용을 편집 중인 초안에 반영한다
  useEffect(() => {
    const prevSaved = prevSavedRef.current
    prevSavedRef.current = saved
    if (!saved) return
    const agentIds = new Set(agents.map((a) => a.id))
    setDraft((d) => {
      if (!d || d.id !== saved.id) return d
      // 저장하지 않은 편집이 없었다면 최신 서버 상태로 그대로 맞춘다
      if (prevSaved && prevSaved.id === saved.id && editable(d) === editable(prevSaved)) return saved
      return {
        ...d,
        spentThisMonth: saved.spentThisMonth,
        lastHeartbeatAt: saved.lastHeartbeatAt,
        reportsTo: d.reportsTo && !agentIds.has(d.reportsTo) ? saved.reportsTo : d.reportsTo,
        status:
          saved.status === 'running' || saved.status === 'over-budget' || d.status === 'running' || d.status === 'over-budget'
            ? saved.status
            : d.status,
      }
    })
  }, [saved, agents])

  const confirmDiscard = async () => !dirty || askConfirm('저장하지 않은 변경 사항을 버릴까요?', { confirmLabel: '버리기' })

  const select = async (id: string) => {
    if (id === selectedId || !(await confirmDiscard())) return
    setSelectedId(id)
    setDraft(agents.find((a) => a.id === id) ?? null)
  }

  const add = async () => {
    if (!(await confirmDiscard())) return
    const agent = createAgent(settings.workspaceBase)
    setSelectedId(agent.id)
    setDraft(agent)
  }

  const save = () => {
    if (!draft) return
    api.save('agents', draft)
    setList('agents', (list) =>
      list.some((a) => a.id === draft.id) ? list.map((a) => (a.id === draft.id ? draft : a)) : [...list, draft],
    )
  }

  const cancel = () => {
    if (saved) setDraft(saved)
    else {
      setSelectedId(agents[0]?.id ?? null)
      setDraft(agents[0] ?? null)
    }
  }

  const remove = async () => {
    if (!draft || !(await askConfirm(`'${draft.name}' 에이전트를 삭제할까요? 하위 에이전트는 상위로 올라갑니다.`))) return
    const next = agents
      .filter((a) => a.id !== draft.id)
      .map((a) => (a.reportsTo === draft.id ? { ...a, reportsTo: draft.reportsTo } : a))
    setList('agents', () => next)
    // 저장 전인 새 에이전트는 서버에 없으므로 지울 것도 없다
    if (agents.some((a) => a.id === draft.id)) api.remove('agents', draft.id)
    setSelectedId(next[0]?.id ?? null)
    setDraft(next[0] ?? null)
  }

  // 목록에는 편집 중인 내용을 바로 반영해서 보여준다
  const listAgents = draft
    ? agents.some((a) => a.id === draft.id)
      ? agents.map((a) => (a.id === draft.id ? draft : a))
      : [...agents, draft]
    : agents

  return {
    agents,
    listAgents,
    selectedId,
    draft,
    setDraft,
    dirty,
    confirmDiscard,
    select,
    add,
    save,
    cancel,
    remove,
  }
}
