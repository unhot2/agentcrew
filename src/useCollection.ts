import { useRef } from 'react'
import { api, type EditableKind, type ServerState } from './api'

type SetList = <K extends EditableKind>(kind: K, update: (list: ServerState[K]) => ServerState[K]) => void

/** 목록 하나를 화면에서 바로 고치고 서버에 저장하는 공통 동작 */
export function useCollection<K extends EditableKind>(kind: K, list: ServerState[K], setList: SetList) {
  type Item = ServerState[K][number]
  // 같은 렌더링 틱에서 patch를 연속 호출해도 앞선 변경을 덮어쓰지 않도록 최신 목록을 동기 참조로 유지한다
  const latest = useRef(list)
  latest.current = list

  const add = (item: Item, position: 'start' | 'end' = 'end') => {
    latest.current = (position === 'start' ? [item, ...latest.current] : [...latest.current, item]) as ServerState[K]
    setList(kind, (l) => ((position === 'start' ? [item, ...l] : [...l, item]) as ServerState[K]))
    api.save(kind, item)
    return item.id
  }

  /** 입력 중 변경은 모아서 저장한다. now를 주면 바로 저장한다 */
  const patch = (id: string, changes: Partial<Item>, now = false) => {
    const current = (latest.current as Item[]).find((x) => x.id === id)
    if (!current) return
    const next = { ...current, ...changes } as Item
    latest.current = (latest.current as Item[]).map((x) => (x.id === id ? next : x)) as ServerState[K]
    setList(kind, (l) => (l as Item[]).map((x) => (x.id === id ? next : x)) as ServerState[K])
    if (now) api.save(kind, next)
    else api.saveLater(kind, next)
  }

  const remove = (id: string) => {
    latest.current = (latest.current as Item[]).filter((x) => x.id !== id) as ServerState[K]
    setList(kind, (l) => (l as Item[]).filter((x) => x.id !== id) as ServerState[K])
    api.remove(kind, id)
  }

  return { add, patch, remove }
}
