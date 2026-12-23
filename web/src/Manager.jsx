// THE MANAGER LAYER, on the human's side.
//
// Two things a human does with manager zees, and they sit at opposite ends of the weight scale:
//
//   AddManagerButton   — adds one. Unlimited, and deliberately only from here: `zee dispatch`
//                        refuses the manager role, so a manager can never mint managers. Adding one
//                        binds it to production READ-ONLY (its own SELECT-only postgres role) and
//                        cages a zee in it wearing the manager harness.
//   DoneSuggestionCard — answers one. A manager can SUGGEST a xell is finished; it can never mark
//                        it. Approving here marks the task done and REAPS the cxell, which is
//                        irreversible, so it costs a typed confirmation — the same weight as binding
//                        prod, for the same reason: a running agent's work is on the other side of it.
import React, { useState } from 'react';
import { addManagerZee, decideDoneSuggestion, dismissDoneSuggestion } from './api.js';
import { showAlert, showChoice, showPrompt } from './Dialog.jsx';
import { patchWorkItem } from './work/workApi.js';
import { shouldAskWorkItemDone, workItemDoneQuestion, workItemChoices, workItemStatusFor } from './hive/workNode.js';
import Dispatch from './Dispatch.jsx';

const ago = (ts) => {
  if (!ts) return '';
  const s = Math.max(0, (Date.now() - new Date(ts).getTime()) / 1000);
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
};

// ── add a manager zee (unlimited) ────────────────────────────────────────────
//
// THE PROMPT IS THE WHOLE POINT, so it gets a real composer. This used to be a one-line
// showPrompt() `<input>`: a manager's PROGRAMME — the standing brief an agent runs an entire crew
// from, and the longest-lived prompt in the fleet — had to be typed blind into a single-line text
// field, with Enter firing it, no way to see what you had written, no paste of a backlog or a
// screenshot, and no choice of model, autonomy or account. A worker doing one job in one xell got
// the full composer. So the manager now opens the SAME modal (Dispatch, `manager` variant), and
// the payload goes to POST /api/managers instead of the dispatch route.
//
// Leaving it blank is still allowed and still means something: the server hands it
// DEFAULT_MANAGER_BRIEF (study the project, propose a programme, ask a human before starting a
// crew). The composer says so, rather than making a human guess.
export function AddManagerButton({ projectId, projectName, onAdded }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  // WHICH ACCOUNT runs it is chosen INSIDE the composer, and the composer reads that list itself
  // now (GET /api/dispatch/options): a manager has one button, not one per account, so the provider
  // and the account are picked in there — filtered by the manager PERSONA's own model policy, which
  // is the choice this modal makes first. This component used to flatten the account list out of
  // the console's provider read-model and hand it down; that list could not know the policy, so it
  // offered accounts the spawn would refuse.

  const add = async (payload) => {
    setOpen(false);
    setBusy(true);
    try {
      // Same shape the dispatch composer emits; POST /api/managers stamps the type, binds prod
      // read-only and cages the zee in the manager harness. `task` is absent when left blank —
      // the server's DEFAULT_MANAGER_BRIEF then applies (sending '' would be a task of nothing).
      await addManagerZee(payload);
      onAdded?.();
    } catch (e) { await showAlert(`Could not add a manager zee:\n\n${e.message}`, { variant: 'error' }); }
    finally { setBusy(false); }
  };

  return (
    <>
      <button className="mgr-add" data-testid="add-manager-btn" onClick={() => setOpen(true)} disabled={busy}
              title="Add a manager zee: runs a crew of workers, reads production (read-only), cannot push to the xource. Add as many as you like.">
        {busy ? 'adding…' : '⬢ + manager zee'}
      </button>
      {open && (
        <Dispatch manager projectId={projectId} projectName={projectName}
                  onClose={() => setOpen(false)} onDispatch={add} />
      )}
    </>
  );
}

// ── "this xell is finished" (a manager's suggestion; a human decides) ────────
export function DoneSuggestionCard({ req, onDone, workItem = null }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const target = req.live_target_slug || req.target_slug || 'that xell';
  // A HELD approval: the human (or the auto-done policy) approved, the reap refused because the xell
  // was mid-turn, and the decision is being held until the turn ends (managers.js refuseApproval,
  // ticket #75). The reaper closes the xell automatically; "Close it anyway" is the deliberate force.
  const held = req.status === 'approved-held' || req.result?.held === true;
  // A PREVIOUS approval the queenzee could not carry out: the reason it stayed open, for both the
  // pending (refused) and approved-held (held) shapes of this card.
  const refused = req.result?.refused ? req.result : null;

  const decide = async (decision, force = false) => {
    if (decision === 'approve' && !force) {
      // Typed, not clicked. Confirming marks the task done and tears the cxell down (its commits are
      // collected first) — there is no undo, and the agent on the other side may still have work
      // only on its branch. A manager proposing this does not make it true.
      const typed = await showPrompt(
        `Mark ${target} DONE, on ${req.live_manager_slug || req.manager_slug || 'a manager'}'s suggestion?\n\n`
        + `${req.reason ? `Its manager says: “${req.reason}”\n\n` : ''}`
        + `${refused ? `⚠ A PREVIOUS approval was refused and the xell was NOT closed:\n${refused.error}\n\n` : ''}`
        + 'This marks the task done and REAPS the xell: its cxell is torn down and its worktree removed '
        + '(commits are collected first). Anything it has NOT landed lives only on its branch. '
        + 'A manager can only suggest this — you are the one deciding.\n\nType DONE to confirm.',
        { okLabel: 'Mark done', variant: 'danger', placeholder: 'DONE' });
      if (String(typed || '').trim().toUpperCase() !== 'DONE') return;
    } else if (decision === 'approve' && force) {
      // FORCE is the deliberate "close it anyway": the xell is mid-turn (or the reap is otherwise
      // blocked), and closing it KILLS the live agent and deletes its worktree. Typed, and stronger.
      const typed = await showPrompt(
        `CLOSE ${target} ANYWAY, on ${req.live_manager_slug || req.manager_slug || 'a manager'}'s suggestion?\n\n`
        + (held
          ? `A previous approval is being HELD because the xell is mid-turn — it would close itself when the turn ends. `
            + `"Close it anyway" tears it down NOW, killing the agent mid-task.\n\n`
          : '')
        + 'This REAPS the xell immediately — its cxell is torn down, its worktree and branch are removed '
        + '(commits are collected first). Anything it has NOT landed lives only on its branch.\n\n'
        + 'Type CLOSE to force it.',
        { okLabel: 'Close it anyway', variant: 'danger', placeholder: 'CLOSE' });
      if (String(typed || '').trim().toUpperCase() !== 'CLOSE') return;
    }
    // The xell's WORK ITEM is a separate decision from closing the xell (hive/workNode.js): ask
    // whether the task/activity it carried is completed, and apply a Yes only once the xell is
    // actually closed — a held or refused approval leaves the card open.
    let itemAnswer = null;
    if (decision === 'approve' && shouldAskWorkItemDone(workItem)) {
      itemAnswer = await showChoice(workItemDoneQuestion(workItem, target),
        { title: `Is the ${workItem.kind} completed?`, choices: workItemChoices(workItem), cancelLabel: 'Cancel' });
      if (!itemAnswer) return;   // neither answer — stop, nothing decided
    }
    const itemTo = workItemStatusFor(workItem, itemAnswer);
    setBusy(true); setErr(null);
    try {
      const r = await decideDoneSuggestion(req.id, decision, 'human@console', force);
      const closed = decision === 'approve' && r?.result?.ok === true && !r?.refused;
      if (itemTo && closed) {
        try { await patchWorkItem(workItem.id, { status: itemTo, actor: 'human@console' }); }
        catch (e) { setErr(`${target} was closed, but its ${workItem.kind} “${workItem.title}” could not be set to ${itemTo}: ${e.message}`); }
      } else if (itemTo && (r?.held || r?.result?.held)) {
        showAlert(`${target} is not closed yet (it is mid-turn), so its ${workItem.kind} “${workItem.title}” was not changed. `
          + 'Set it from its node in the honeycomb once the xell is gone.');
      }
      // REFUSED is not decided: the server held the suggestion (or put it back to pending) with its
      // reason, so the card is still here — say why, rather than letting a refusal read as a close.
      // A HELD refusal (r.held) is not an error to flash: the decision was recorded as approved-held
      // and onDone() re-renders the card as "waiting for the turn to end".
      if ((r?.refused && !r?.held) || r?.status === 'failed') {
        setErr(r.error || r.result?.error || r.result?.reap?.error || 'the queenzee could not close that xell');
      }
      onDone?.();
    } catch (e) { setErr(e.message); }
    finally { setBusy(false); }
  };

  const dismiss = async () => {
    setBusy(true);
    try { await dismissDoneSuggestion(req.id); onDone?.(); }
    catch (e) { setErr(e.message); }
    finally { setBusy(false); }
  };

  return (
    <div className="land-card prod-ask">
      <div className="land-head">
        <span className="land-what">
          <b>{req.live_manager_slug || req.manager_slug || 'a manager zee'}</b> suggests <b>{target}</b> is <b>done</b>
        </span>
      </div>
      <div className="land-meta">
        {ago(req.requested_at)} · a suggestion — only you can mark it done
        {req.target_status ? ` · currently ${req.target_status}` : ''}
      </div>
      {req.reason && <div className="prod-ask-reason">“{req.reason}”</div>}
      {refused && !held && (
        <div className="land-err">
          ⚠ approved {ago(refused.at)} by {refused.by || 'a human'} — <b>not closed</b>: {refused.error}
        </div>
      )}
      {held && (
        <div className="land-err">
          <b>Approved — waiting for the turn to end.</b>{' '}
          {refused ? `${refused.error} ` : ''}
          The xell will close automatically the moment it does; you can also close it now.
        </div>
      )}
      <div className="prod-ask-note">
        {held
          ? 'The decision is already made and the reaper is applying it. "Close it anyway" tears the xell down NOW, mid-turn, and is a deliberate act.'
          : 'Approving marks the task done and reaps the xell (commits collected first). Check its diff '
            + 'before you do: unlanded commits live only on its branch. Reject leaves it working, and its '
            + 'manager is told.'}
      </div>
      {err && <div className="land-err">{err}</div>}
      <div className="land-actions">
        <button className="land-reject" disabled={busy} onClick={dismiss} title="Hide this suggestion without deciding">Dismiss</button>
        {!held && <button className="land-reject" disabled={busy} onClick={() => decide('reject')}>Reject</button>}
        {held && (
          <button className="land-approve land-force" disabled={busy} onClick={() => decide('approve', true)}
                  title="Tear the xell down NOW, even though its turn is still in flight">
            {busy ? '…' : 'Close it anyway'}
          </button>
        )}
        {!held && (
          <button className="land-approve" disabled={busy} onClick={() => decide('approve')}
                  title="Mark this xell done and tear it down">
            {busy ? '…' : 'Mark done'}
          </button>
        )}
      </div>
    </div>
  );
}
