// Renderer script for the local Mac pairing modal (pair.html).
// Uses only the locked-down window.namboxPairing bridge exposed by pair-preload.cjs.
const originEl = document.getElementById('origin');
const statusEl = document.getElementById('status');
const form = document.getElementById('pair-form');
const submitBtn = document.getElementById('submit');

async function refreshStatus() {
  try {
    const info = await window.namboxPairing.getStatus();
    const stateText = info.paired ? 'Paired' : 'Not paired';
    originEl.textContent = `Server: ${info.serverOrigin || 'not configured'} · Status: ${stateText}`;
  } catch {
    originEl.textContent = 'Could not read helper pairing status.';
  }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  statusEl.className = '';
  statusEl.textContent = 'Pairing…';
  submitBtn.disabled = true;
  try {
    const res = await window.namboxPairing.pair({
      pairingCode: document.getElementById('code').value.trim(),
      deviceName: document.getElementById('deviceName').value.trim() || undefined,
      cfClientId: document.getElementById('cfClientId').value.trim() || null,
      cfClientSecret: document.getElementById('cfClientSecret').value.trim() || null,
    });
    statusEl.className = 'ok';
    statusEl.textContent = `Paired as "${res.deviceName}". Background helper is active.`;
    document.getElementById('code').value = '';
    document.getElementById('cfClientSecret').value = '';
    await refreshStatus();
  } catch (err) {
    statusEl.className = 'err';
    statusEl.textContent = err && err.message ? err.message : 'Pairing failed.';
  } finally {
    submitBtn.disabled = false;
  }
});

void refreshStatus();
