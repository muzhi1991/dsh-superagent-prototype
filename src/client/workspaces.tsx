/** Managed Ticket worktree inventory and single-ticket manual dehydrate/restore controls. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { usePoll, type WorkspaceItemView, type WorkspacesView } from './api.ts'
import { Button, DisclosureRow, Dot, Icon, Modal, Pill, StateDot, Tag, type TagTone } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { errorText, when } from './text.ts'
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
      onConfirm={() => run(() => call('POST tickets/:id/workspace/reclaim', { id: item.ticketId, body: { expectedGeneration: item.generation } }))} />}
    {item.actions.restore && <ConfirmButton variant="outline" icon="refresh" label={t('workspaceRestore')}
      title={t('workspaceRestoreTitle')} message={t('workspaceRestoreConfirm', { title: item.ticketTitle })}
      onConfirm={() => run(() => call('POST tickets/:id/workspace/restore', { id: item.ticketId, body: { expectedGeneration: item.generation } }))} />}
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

function readOpenPreference(): boolean {
  try { return typeof sessionStorage !== 'undefined' && sessionStorage.getItem(WORKSPACES_OPEN_KEY) === '1' } catch { return false }
}

function writeOpenPreference(open: boolean): void {
  try {
    if (typeof sessionStorage === 'undefined') return
    if (open) sessionStorage.setItem(WORKSPACES_OPEN_KEY, '1')
    else sessionStorage.removeItem(WORKSPACES_OPEN_KEY)
  } catch { /* ignore storage restrictions */ }
}

function formatBlocker(t: ReturnType<typeof usePanel>['t'], code: string): string {
  const key = `workspaceBlocker.${code}`
  const text = (t as (k: string) => string)(key)
  return text === key ? code : text
}

function WorkspaceMeta({ item }: { item: WorkspaceItemView }) {
  const { t } = usePanel()
  const paseoTag = item.paseo?.bound
    ? (item.paseo.agentMissing || item.paseo.launchUncertain)
      ? <Tag tone="danger">{t('workspacePaseoMissing')}</Tag>
      : item.paseo.ownership === 'adopted'
        ? <Tag tone="warning">{t('workspacePaseoAdopted')}</Tag>
        : item.paseo.archived
          ? <Tag tone="neutral">{t('workspacePaseoArchived')}</Tag>
          : item.paseo.agentStatus === 'running' || item.paseo.agentStatus === 'initializing'
            ? <Tag tone="warning">{t('workspacePaseoRunning')}</Tag>
            : item.paseo.agentStatus === 'idle'
              ? <Tag tone="info">{t('workspacePaseoIdle')}</Tag>
              : item.paseo.agentStatus === 'closed'
                ? <Tag tone="neutral">{t('workspacePaseoClosed')}</Tag>
                : <Tag tone="info">{t('workspacePaseoBound')}</Tag>
    : null
  const sep = t('lang').startsWith('zh') ? '；' : '; '
  return <>
    <div className="dt-row-meta">
      <Tag tone={stateTone(item.state)}>{t(`workspaceState.${item.state}`)}</Tag>
      {item.autoReclaimCandidate && <Tag tone="warning">{t('workspaceAutoCandidate')}</Tag>}
      {item.directoryExists && <span>{formatBytes(item.directoryBytes)}</span>}
      {item.recoveryMode && <Tag tone="outline">{t(`workspaceMode.${item.recoveryMode}`)}</Tag>}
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
    {item.blockers.length > 0 && <Hint>{t('workspaceBlockers', { reasons: item.blockers.map(code => formatBlocker(t, code)).join(sep) })}</Hint>}
    {item.lastError && <p className="dt-banner dt-danger dt-mono">{item.lastError}</p>}
  </>
}

type BatchScope = '30' | '14' | '7' | '3' | 'all'
const BATCH_SCOPES: readonly BatchScope[] = ['30', '14', '7', '3', 'all']
const DAY_MS = 24 * 60 * 60 * 1000

interface BatchProgress {
  done: number
  total: number
  currentTitle: string
  reclaimed: number
  skipped: number
  failed: number
  freedBytes: number
  stopping: boolean
}

function BatchReclaimControl({ reclaimable, onDone }: { reclaimable: WorkspaceItemView[]; onDone: () => Promise<void> }) {
  const { t, call, notify } = usePanel()
  const [open, setOpen] = useState(false)
  const [scope, setScope] = useState<BatchScope>('7')
  const [progress, setProgress] = useState<BatchProgress | null>(null)
  const stopRef = useRef(false)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const nowMs = Date.now()
  const selected = scope === 'all'
    ? reclaimable
    : reclaimable.filter(item => {
        const atMs = Date.parse(item.updatedAt ?? item.endedAt ?? item.createdAt ?? '')
        return Number.isFinite(atMs) && (nowMs - atMs) >= Number(scope) * DAY_MS
      })
  const selectedBytes = selected.reduce((sum, item) => sum + item.directoryBytes, 0)
  const kept = reclaimable.length - selected.length
  const runBatch = useAction(async () => {
    const queue = [...selected].sort((a, b) =>
      (Date.parse(a.updatedAt ?? a.endedAt ?? a.createdAt ?? '') || 0)
      - (Date.parse(b.updatedAt ?? b.endedAt ?? b.createdAt ?? '') || 0))
    if (!queue.length) return
    stopRef.current = false
    let reclaimed = 0, skipped = 0, failed = 0, freedBytes = 0, done = 0
    let stopped = false
    let abortError: string | undefined
    try {
      for (const target of queue) {
        if (stopRef.current || !mountedRef.current) {
          stopped = true
          break
        }
        setProgress({
          done,
          total: queue.length,
          currentTitle: target.ticketTitle,
          reclaimed,
          skipped,
          failed,
          freedBytes,
          stopping: stopRef.current,
        })
        try {
          const res = await call('POST workspaces/reclaim-batch', { body: { ticketIds: [target.ticketId] } })
          reclaimed += res.reclaimed.length
          skipped += res.skipped.length
          failed += res.failed.length
          freedBytes += res.freedBytes
        } catch (failure) {
          if ((failure as { status?: number })?.status === 409) {
            if (done === 0) throw failure
            stopped = true
            abortError = errorText(failure)
            break
          }
          failed += 1
        }
        done += 1
        if (mountedRef.current) {
          setProgress({
            done,
            total: queue.length,
            currentTitle: target.ticketTitle,
            reclaimed,
            skipped,
            failed,
            freedBytes,
            stopping: stopRef.current,
          })
          await onDone().catch(() => {})
        }
      }
      const summaryText = stopped
        ? t('workspaceBatchStoppedDone', {
            done: String(done),
            total: String(queue.length),
            reclaimed: String(reclaimed),
            size: formatBytes(freedBytes),
            skipped: String(skipped),
            failed: String(failed),
          })
        : t('workspaceBatchReclaimDone', {
            reclaimed: String(reclaimed),
            size: formatBytes(freedBytes),
            skipped: String(skipped),
            failed: String(failed),
          })
      notify(abortError ? `${abortError} · ${summaryText}` : summaryText)
    } finally {
      if (mountedRef.current) {
        setProgress(null)
        setOpen(false)
      }
    }
  })
  if (reclaimable.length === 0 && !open && !progress) return null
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
  const pct = progress && progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0
  const requestStop = () => {
    stopRef.current = true
    setProgress(prev => prev ? { ...prev, stopping: true } : prev)
  }
  return <>
    {reclaimable.length > 0 && <Button variant="outline" size="sm" icon={<Icon name="trash" size={14} />} onClick={() => setOpen(true)}>
      {t('workspaceBatchReclaim', { count: String(selected.length), size: formatBytes(selectedBytes) })}
    </Button>}
    <Modal open={open || progress !== null} dismissible={!progress} onClose={() => { if (!progress) setOpen(false) }}
      title={t('workspaceBatchReclaimTitle')} closeLabel={t('close')}
      description={progress ? undefined : t('workspaceBatchScopeLabel')}
      footer={progress
        ? <Button variant="outline" disabled={progress.stopping} onClick={requestStop}>{t('workspaceBatchStop')}</Button>
        : <>
            <Button variant="ghost" onClick={() => setOpen(false)}>{t('cancel')}</Button>
            <Button variant="primary" disabled={runBatch.busy || selected.length === 0}
              onClick={() => { void runBatch.run() }}>{t('confirm')}</Button>
          </>}>
      {progress
        ? <div className="dt-progress-box">
            <div className="dt-progress-head">
              <span className="dt-progress-label">
                <StateDot state="ongoing" />
                <span>{t('workspaceBatchProgress', { done: String(progress.done), total: String(progress.total) })}</span>
              </span>
              <span>{pct}%</span>
            </div>
            <div className="dt-progress" role="progressbar" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done}
              aria-label={t('workspaceBatchReclaimTitle')}>
              <div className="dt-progress-bar" style={{ width: `${pct}%` }} />
            </div>
            <p className="dt-progress-current" title={progress.currentTitle}>
              {t(progress.stopping ? 'workspaceBatchStopping' : 'workspaceBatchCurrent', { title: progress.currentTitle })}
            </p>
            <Hint>{t('workspaceBatchProgressStats', {
              reclaimed: String(progress.reclaimed),
              skipped: String(progress.skipped),
              failed: String(progress.failed),
              size: formatBytes(progress.freedBytes),
            })}</Hint>
          </div>
        : <div className="dt-disclosure-body">
            <div className="dt-filters">
              {BATCH_SCOPES.map(option => <Pill key={option} active={scope === option}
                onClick={() => setScope(option)}>{t(`workspaceBatchScope.${option}`)}</Pill>)}
            </div>
            <Hint>{preview}</Hint>
          </div>}
    </Modal>
  </>
}

function WorkspacesBody() {
  const { t, call, navigate, notify } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET workspaces'), [])
  const [refreshing, setRefreshing] = useState(false)
  const refresh = async () => {
    setRefreshing(true)
    try { await call('POST workspaces/refresh'); await reload() } catch (failure) { notify(errorText(failure)) }
    finally { setRefreshing(false) }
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
      <Button variant="outline" size="sm" icon={<Icon name="refresh" size={14} />} disabled={refreshing} onClick={() => { void refresh() }}>
        {refreshing ? t('workspaceRefreshing') : t('workspaceRefresh')}
      </Button>
      <BatchReclaimControl reclaimable={reclaimable} onDone={reload} />
    </div>
    {summary && !summary.lastProbedAt && <Hint>{t('workspaceUnprobed')}</Hint>}
    <LoadState error={error} loading={!data} />
    {data && (data.items.length ? <ul className="dt-list">{data.items.map(item => <li key={item.ticketId} className="dt-row">
      <Dot state={stateDot(item.state)} label={t(`workspaceState.${item.state}`)} />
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
  const [refreshing, setRefreshing] = useState(false)
  const refresh = async () => {
    setRefreshing(true)
    try { await call('POST workspaces/refresh', { query: { ticketId: workspace.ticketId } }); await onChanged() } catch (failure) { notify(errorText(failure)) }
    finally { setRefreshing(false) }
  }
  return <DisclosureRow icon={<Icon name="inbox" />} title={<>{t('workspaceStorage')} · {t(`workspaceState.${workspace.state}`)}</>}
    open={open} onToggle={() => setOpen(!open)}>
    <div className="dt-disclosure-body">
      <WorkspaceMeta item={workspace} />
      <KeyValues rows={[
        [t('executionDirectory'), <span className="dt-mono">{workspace.directory}</span>],
        ...workspace.managedRepo ? [['Repo', <span className="dt-mono">{workspace.managedRepo}</span>] as [string, ReactNode]] : [],
        ...workspace.probedAt ? [[t('workspaceLastProbed'), <When at={workspace.probedAt} />] as [string, ReactNode]] : [],
      ]} />
      <div className="dt-row-meta">
        <Button variant="outline" size="sm" icon={<Icon name="refresh" size={14} />} disabled={refreshing} onClick={() => { void refresh() }}>
          {refreshing ? t('workspaceRefreshing') : t('workspaceRefresh')}
        </Button>
        <WorkspaceActions item={workspace} onChanged={onChanged} />
      </div>
    </div>
  </DisclosureRow>
}
