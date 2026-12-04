/** Managed Ticket worktree inventory and single-ticket/batch lifecycle controls backed by host operation state. */
import { useEffect, useState, type ReactNode } from 'react'
import type { WorkspaceBatchOperation, WorkspaceRefreshOperation } from '../app/api.ts'
import { usePoll, type WorkspaceItemView, type WorkspacesView } from './api.ts'
import { Button, DisclosureRow, Dot, Icon, Modal, Pill, StateDot, Tag, type TagTone } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { errorText, localized, when } from './text.ts'
import { ConfirmButton, Hint, KeyValues, LoadState, When } from './widgets.tsx'

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes, idx = 0
  while (value >= 1024 && idx < units.length - 1) { value /= 1024; idx++ }
  return `${idx === 0 ? value : value.toFixed(1)} ${units[idx]}`
}

function stateTone(state: WorkspaceItemView['state']): TagTone {
  switch (state) {
    case 'present': return 'info'
    case 'reclaimed': return 'success'
    case 'reclaiming': case 'restoring': return 'warning'
    case 'broken': return 'danger'
    default: return 'neutral'
  }
}

function stateDot(state: WorkspaceItemView['state']): 'done' | 'ongoing' | 'warning' | 'error' | 'idle' {
  switch (state) {
    case 'present': return 'done'
    case 'reclaimed': return 'idle'
    case 'reclaiming': case 'restoring': return 'ongoing'
    case 'broken': return 'error'
    default: return 'idle'
  }
}

function paseoTone(paseo: NonNullable<WorkspaceItemView['paseo']>): TagTone {
  if (paseo.agentMissing || paseo.launchUncertain) return 'danger'
  if (paseo.ownership === 'adopted') return 'warning'
  if (paseo.archived) return 'neutral'
  if (paseo.agentStatus === 'running' || paseo.agentStatus === 'initializing') return 'warning'
  if (paseo.agentStatus === 'closed') return 'neutral'
  return 'info'
}

function fallbackPaseoLabel(t: ReturnType<typeof usePanel>['t'], paseo: NonNullable<WorkspaceItemView['paseo']>): string {
  if (paseo.agentMissing || paseo.launchUncertain) return t('workspacePaseoMissing')
  if (paseo.ownership === 'adopted') return t('workspacePaseoAdopted')
  if (paseo.archived) return t('workspacePaseoArchived')
  if (paseo.agentStatus === 'running' || paseo.agentStatus === 'initializing') return t('workspacePaseoRunning')
  if (paseo.agentStatus === 'idle') return t('workspacePaseoIdle')
  if (paseo.agentStatus === 'closed') return t('workspacePaseoClosed')
  return t('workspacePaseoBound')
}

function WorkspaceActions({ item, onChanged }: { item: WorkspaceItemView; onChanged: () => Promise<void> }) {
  const { t, call, notify } = usePanel()
  const run = async (work: () => Promise<unknown>) => {
    try {
      await work()
      await onChanged()
    } catch (failure) {
      if ((failure as { status?: number })?.status === 409) await onChanged().catch(() => {})
      throw failure
    }
  }
  const uncertain = item.paseo?.uncertainRequests ?? []
  return <div className="dt-row-actions">
    {item.actions.reclaim && <ConfirmButton variant="outline" icon="trash" label={t('workspaceReclaim')}
      title={t('workspaceReclaimTitle')} message={t('workspaceReclaimConfirm', { title: item.ticketTitle })}
      onConfirm={() => run(() => call('POST tickets/:id/workspace/reclaim', {
        id: item.ticketId,
        body: { expectedGeneration: item.generation, async: true },
      }))} />}
    {item.actions.restore && <ConfirmButton variant="outline" icon="refresh" label={t('workspaceRestore')}
      title={t('workspaceRestoreTitle')} message={t('workspaceRestoreConfirm', { title: item.ticketTitle })}
      onConfirm={() => run(() => call('POST tickets/:id/workspace/restore', {
        id: item.ticketId,
        body: { expectedGeneration: item.generation, async: true },
      }))} />}
    {item.actions.resetPaseoBinding && <ConfirmButton variant="outline" icon="refresh" label={t('workspaceResetPaseo')}
      title={t('workspaceResetPaseoTitle')}
      message={uncertain.length > 0
        ? t('workspaceResetPaseoConfirmUncertain', { title: item.ticketTitle, count: String(uncertain.length), requests: uncertain.join(', ') })
        : t('workspaceResetPaseoConfirm', { title: item.ticketTitle })}
      onConfirm={() => run(async () => {
        const res = await call('POST tickets/:id/workspace/paseo/reset', { id: item.ticketId, body: { expectedGeneration: item.generation } })
        notify(t('workspaceResetPaseoDone', { generation: String(res.creationGeneration) }))
      })} />}
    {item.redundantSnapshots.map(snap => <ConfirmButton key={snap.generation} variant="outline" icon="trash"
      label={t('workspaceDeleteSnapshot', { generation: String(snap.generation) })}
      title={t('workspaceDeleteSnapshotTitle')}
      message={t('workspaceDeleteSnapshotConfirm', { generation: String(snap.generation), size: formatBytes(snap.bundleBytes) })}
      onConfirm={() => run(() => call('POST tickets/:id/workspace/snapshots/delete', {
        id: item.ticketId,
        body: { generation: snap.generation, expectedGeneration: item.generation },
      }))} />)}
  </div>
}

const WORKSPACES_OPEN_KEY = 'dsh-superagent:workspaces-open'
const WORKSPACES_BATCH_OBSERVED_KEY = 'dsh-superagent:workspaces-batch-observed'
const WORKSPACES_BATCH_NOTIFIED_KEY = 'dsh-superagent:workspaces-batch-notified'
const WORKSPACES_REFRESH_OBSERVED_KEY = 'dsh-superagent:workspaces-refresh-observed'
const WORKSPACES_REFRESH_NOTIFIED_KEY = 'dsh-superagent:workspaces-refresh-notified'

function readSessionValue(key: string): string | null {
  try { return typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(key) : null } catch { return null }
}

function writeSessionValue(key: string, value: string | null): void {
  try {
    if (typeof sessionStorage === 'undefined') return
    if (value === null) sessionStorage.removeItem(key)
    else sessionStorage.setItem(key, value)
  } catch { /* ignore storage restrictions */ }
}

function readOpenPreference(): boolean {
  return readSessionValue(WORKSPACES_OPEN_KEY) === '1'
}

function writeOpenPreference(open: boolean): void {
  writeSessionValue(WORKSPACES_OPEN_KEY, open ? '1' : null)
}

function observeRefreshFailure(
  op: WorkspaceRefreshOperation | undefined,
  notify: (text: string) => void,
  fallback: string,
  scopeKey: string,
): void {
  if (!op) return
  const obsKey = `${WORKSPACES_REFRESH_OBSERVED_KEY}:${scopeKey}`
  const notKey = `${WORKSPACES_REFRESH_NOTIFIED_KEY}:${scopeKey}`
  if (op.status === 'running') {
    writeSessionValue(obsKey, op.operationId)
    return
  }
  if (op.status === 'failed' && readSessionValue(obsKey) === op.operationId && readSessionValue(notKey) !== op.operationId) {
    writeSessionValue(notKey, op.operationId)
    notify(op.error || fallback)
  }
}

function formatBlocker(t: ReturnType<typeof usePanel>['t'], code: string): string {
  const key = `workspaceBlocker.${code}`
  const text = (t as (k: string) => string)(key)
  return text === key ? code : text
}

function WorkspaceMeta({ item }: { item: WorkspaceItemView }) {
  const { t } = usePanel()
  const stateLabel = item.display?.state ? localized(t, item.display.state) : t(`workspaceState.${item.state}`)
  const modeLabel = item.recoveryMode
    ? (item.display?.recoveryMode ? localized(t, item.display.recoveryMode) : t(`workspaceMode.${item.recoveryMode}`))
    : undefined
  const paseoTag = item.paseo?.bound
    ? <Tag tone={paseoTone(item.paseo)}>{item.display?.paseo ? localized(t, item.display.paseo) : fallbackPaseoLabel(t, item.paseo)}</Tag>
    : null
  const sep = t('lang').startsWith('zh') ? '；' : '; '
  const blockerTexts = item.display?.blockers && item.display.blockers.length === item.blockers.length
    ? item.display.blockers.map(label => localized(t, label))
    : item.blockers.map(code => formatBlocker(t, code))
  const opError = item.lastOperation?.status === 'failed' ? item.lastOperation.error : undefined
  const errorBanner = item.lastError ?? opError
  return <>
    <div className="dt-row-meta">
      <Tag tone={stateTone(item.state)}>{stateLabel}</Tag>
      {item.autoReclaimCandidate && <Tag tone="warning">{t('workspaceAutoCandidate')}</Tag>}
      {item.directoryExists && <span>{formatBytes(item.directoryBytes)}</span>}
      {modeLabel && <Tag tone="outline">{modeLabel}</Tag>}
      {item.snapshotBytes > 0 && <span>{formatBytes(item.snapshotBytes)}</span>}
      {item.snapshotUniqueCopy && <Tag tone="warning">{t('workspaceUniqueCopy')}</Tag>}
      {paseoTag}
      {(item.updatedAt ?? item.endedAt ?? item.createdAt) && <span>{t('workspaceUpdatedAt')} <When at={item.updatedAt ?? item.endedAt ?? item.createdAt} /></span>}
    </div>
    {item.probedAt && item.directoryExists && <Hint>{t('workspaceGitSummary', {
      branch: item.branch ?? (item.detached ? 'HEAD (detached)' : '—'),
      staged: String(item.stagedCount ?? 0),
      unstaged: String(item.unstagedCount ?? 0),
      untracked: String(item.untrackedCount ?? 0),
    })}</Hint>}
    {blockerTexts.length > 0 && <Hint>{t('workspaceBlockers', { reasons: blockerTexts.join(sep) })}</Hint>}
    {errorBanner && <p className="dt-banner dt-danger dt-mono">{errorBanner}</p>}
  </>
}

type BatchScope = '30' | '14' | '7' | '3' | 'all'
const BATCH_SCOPES: readonly BatchScope[] = ['30', '14', '7', '3', 'all']
const DAY_MS = 24 * 60 * 60 * 1000

const isBatchActive = (batch: WorkspaceBatchOperation | undefined): boolean =>
  batch?.status === 'running' || batch?.status === 'stopping'

function formatBatchResult(
  t: ReturnType<typeof usePanel>['t'],
  batch: WorkspaceBatchOperation,
): string {
  if (batch.status === 'failed') {
    return t('workspaceBatchFailed', { error: batch.error ?? 'unknown error' })
  }
  if (batch.status === 'stopped') {
    return t('workspaceBatchStoppedDone', {
      done: String(batch.done),
      total: String(batch.total),
      reclaimed: String(batch.reclaimed.length),
      size: formatBytes(batch.freedBytes),
      skipped: String(batch.skipped.length),
      failed: String(batch.failed.length),
    })
  }
  return t('workspaceBatchReclaimDone', {
    reclaimed: String(batch.reclaimed.length),
    size: formatBytes(batch.freedBytes),
    skipped: String(batch.skipped.length),
    failed: String(batch.failed.length),
  })
}

function BatchProgressCard({ batch, onChanged }: { batch: WorkspaceBatchOperation; onChanged: () => Promise<void> }) {
  const { t, call } = usePanel()
  const stopBatch = useAction(async () => {
    await call('POST workspaces/reclaim-batch/stop', { body: { operationId: batch.operationId } })
    await onChanged()
  })
  const pct = batch.total > 0 ? Math.round((batch.done / batch.total) * 100) : 0
  const stopping = batch.status === 'stopping' || stopBatch.busy
  return <div className="dt-progress-card">
    <div className="dt-progress-head">
      <span className="dt-progress-label">
        <StateDot state="ongoing" />
        <span>{t('workspaceBatchProgress', { done: String(batch.done), total: String(batch.total) })}</span>
      </span>
      <span className="dt-progress-head-actions">
        <span>{pct}%</span>
        <Button variant="outline" size="sm" disabled={stopping} onClick={() => { void stopBatch.run() }}>
          {t('workspaceBatchStop')}
        </Button>
      </span>
    </div>
    <div className="dt-progress" role="progressbar" aria-valuemin={0} aria-valuemax={batch.total} aria-valuenow={batch.done}
      aria-label={t('workspaceBatchReclaimTitle')}>
      <div className="dt-progress-bar" style={{ width: `${pct}%` }} />
    </div>
    {(stopping || batch.currentTitle) && <p className="dt-progress-current" title={batch.currentTitle}>
      {stopping
        ? (batch.currentTitle ? t('workspaceBatchStopping', { title: batch.currentTitle }) : t('workspaceBatchStoppingWait'))
        : t('workspaceBatchCurrent', { title: batch.currentTitle! })}
    </p>}
    <Hint>{t('workspaceBatchProgressStats', {
      reclaimed: String(batch.reclaimed.length),
      skipped: String(batch.skipped.length),
      failed: String(batch.failed.length),
      size: formatBytes(batch.freedBytes),
    })}</Hint>
  </div>
}

function BatchReclaimControl({
  reclaimable,
  batchActive,
  onStarted,
  onDone,
}: {
  reclaimable: WorkspaceItemView[]
  batchActive: boolean
  onStarted: (batch: WorkspaceBatchOperation) => void
  onDone: () => Promise<void>
}) {
  const { t, call } = usePanel()
  const [open, setOpen] = useState(false)
  const [scope, setScope] = useState<BatchScope>('7')
  const nowMs = Date.now()
  const selected = scope === 'all'
    ? reclaimable
    : reclaimable.filter(item => {
        const atMs = Date.parse(item.updatedAt ?? item.endedAt ?? item.createdAt ?? '')
        return Number.isFinite(atMs) && (nowMs - atMs) >= Number(scope) * DAY_MS
      })
  const selectedBytes = selected.reduce((sum, item) => sum + item.directoryBytes, 0)
  const kept = reclaimable.length - selected.length
  const startBatch = useAction(async () => {
    if (!selected.length) return
    const started = await call('POST workspaces/reclaim-batch/start', {
      body: {
        retentionDays: scope === 'all' ? null : Number(scope),
        targets: selected.map(item => ({ ticketId: item.ticketId, expectedGeneration: item.generation })),
      },
    })
    onStarted(started)
    await onDone()
  })
  if (reclaimable.length === 0 && !open) return null
  const preview = scope === 'all'
    ? t('workspaceBatchReclaimConfirm', { count: String(selected.length), size: formatBytes(selectedBytes) })
    : selected.length > 0
      ? t('workspaceBatchReclaimPreviewRange', {
          count: String(selected.length),
          size: formatBytes(selectedBytes),
          days: scope,
          kept: String(kept),
        })
      : t('workspaceBatchReclaimEmptyRange', { days: scope, kept: String(kept) })
  return <>
    {reclaimable.length > 0 && <Button variant="outline" size="sm" icon={<Icon name="trash" size={14} />}
      disabled={batchActive} onClick={() => setOpen(true)}>
      {t('workspaceBatchReclaim', { count: String(selected.length), size: formatBytes(selectedBytes) })}
    </Button>}
    <Modal open={open} onClose={() => setOpen(false)} title={t('workspaceBatchReclaimTitle')} closeLabel={t('close')}
      description={t('workspaceBatchScopeLabel')}
      footer={<>
        <Button variant="ghost" onClick={() => setOpen(false)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={startBatch.busy || batchActive || selected.length === 0}
          onClick={() => { void startBatch.run().then(ok => { if (ok) setOpen(false) }) }}>{t('confirm')}</Button>
      </>}>
      <div className="dt-disclosure-body">
        <div className="dt-filters">
          {BATCH_SCOPES.map(option => <Pill key={option} active={scope === option}
            onClick={() => setScope(option)}>{t(`workspaceBatchScope.${option}`)}</Pill>)}
        </div>
        <Hint>{preview}</Hint>
      </div>
    </Modal>
  </>
}

function WorkspacesBody() {
  const { t, call, navigate, notify } = usePanel()
  const [fastPoll, setFastPoll] = useState(false)
  const { data, error, reload } = usePoll(() => call('GET workspaces'), [], fastPoll ? 1000 : 5000)
  const [startingRefresh, setStartingRefresh] = useState(false)

  const batch = data?.operations?.batch
  const refreshOp = data?.operations?.globalRefresh ?? (data?.operations?.refresh && !data.operations.refresh.ticketId ? data.operations.refresh : undefined)
  const batchActive = isBatchActive(batch)
  const refreshActive = startingRefresh || refreshOp?.status === 'running'
  const itemBusy = Boolean(data?.items.some(item => item.state === 'reclaiming' || item.state === 'restoring' || item.refresh?.status === 'running'))
  const shouldFastPoll = batchActive || refreshActive || data?.operations?.refresh?.status === 'running' || itemBusy

  useEffect(() => {
    if (shouldFastPoll !== fastPoll) setFastPoll(shouldFastPoll)
  }, [shouldFastPoll, fastPoll])

  useEffect(() => {
    const messages: string[] = []
    if (batch) {
      if (isBatchActive(batch)) {
        writeSessionValue(WORKSPACES_BATCH_OBSERVED_KEY, batch.operationId)
      } else if (
        readSessionValue(WORKSPACES_BATCH_OBSERVED_KEY) === batch.operationId
        && readSessionValue(WORKSPACES_BATCH_NOTIFIED_KEY) !== batch.operationId
      ) {
        writeSessionValue(WORKSPACES_BATCH_NOTIFIED_KEY, batch.operationId)
        messages.push(formatBatchResult(t, batch))
      }
    }
    if (refreshOp) {
      const obsKey = `${WORKSPACES_REFRESH_OBSERVED_KEY}:list`
      const notKey = `${WORKSPACES_REFRESH_NOTIFIED_KEY}:list`
      if (refreshOp.status === 'running') {
        writeSessionValue(obsKey, refreshOp.operationId)
      } else if (
        refreshOp.status === 'failed'
        && readSessionValue(obsKey) === refreshOp.operationId
        && readSessionValue(notKey) !== refreshOp.operationId
      ) {
        writeSessionValue(notKey, refreshOp.operationId)
        messages.push(refreshOp.error || t('workspaceBlocker.probe_failed'))
      }
    }
    if (messages.length > 0) notify(messages.join(' · '))
  }, [batch, refreshOp, notify, t])

  const handleBatchStarted = (started: WorkspaceBatchOperation) => {
    writeSessionValue(WORKSPACES_BATCH_OBSERVED_KEY, started.operationId)
    if (!isBatchActive(started) && readSessionValue(WORKSPACES_BATCH_NOTIFIED_KEY) !== started.operationId) {
      writeSessionValue(WORKSPACES_BATCH_NOTIFIED_KEY, started.operationId)
      notify(formatBatchResult(t, started))
    }
  }

  const refresh = async () => {
    setStartingRefresh(true)
    try {
      const started = await call('POST workspaces/refresh/start')
      writeSessionValue(`${WORKSPACES_REFRESH_OBSERVED_KEY}:list`, started.operationId)
      observeRefreshFailure(started, notify, t('workspaceBlocker.probe_failed'), 'list')
      await reload()
    } catch (failure) { notify(errorText(failure)) }
    finally { setStartingRefresh(false) }
  }

  const summary: WorkspacesView['summary'] | undefined = data?.summary
  const reclaimable = data?.items.filter(item => item.actions.reclaim) ?? []
  return <div className="dt-disclosure-body">
    <div className="dt-row-meta">
      {summary && <span>{t('workspaceStorageSummary', {
        worktrees: String(summary.presentWorktrees),
        worktreeSize: formatBytes(summary.totalWorktreeBytes),
        snapshots: String(summary.totalSnapshots),
        snapshotSize: formatBytes(summary.totalSnapshotBytes),
      })}</span>}
      {summary?.autoReclaimMode === 'dry-run' && <Tag tone="warning">{t('workspaceAutoModeDryRun', { count: String(summary.autoReclaimCandidates ?? 0) })}</Tag>}
      {summary?.autoReclaimMode === 'auto' && <Tag tone="info">{t('workspaceAutoModeAuto', { count: String(summary.autoReclaimCandidates ?? 0) })}</Tag>}
      {summary?.lastProbedAt && <span>{t('workspaceLastProbed')} · {when(summary.lastProbedAt, t('lang'))}</span>}
      <Button variant="outline" size="sm" icon={<Icon name="refresh" size={14} />} disabled={refreshActive} onClick={() => { void refresh() }}>
        {refreshActive ? t('workspaceRefreshing') : t('workspaceRefresh')}
      </Button>
      <BatchReclaimControl reclaimable={reclaimable} batchActive={batchActive} onStarted={handleBatchStarted} onDone={reload} />
    </div>
    {batchActive && batch && <BatchProgressCard batch={batch} onChanged={reload} />}
    {summary && !summary.lastProbedAt && <Hint>{t('workspaceUnprobed')}</Hint>}
    <LoadState error={error} loading={!data} />
    {data && (data.items.length ? <ul className="dt-list">{data.items.map(item => <li key={item.ticketId} className="dt-row">
      <Dot state={stateDot(item.state)} label={item.display?.state ? localized(t, item.display.state) : t(`workspaceState.${item.state}`)} />
      <div className="dt-row-main">
        <div className="dt-row-title">
          <button type="button" className="dt-open" onClick={() => navigate({ page: 'execution', id: item.ticketId })}>{item.ticketTitle}</button>
        </div>
        <WorkspaceMeta item={item} />
      </div>
      <WorkspaceActions item={item} onChanged={reload} />
    </li>)}</ul> : <Hint>{t('none')}</Hint>)}
  </div>
}

/** Lazy-loaded disclosure row mounted on the Execution page so Overview and initial Ticket polls stay subprocess-free. */
export function WorkspacesSection() {
  const { t } = usePanel()
  const [open, setOpen] = useState(readOpenPreference)
  const toggle = () => {
    const next = !open
    setOpen(next)
    writeOpenPreference(next)
  }
  return <div className="dt-details">
    <DisclosureRow icon={<Icon name="inbox" />} title={t('workspaceStorage')} open={open} onToggle={toggle}>
      {open && <WorkspacesBody />}
    </DisclosureRow>
  </div>
}

/** Per-ticket workspace lifecycle disclosure row rendered inside TicketPage's `.dt-details` block. */
export function TicketWorkspaceDetails({ workspace, onChanged }: { workspace: WorkspaceItemView; onChanged: () => Promise<void> }) {
  const { t, call, notify } = usePanel()
  const [open, setOpen] = useState(false)
  const [startingRefresh, setStartingRefresh] = useState(false)
  const refreshActive = startingRefresh || workspace.refresh?.status === 'running'
  const stateLabel = workspace.display?.state ? localized(t, workspace.display.state) : t(`workspaceState.${workspace.state}`)
  const scopeKey = `ticket:${workspace.ticketId}`

  useEffect(() => {
    observeRefreshFailure(workspace.refresh, notify, t('workspaceBlocker.probe_failed'), scopeKey)
  }, [workspace.refresh, notify, t, scopeKey])

  const refresh = async () => {
    setStartingRefresh(true)
    try {
      const started = await call('POST workspaces/refresh/start', { query: { ticketId: workspace.ticketId } })
      writeSessionValue(`${WORKSPACES_REFRESH_OBSERVED_KEY}:${scopeKey}`, started.operationId)
      observeRefreshFailure(started, notify, t('workspaceBlocker.probe_failed'), scopeKey)
      await onChanged()
    } catch (failure) { notify(errorText(failure)) }
    finally { setStartingRefresh(false) }
  }
  return <DisclosureRow icon={<Icon name="inbox" />} title={<>{t('workspaceStorage')} · {stateLabel}</>}
    open={open} onToggle={() => setOpen(!open)}>
    <div className="dt-disclosure-body">
      <WorkspaceMeta item={workspace} />
      <KeyValues rows={[
        [t('executionDirectory'), <span className="dt-mono">{workspace.directory}</span>],
        ...workspace.managedRepo ? [['Repo', <span className="dt-mono">{workspace.managedRepo}</span>] as [string, ReactNode]] : [],
        ...workspace.probedAt ? [[t('workspaceLastProbed'), <When at={workspace.probedAt} />] as [string, ReactNode]] : [],
      ]} />
      <div className="dt-row-meta">
        <Button variant="outline" size="sm" icon={<Icon name="refresh" size={14} />} disabled={refreshActive} onClick={() => { void refresh() }}>
          {refreshActive ? t('workspaceRefreshing') : t('workspaceRefresh')}
        </Button>
        <WorkspaceActions item={workspace} onChanged={onChanged} />
      </div>
    </div>
  </DisclosureRow>
}
