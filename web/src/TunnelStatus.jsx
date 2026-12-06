// THE PROD CLOUDFLARE TUNNEL CHIP — in the console status line beside the gateway and mesh chips:
// "is production reachable through Cloudflare?". Renders nothing until the project has a Cloudflare
// token in Project setup → Providers. When the tunnel is configured but NOT online, a ↻ beside the
// word checks again and starts / repairs it now — the same idempotent step every ship runs
// (POST /projects/:id/tunnel-start), behind a confirm because it acts on production.
//
// Body/wrapper split (MeshStatus.jsx): TunnelStatusChipBody is a pure function of props.
import React, { useState, useEffect, useCallback } from 'react';
import { getTunnelStatus, startTunnel } from './api.js';
import { tunnelStatusWord, TUNNEL_POLL_MS } from './tunnelStatus.js';
import { showConfirm, showAlert } from './Dialog.jsx';

export function TunnelStatusChipBody({ status = null, busy = false, onStart = null }) {
  const word = tunnelStatusWord(status);
  if (!word) return null;
  return (
    <span className={`tunnel-status ${word.kind}`} data-testid="tunnel-status" data-kind={word.kind}
          title={word.why}>
      {' · '}{word.chip}
      {word.action && onStart && (
        <button type="button" className="tunnel-start" data-testid="tunnel-start" disabled={busy}
                title="Check the tunnel again and start / repair it now (the same step every ship runs)"
                onClick={onStart}>{busy ? '…' : '↻'}</button>
      )}
    </span>
  );
}

export default function TunnelStatusChip({ projectId }) {
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const read = useCallback(() => {
    if (!projectId) return;
    getTunnelStatus(projectId).then(setStatus).catch(() => setStatus(null));
  }, [projectId]);
  useEffect(() => {
    read();
    const t = setInterval(read, TUNNEL_POLL_MS);
    return () => clearInterval(t);
  }, [read]);

  const onStart = async () => {
    if (!(await showConfirm('Check the Cloudflare tunnel and start it now?\n\n'
      + 'This runs the same step a ship runs: a healthy tunnel is left alone, a missing or stopped one is '
      + 'started on the PRODUCTION docker context with the connected token.', { okLabel: 'Start tunnel' }))) return;
    setBusy(true);
    try {
      const out = await startTunnel(projectId);
      setStatus(out.status);
      if (out.step && !out.step.ok) await showAlert(`Tunnel: ${out.step.method}\n\n${out.step.error || ''}`);
    } catch (e) {
      await showAlert(`Could not start the tunnel: ${e.message}`);
    } finally { setBusy(false); }
  };
  return <TunnelStatusChipBody status={status} busy={busy} onStart={onStart} />;
}
