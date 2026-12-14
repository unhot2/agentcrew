import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, describe, it } from 'node:test'

const tempDir = mkdtempSync(join(tmpdir(), 'agentcrew-test-'))
process.env.AGENTCREW_DATA = join(tempDir, 'state.json')

const { resetMonthlyBudgetIfNeeded, state } = await import('./db.ts')
const { ApiError, deleteAgent, putAgent, putTask, subtaskFinished } = await import('./api.ts')
const { lastResult } = await import('./delegation.ts')
const { nextRunAt } = await import('./schedule.ts')

function resetState() {
  state.agents = []
  state.tasks = []
  state.projects = []
  state.goals = []
  state.routines = []
  state.approvals = []
  state.activity = []
  state.artifacts = []
  state.skills = []
  state.connectors = []
  state.budgetMonth = undefined
}

after(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

describe('schedule.nextRunAt', () => {
  it('computes interval schedules with a 1-minute floor', () => {
    const base = Date.UTC(2026, 11, 14, 1, 0, 0)
    assert.equal(nextRunAt({ kind: 'interval', minutes: 15 }, base), new Date(base + 15 * 60_000).toISOString())
    assert.equal(nextRunAt({ kind: 'interval', minutes: 0 }, base), new Date(base + 60_000).toISOString())
  })

  it('finds next matching weekday for daily schedule', () => {
    const monday = new Date(2026, 11, 14, 10, 0, 0).getTime() // 월요일(1) 10:00
    const next = nextRunAt({ kind: 'daily', time: '09:00', days: [3] }, monday) // 수요일(3) 09:00
    assert.ok(next)
    const d = new Date(next)
    assert.equal(d.getDay(), 3)
    assert.equal(d.getHours(), 9)
    assert.equal(d.getMinutes(), 0)
  })
})

describe('delegation.lastResult', () => {
  it('falls back to text events when result.text is empty (Codex)', () => {
    const task = {
      id: 't1',
      number: 1,
      title: 'codex task',
      description: '',
      status: 'in_review' as const,
      priority: 'medium' as const,
      assigneeId: 'a1',
      createdAt: '',
      updatedAt: '',
      runs: [
        {
          id: 'r1',
          agentId: 'a1',
          startedAt: '',
          status: 'completed' as const,
          costUsd: 0,
          events: [
            { kind: 'text' as const, text: '첫 번째 요약' },
            { kind: 'text' as const, text: '두 번째 요약' },
            { kind: 'result' as const, isError: false, text: '', costUsd: 0, durationMs: 10 },
          ],
        },
      ],
    }
    assert.equal(lastResult(task), '첫 번째 요약\n\n두 번째 요약')
  })
})

describe('agents, hierarchy, and cleanup', () => {
  beforeEach(resetState)

  const adapter = { type: 'claude-code' as const, model: '', permissionMode: 'acceptEdits' as const }

  it('rejects self or descendant reportsTo cycles', () => {
    putAgent('a', {
      id: 'a',
      name: 'CEO',
      title: 'CEO',
      description: '',
      reportsTo: null,
      status: 'idle',
      workdir: tempDir,
      adapter,
      instructions: '',
      heartbeatMinutes: 30,
      monthlyBudget: 50,
      spentThisMonth: 0,
    })
    putAgent('b', {
      id: 'b',
      name: 'Lead',
      title: 'Lead',
      description: '',
      reportsTo: 'a',
      status: 'idle',
      workdir: tempDir,
      adapter,
      instructions: '',
      heartbeatMinutes: 30,
      monthlyBudget: 50,
      spentThisMonth: 0,
    })

    assert.throws(() => putAgent('a', { ...state.agents[0], reportsTo: 'a' }), ApiError)
    assert.throws(() => putAgent('a', { ...state.agents[0], reportsTo: 'b' }), ApiError)
  })

  it('treats failed or stopped subtasks without running/pending approval as finished', () => {
    const base = {
      id: 'c1',
      number: 2,
      title: 'child',
      description: '',
      status: 'in_progress' as const,
      priority: 'medium' as const,
      assigneeId: 'a',
      createdAt: '',
      updatedAt: '',
      runs: [{ id: 'r1', agentId: 'a', startedAt: '', status: 'failed' as const, costUsd: 0, events: [] }],
    }
    assert.equal(subtaskFinished(base), true)
    assert.equal(
      subtaskFinished({ ...base, runs: [{ id: 'r2', agentId: 'a', startedAt: '', status: 'running', costUsd: 0, events: [] }] }),
      false,
    )
    state.approvals.push({
      id: 'ap-sub',
      taskId: 'c1',
      agentId: 'a',
      reason: 'wait',
      source: 'agent',
      status: 'pending',
      requestedAt: '',
      decidedAt: null,
    })
    assert.equal(subtaskFinished(base), false)
  })

  it('clears task assignees and pending approvals when deleting an agent', () => {
    putAgent('boss', {
      id: 'boss',
      name: 'Boss',
      title: '',
      description: '',
      reportsTo: null,
      status: 'idle',
      workdir: tempDir,
      adapter,
      instructions: '',
      heartbeatMinutes: 30,
      monthlyBudget: 50,
      spentThisMonth: 0,
    })
    putAgent('worker', {
      id: 'worker',
      name: 'Worker',
      title: '',
      description: '',
      reportsTo: 'boss',
      status: 'idle',
      workdir: tempDir,
      adapter,
      instructions: '',
      heartbeatMinutes: 30,
      monthlyBudget: 50,
      spentThisMonth: 0,
    })
    putTask('t1', {
      id: 't1',
      number: 1,
      title: 'work',
      description: '',
      status: 'todo',
      priority: 'medium',
      assigneeId: 'worker',
      createdAt: '',
      updatedAt: '',
      runs: [],
    })
    state.approvals.push({
      id: 'ap1',
      taskId: 't1',
      agentId: 'worker',
      reason: 'need check',
      source: 'agent',
      status: 'pending',
      requestedAt: new Date().toISOString(),
      decidedAt: null,
    })

    deleteAgent('worker')
    assert.equal(state.tasks[0].assigneeId, null)
    assert.equal(state.approvals.length, 0)
  })

  it('resets monthly spend and over-budget status on month rollover', () => {
    putAgent('a', {
      id: 'a',
      name: 'Agent',
      title: '',
      description: '',
      reportsTo: null,
      status: 'idle',
      workdir: tempDir,
      adapter,
      instructions: '',
      heartbeatMinutes: 30,
      monthlyBudget: 10,
      spentThisMonth: 12,
    })
    state.agents[0].status = 'over-budget'
    state.budgetMonth = '2026-11'

    const didReset = resetMonthlyBudgetIfNeeded(new Date(2026, 11, 1)) // 2026-12
    assert.equal(didReset, true)
    assert.equal(state.budgetMonth, '2026-12')
    assert.equal(state.agents[0].spentThisMonth, 0)
    assert.equal(state.agents[0].status, 'idle')
  })
})
