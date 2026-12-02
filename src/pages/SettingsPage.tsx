import { useState } from 'react'
import { IconDownload } from '@tabler/icons-react'
import { api, type ServerState } from '../api'
import { Field } from '../components/AdapterSettings'
import { isAbsolutePath } from '../store'
import type { RoutingSettings, Settings } from '../types'

type Props = {
  data: ServerState
  onSaved: (settings: Settings) => void
}

export function SettingsPage({ data, onSaved }: Props) {
  const [draft, setDraft] = useState<Settings>(data.settings)
  const [message, setMessage] = useState('')
  const dirty = JSON.stringify(draft) !== JSON.stringify(data.settings)
  const baseError = draft.workspaceBase.trim() !== '' && !isAbsolutePath(draft.workspaceBase.trim())
  const prefixError = !/^[A-Za-z]{1,6}$/.test(draft.taskPrefix.trim())
  const routing = draft.routing
  const setRouting = (patch: Partial<RoutingSettings>) => setDraft({ ...draft, routing: { ...routing, ...patch } })
  const modelError = routing.enabled && !routing.model.trim()
  const keyMissing = routing.enabled && !routing.hasApiKey && !routing.apiKey.trim()
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null)
  const [testing, setTesting] = useState(false)

  const testRouting = async () => {
    setTesting(true)
    setTestResult(null)
    try {
      const { message } = await api.testRouting({ apiKey: routing.apiKey, model: routing.model })
      setTestResult({ ok: true, text: message })
    } catch (err) {
      setTestResult({ ok: false, text: (err as Error).message })
    } finally {
      setTesting(false)
    }
  }

  const save = async () => {
    try {
      const saved = await api.saveSettings(draft)
      setDraft(saved)
      onSaved(saved)
      setMessage('저장했습니다.')
    } catch (err) {
      setMessage((err as Error).message)
    }
  }

  return (
    <main className="page settings">
      <section className="card">
        <header className="card-header">
          <h2>자동 실행</h2>
        </header>
        <label className="check">
          <input
            type="checkbox"
            checked={draft.automationEnabled}
            onChange={(e) => setDraft({ ...draft, automationEnabled: e.target.checked })}
          />
          <span>
            하트비트와 반복 업무 켜기
            <span className="muted"> · 끄면 모든 자동 실행이 멈추고, 직접 누르는 실행만 됩니다</span>
          </span>
        </label>
      </section>

      <section className="card">
        <header className="card-header">
          <h2>기본값</h2>
        </header>
        <div className="grid-2">
          <Field
            label="새 에이전트의 작업 디렉터리"
            hint={baseError ? '절대 경로를 입력하세요.' : '에이전트를 새로 만들 때 이 경로로 채워집니다.'}
          >
            <input
              className="mono"
              value={draft.workspaceBase}
              aria-invalid={baseError}
              onChange={(e) => setDraft({ ...draft, workspaceBase: e.target.value })}
            />
          </Field>
          <Field label="작업 번호 앞 글자" hint={prefixError ? '영문 1~6자로 입력하세요.' : `예: ${draft.taskPrefix || 'AC'}-12`}>
            <input
              className="mono"
              value={draft.taskPrefix}
              aria-invalid={prefixError}
              onChange={(e) => setDraft({ ...draft, taskPrefix: e.target.value.toUpperCase() })}
            />
          </Field>
        </div>
      </section>

      <section className="card">
        <header className="card-header">
          <h2>하위 작업 담당자 고르기</h2>
        </header>
        <p className="muted">
          에이전트가 일을 나눠 맡길 때 담당자를 판단 모델(Vercel AI Gateway)이 고릅니다. 일을 나누는 건 지금처럼 에이전트가 하고, 판단
          모델의 확신이 낮거나 호출이 실패하면 에이전트가 추천한 담당자에게 맡깁니다. 팀원의 직책과 설명을 보고 고르므로 에이전트 설명을
          구체적으로 적어 두세요.
        </p>
        <label className="check">
          <input type="checkbox" checked={routing.enabled} onChange={(e) => setRouting({ enabled: e.target.checked })} />
          <span>판단 모델로 담당자 고르기</span>
        </label>
        <div className="grid-2">
          <Field label="판단 모델" hint={modelError ? '모델 id를 입력하세요.' : '예: convaiinnovations/laya-free, convaiinnovations/laya, typesafe-ai/jev'}>
            <input
              className="mono"
              value={routing.model}
              aria-invalid={modelError}
              onChange={(e) => setRouting({ model: e.target.value })}
            />
          </Field>
          <Field label="최소 확신" hint="판단 모델의 확신이 이보다 낮으면 에이전트가 추천한 담당자에게 맡깁니다 (0~1).">
            <input
              type="number"
              min={0}
              max={1}
              step={0.05}
              value={routing.minConfidence}
              onChange={(e) => setRouting({ minConfidence: Number(e.target.value) })}
            />
          </Field>
        </div>
        <Field
          label="AI Gateway API 키"
          hint={
            keyMissing
              ? '키를 입력하거나 서버 환경 변수 AI_GATEWAY_API_KEY를 설정하세요.'
              : routing.hasApiKey
                ? '저장돼 있습니다(또는 환경 변수 사용). 바꾸려면 새로 입력하세요.'
                : '서버 환경 변수 AI_GATEWAY_API_KEY가 있으면 비워 둬도 됩니다.'
          }
        >
          <input
            type="password"
            autoComplete="off"
            value={routing.apiKey}
            placeholder={routing.hasApiKey ? '••••••••' : 'vck_...'}
            aria-invalid={keyMissing}
            onChange={(e) => setRouting({ apiKey: e.target.value })}
          />
        </Field>
        <div className="run-actions">
          {testResult && <span className={testResult.ok ? 'muted' : 'error-text'}>{testResult.text}</span>}
          <button onClick={testRouting} disabled={testing || !routing.model.trim() || (!routing.hasApiKey && !routing.apiKey.trim())}>
            {testing ? '확인 중…' : '연결 확인'}
          </button>
        </div>
      </section>

      <div className="detail-footer">
        {message && <span className="muted">{message}</span>}
        <button onClick={() => setDraft(data.settings)} disabled={!dirty}>
          취소
        </button>
        <button className="primary" onClick={save} disabled={!dirty || baseError || prefixError || modelError || keyMissing}>
          저장
        </button>
      </div>

      <section className="card">
        <header className="card-header">
          <h2>데이터</h2>
        </header>
        <p className="muted">
          모든 데이터는 이 PC의 data/agentcrew.json 파일에 저장됩니다. 백업 파일에는 연결의 토큰과 주소가 들어가지 않습니다.
        </p>
        <a className="button-link" href="/api/export" download>
          <IconDownload size={14} aria-hidden /> 백업 내려받기
        </a>
      </section>
    </main>
  )
}
