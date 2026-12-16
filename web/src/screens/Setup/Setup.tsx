// E8: First-run setup. Configure workspaces and their email addresses, PDF filing folders
// (1 or 2 Indian financial years, never Downloads or Desktop), check paired Macs, and finish
// once at least one workspace exists.
import { useEffect, useRef, useState } from 'react'
import type { Device, SetupInput } from '../../api/contract'
import { isForbiddenFolder } from '../../api/core/actions'
import { callWrite } from '../../api/write'
import { useApi } from '../../app/ApiContext'
import { useApiData } from '../../app/useApiData'
import { ScreenHeader } from '../../ui/ScreenHeader'
import css from './Setup.module.css'

type WorkspaceDraft = SetupInput['workspaces'][number]
type FolderDraft = SetupInput['pdf_folders'][number]

function parseAddresses(raw: string): string[] {
  return raw
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter((s) => s !== '')
}

function validateWorkspace(
  rawName: string,
  rawAddresses: string,
  otherNames: string[],
): { ok: true; value: WorkspaceDraft } | { ok: false; error: string } {
  const name = rawName.trim()
  if (name === '') return { ok: false, error: 'Enter a workspace name.' }
  if (otherNames.includes(name)) return { ok: false, error: 'A workspace with this name already exists.' }
  const addresses = parseAddresses(rawAddresses)
  if (addresses.some((a) => !a.includes('@'))) {
    return { ok: false, error: 'Each email address must contain @.' }
  }
  return { ok: true, value: { name, addresses } }
}

function formatDate(iso: string | null): string {
  if (!iso) return 'Not seen yet'
  return iso.slice(0, 10)
}

export function Setup() {
  const api = useApi()
  const setupQuery = useApiData((a) => a.getSetup(), [])
  const devicesQuery = useApiData((a) => a.listDevices(), [])

  const initialized = useRef(false)
  const [workspaces, setWorkspaces] = useState<WorkspaceDraft[]>([])
  const [pdfFolders, setPdfFolders] = useState<FolderDraft[]>([])
  const [done, setDone] = useState(false)

  // Add-workspace form state
  const [newWsName, setNewWsName] = useState('')
  const [newWsAddresses, setNewWsAddresses] = useState('')
  const [wsError, setWsError] = useState<string | null>(null)

  // Inline edit state for an existing workspace
  const [editingName, setEditingName] = useState<string | null>(null)
  const [editWsName, setEditWsName] = useState('')
  const [editWsAddresses, setEditWsAddresses] = useState('')
  const [editWsError, setEditWsError] = useState<string | null>(null)

  // Add-folder form state
  const [newFolderPath, setNewFolderPath] = useState('')
  const [newFolderYears, setNewFolderYears] = useState<1 | 2>(1)
  const [folderError, setFolderError] = useState<string | null>(null)

  // Save / finish state
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [actionNotice, setActionNotice] = useState<string | null>(null)

  useEffect(() => {
    if (!setupQuery.data || initialized.current) return
    initialized.current = true
    setWorkspaces(setupQuery.data.workspaces)
    setPdfFolders(setupQuery.data.pdf_folders)
    setDone(setupQuery.data.done)
  }, [setupQuery.data])

  function handleAddWorkspace(e: React.FormEvent) {
    e.preventDefault()
    setWsError(null)
    setActionNotice(null)
    const result = validateWorkspace(
      newWsName,
      newWsAddresses,
      workspaces.map((w) => w.name),
    )
    if (!result.ok) {
      setWsError(result.error)
      return
    }
    setWorkspaces((prev) => [...prev, result.value])
    setNewWsName('')
    setNewWsAddresses('')
  }

  function startEditWorkspace(w: WorkspaceDraft) {
    setEditingName(w.name)
    setEditWsName(w.name)
    setEditWsAddresses(w.addresses.join(', '))
    setEditWsError(null)
  }

  function handleSaveWorkspaceEdit(originalName: string) {
    setEditWsError(null)
    setActionNotice(null)
    const others = workspaces.filter((w) => w.name !== originalName).map((w) => w.name)
    const result = validateWorkspace(editWsName, editWsAddresses, others)
    if (!result.ok) {
      setEditWsError(result.error)
      return
    }
    setWorkspaces((prev) => prev.map((w) => (w.name === originalName ? result.value : w)))
    setEditingName(null)
  }

  function handleRemoveWorkspace(name: string) {
    setWorkspaces((prev) => prev.filter((w) => w.name !== name))
    if (editingName === name) setEditingName(null)
    setActionNotice(null)
  }

  function handleAddFolder(e: React.FormEvent) {
    e.preventDefault()
    setFolderError(null)
    setActionNotice(null)
    const path = newFolderPath.trim()
    if (path === '') {
      setFolderError('Enter a folder path.')
      return
    }
    if (isForbiddenFolder(path)) {
      setFolderError('Downloads and Desktop cannot be used for PDF filing. Choose another folder.')
      return
    }
    if (pdfFolders.some((f) => f.path === path)) {
      setFolderError('This folder is already in your list.')
      return
    }
    setPdfFolders((prev) => [...prev, { path, keep_years: newFolderYears }])
    setNewFolderPath('')
  }

  function handleRemoveFolder(path: string) {
    setPdfFolders((prev) => prev.filter((f) => f.path !== path))
    setActionNotice(null)
  }

  async function saveDraft(): Promise<boolean> {
    setActionError(null)
    setActionNotice(null)
    if (editingName !== null) {
      setActionError('Save or cancel your workspace edit first.')
      return false
    }
    setBusy(true)
    try {
      const saved = await callWrite((k) => api.submitSetup({ workspaces, pdf_folders: pdfFolders }, k))
      setWorkspaces(saved.workspaces)
      setPdfFolders(saved.pdf_folders)
      setDone(saved.done)
      setActionNotice(saved.done ? 'Setup complete' : 'Setup saved.')
      return true
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Could not save setup.')
      return false
    } finally {
      setBusy(false)
    }
  }

  async function handleFinish() {
    setActionError(null)
    setActionNotice(null)
    if (workspaces.length === 0) {
      setActionError('Add at least one workspace before finishing setup.')
      return
    }
    if (editingName !== null) {
      setActionError('Save or cancel your workspace edit first.')
      return
    }
    setBusy(true)
    try {
      await callWrite((k) => api.submitSetup({ workspaces, pdf_folders: pdfFolders }, k))
      const finished = await callWrite((k) => api.finishSetup(k))
      setWorkspaces(finished.workspaces)
      setPdfFolders(finished.pdf_folders)
      setDone(finished.done)
      setActionNotice('Setup complete')
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Could not finish setup.')
    } finally {
      setBusy(false)
    }
  }

  const liveFolderForbidden = newFolderPath.trim() !== '' && isForbiddenFolder(newFolderPath.trim())
  const devices: Device[] = devicesQuery.data ?? []
  const activeDevices = devices.filter((d) => d.revoked_at === null)

  return (
    <div>
      <ScreenHeader eyebrow="FIRST-RUN SETUP" title="First-run setup" />

      {setupQuery.status === 'error' && !initialized.current ? (
        <div className={css.page}>
          <p role="alert" className={css.error}>Could not load setup. Retry before making changes.</p>
          <div className={css.actions}>
            <button type="button" className={css.button} onClick={() => setupQuery.reload()}>
              Retry
            </button>
          </div>
        </div>
      ) : setupQuery.status === 'loading' && !initialized.current ? (
        <p className={css.note}>Loading setup...</p>
      ) : (
        <div className={css.page}>
          {setupQuery.status === 'error' ? (
            <p role="alert" className={css.error}>Could not refresh setup.</p>
          ) : null}
          <section className={css.section} aria-labelledby="setup-workspaces-heading">
            <div className={css.cardLabel}>WORKSPACES</div>
            <h2 id="setup-workspaces-heading" className={css.sectionHeading}>Workspaces and addresses</h2>
            <p className={css.note}>
              Name each workspace and list the email addresses that belong to it. One inbox holds everything,
              filtered by workspace tags.
            </p>

            {workspaces.length === 0 ? (
              <p className={css.note}>No workspaces added yet.</p>
            ) : (
              <ul className={css.list} aria-label="Workspaces">
                {workspaces.map((w) => (
                  <li key={w.name} className={css.item}>
                    {editingName === w.name ? (
                      <div className={css.itemMain}>
                        <div className={css.rowFields}>
                          <label className={css.field}>
                            <span className={css.fieldLabel}>Edit workspace name</span>
                            <input
                              className={css.input}
                              value={editWsName}
                              onChange={(e) => setEditWsName(e.target.value)}
                            />
                          </label>
                          <label className={css.field}>
                            <span className={css.fieldLabel}>Edit email addresses</span>
                            <input
                              className={css.input}
                              value={editWsAddresses}
                              onChange={(e) => setEditWsAddresses(e.target.value)}
                              placeholder="me@company.example.test, billing@company.example.test"
                            />
                          </label>
                        </div>
                        {editWsError ? <p role="alert" className={css.error}>{editWsError}</p> : null}
                        <div className={css.actions} style={{ marginTop: 8 }}>
                          <button type="button" className={`${css.button} ${css.primary}`}
                            onClick={() => handleSaveWorkspaceEdit(w.name)}>
                            Save workspace
                          </button>
                          <button type="button" className={css.button} onClick={() => setEditingName(null)}>
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className={css.itemMain}>
                          <div className={css.itemTitle}>{w.name}</div>
                          {w.addresses.length > 0 ? (
                            <div>
                              {w.addresses.map((addr) => (
                                <span key={addr} className={css.tag}>{addr}</span>
                              ))}
                            </div>
                          ) : (
                            <div className={css.meta}>No email addresses</div>
                          )}
                        </div>
                        <div className={css.actions}>
                          <button type="button" className={css.button} aria-label={`Edit workspace ${w.name}`}
                            onClick={() => startEditWorkspace(w)}>
                            Edit
                          </button>
                          <button type="button" className={css.button} aria-label={`Remove workspace ${w.name}`}
                            onClick={() => handleRemoveWorkspace(w.name)}>
                            Remove
                          </button>
                        </div>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}

            <form className={css.form} aria-label="Add workspace" onSubmit={handleAddWorkspace}>
              <div className={css.rowFields}>
                <label className={css.field}>
                  <span className={css.fieldLabel}>Workspace name</span>
                  <input
                    className={css.input}
                    value={newWsName}
                    onChange={(e) => { setNewWsName(e.target.value); setWsError(null) }}
                    placeholder="Company, College, Clinic"
                  />
                </label>
                <label className={css.field}>
                  <span className={css.fieldLabel}>Email addresses (optional)</span>
                  <input
                    className={css.input}
                    value={newWsAddresses}
                    onChange={(e) => { setNewWsAddresses(e.target.value); setWsError(null) }}
                    placeholder="me@company.example.test, billing@company.example.test"
                  />
                </label>
              </div>
              {wsError ? <p role="alert" className={css.error}>{wsError}</p> : null}
              <div className={css.actions}>
                <button type="submit" className={css.button}>Add workspace</button>
              </div>
            </form>
          </section>

          <section className={css.section} aria-labelledby="setup-folders-heading">
            <div className={css.cardLabel}>PDF FILING</div>
            <h2 id="setup-folders-heading" className={css.sectionHeading}>PDF folders and years kept</h2>
            <p className={css.note}>
              Pick Mac or Google Drive folders where filed PDFs should land, and choose whether to keep 1 or 2
              Indian financial years (April–March). Downloads and Desktop are never used.
            </p>

            {pdfFolders.length === 0 ? (
              <p className={css.note}>No PDF folders added yet.</p>
            ) : (
              <ul className={css.list} aria-label="PDF folders">
                {pdfFolders.map((f) => (
                  <li key={f.path} className={css.item}>
                    <div className={css.itemMain}>
                      <div className={css.mono}>{f.path}</div>
                      <div className={css.meta}>
                        Keep {f.keep_years} financial {f.keep_years === 1 ? 'year' : 'years'} (April–March)
                      </div>
                    </div>
                    <div className={css.actions}>
                      <button type="button" className={css.button} aria-label={`Remove folder ${f.path}`}
                        onClick={() => handleRemoveFolder(f.path)}>
                        Remove
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            <form className={css.form} aria-label="Add PDF folder" onSubmit={handleAddFolder}>
              <div className={css.rowFields}>
                <label className={css.field}>
                  <span className={css.fieldLabel}>Folder path</span>
                  <input
                    className={css.input}
                    value={newFolderPath}
                    onChange={(e) => { setNewFolderPath(e.target.value); setFolderError(null) }}
                    placeholder="/Users/[YOU]/Documents/Statements"
                  />
                </label>
                <label className={css.field}>
                  <span className={css.fieldLabel}>Financial years kept</span>
                  <select
                    className={css.select}
                    value={String(newFolderYears)}
                    onChange={(e) => setNewFolderYears(Number(e.target.value) === 2 ? 2 : 1)}
                  >
                    <option value="1">1 financial year (April–March)</option>
                    <option value="2">2 financial years (April–March)</option>
                  </select>
                </label>
              </div>
              {liveFolderForbidden ? (
                <p role="alert" className={css.error}>
                  Downloads and Desktop cannot be used for PDF filing. Choose another folder.
                </p>
              ) : folderError ? (
                <p role="alert" className={css.error}>{folderError}</p>
              ) : null}
              <div className={css.actions}>
                <button type="submit" className={css.button}>Add folder</button>
              </div>
            </form>
          </section>

          <section className={css.section} aria-labelledby="setup-mac-heading">
            <div className={css.cardLabel}>MAC HELPER</div>
            <h2 id="setup-mac-heading" className={css.sectionHeading}>Mac pairing</h2>
            <div className={css.pairingGuide}>
              <p className={css.note} style={{ marginBottom: 6 }}>
                The Mac app runs the local helper that saves approved PDFs into your folders, keeps PDF passwords
                in Keychain, and counts new PDFs in Downloads.
              </p>
              <p className={css.meta} style={{ margin: 0 }}>
                To pair a Mac, open the NamBox Mac app (right-click → Open the first time), sign in, and approve
                its one-time pairing prompt. You can revoke a paired Mac later in Settings.
              </p>
            </div>

            {devicesQuery.status === 'loading' ? (
              <p className={css.note}>Checking paired Macs...</p>
            ) : devicesQuery.status === 'error' ? (
              <p role="alert" className={css.error}>Could not load paired devices.</p>
            ) : devices.length === 0 ? (
              <p className={css.note}>No Mac paired yet.</p>
            ) : (
              <>
                <ul className={css.list} aria-label="Paired Macs">
                  {devices.map((d) => (
                    <li key={d.id} className={css.item}>
                      <div className={css.itemMain}>
                        <div className={css.itemTitle}>
                          {d.name}
                          <span className={`${css.statusBadge} ${d.revoked_at ? css.statusRevoked : css.statusActive}`}>
                            {d.revoked_at ? 'Revoked' : 'Paired'}
                          </span>
                        </div>
                        <div className={css.meta}>
                          Paired {formatDate(d.paired_at)} · Last seen {formatDate(d.last_seen_at)}
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
                {activeDevices.length === 0 ? (
                  <p className={css.note}>No active Mac is currently paired.</p>
                ) : null}
              </>
            )}
          </section>

          <section className={css.section} aria-labelledby="setup-finish-heading">
            <div className={css.cardLabel}>FINISH</div>
            <h2 id="setup-finish-heading" className={css.sectionHeading}>Save and finish</h2>

            {done ? (
              <div className={css.okBanner}>Setup complete</div>
            ) : null}

            {workspaces.length === 0 ? (
              <p className={css.note}>Add at least one workspace before finishing setup.</p>
            ) : null}

            <div className={css.actions}>
              <button
                type="button"
                className={css.button}
                disabled={busy || (done && workspaces.length === 0)}
                onClick={() => void saveDraft()}
              >
                Save setup
              </button>
              {!done ? (
                <button
                  type="button"
                  className={`${css.button} ${css.primary}`}
                  disabled={busy || workspaces.length === 0}
                  onClick={() => void handleFinish()}
                >
                  Finish setup
                </button>
              ) : null}
            </div>

            {actionError ? <p role="alert" className={css.error}>{actionError}</p> : null}
            {actionNotice && !done ? <p role="status" className={css.ok}>{actionNotice}</p> : null}
          </section>
        </div>
      )}
    </div>
  )
}
