import type { AdBreak, ReloadOutcome } from '../shared/types.ts';
import { requestReload } from './reload.ts';
import { state } from './state.ts';

const REQUEST_TIMEOUT_MS = 10000;
// Twitch's player polls about every 2s, but a freshly reloaded one polls several times in its first
// second. Live (xqc, Dec 2026): five hard reloads in 0.9s, after which the player never recovered.
export const EARLY_RELOAD_MIN_GAP_MS = 8000;

export function stepEarlyReload(brk: AdBreak, pathLabel: string, canFire = true): void {
    const er = brk.EarlyReload;
    if (er.phase === 'reloaded') {
        if (!brk.IsStripping) {
            console.log('[AD DEBUG] Early reload result' + pathLabel + ': clean — freeze ended');
        } else if (brk.ConsecutiveAllStrippedPolls === 0) {
            console.log('[AD DEBUG] Early reload result' + pathLabel + ': partial — some live segments returned');
        } else {
            console.log('[AD DEBUG] Early reload result' + pathLabel + ': still ads — continuing recovery loop');
        }
        brk.EarlyReload = { phase: 'armed', notBefore: er.at + EARLY_RELOAD_MIN_GAP_MS };
    } else if (er.phase === 'requested' && Date.now() - er.at > REQUEST_TIMEOUT_MS) {
        console.log('[AD DEBUG] Early reload request unanswered — re-arming');
        brk.EarlyReload = { phase: 'armed', notBefore: 0 };
    }
    if (canFire) {
        maybeFire(brk, pathLabel);
    }
}

function maybeFire(brk: AdBreak, pathLabel: string): void {
    const recoverySize = brk.RecoverySegments.length;
    const recoveryThin = recoverySize < 3;
    const maxEarlyReloads = Math.max(recoveryThin ? 2 : 1, brk.PodLength);
    const effectiveThreshold = recoveryThin ? 1 : state.EarlyReloadPollThreshold;
    if (
        brk.EarlyReload.phase !== 'armed' ||
        Date.now() < brk.EarlyReload.notBefore ||
        state.EarlyReloadPollThreshold <= 0 ||
        brk.ConsecutiveAllStrippedPolls < effectiveThreshold ||
        brk.EarlyReloadCount >= maxEarlyReloads
    ) {
        return;
    }
    // The committed backup has ads itself: it was taken as the last resort after every type had
    // ads. A new session gets the same break, and each hard reload tears the player down.
    const committed = brk.LastCommittedBackupPlayerType;
    if (committed && brk.ContaminatedTypes.has(committed)) {
        if (!brk.LoggedEarlyReloadHeld) {
            brk.LoggedEarlyReloadHeld = true;
            console.log(
                '[AD DEBUG] Early reload held' +
                    pathLabel +
                    ' — every backup type had ads (' +
                    committed +
                    ' committed as last resort), so a new session would too; holding the backup',
            );
        }
        return;
    }
    brk.EarlyReloadCount++;
    brk.EarlyReloadAtPoll = brk.TotalAllStrippedPolls || brk.ConsecutiveAllStrippedPolls;
    const reason = recoveryThin ? ' (thin recovery cache: ' + recoverySize + ' segments)' : '';
    console.log(
        '[AD DEBUG] Early reload triggered' +
            pathLabel +
            ' — ' +
            brk.ConsecutiveAllStrippedPolls +
            ' consecutive all-stripped polls' +
            reason +
            ' [' +
            brk.EarlyReloadCount +
            '/' +
            maxEarlyReloads +
            ']',
    );
    const at = Date.now();
    const pending = { phase: 'requested' as const, requestId: 0, at };
    brk.EarlyReload = pending;
    pending.requestId = requestReload('early', (outcome) => onOutcome(brk, pending.requestId, outcome));
}

function onOutcome(brk: AdBreak, requestId: number, outcome: ReloadOutcome): void {
    const er = brk.EarlyReload;
    if (er.phase !== 'requested' || er.requestId !== requestId) return;
    if (outcome === 'reloaded') {
        brk.EarlyReload = { phase: 'reloaded', at: Date.now() };
    } else if (outcome === 'skipped-healthy') {
        brk.EarlyReloadCount = Math.max(0, brk.EarlyReloadCount - 1);
        brk.EarlyReload = { phase: 'armed', notBefore: 0 };
        console.log('[AD DEBUG] Early reload skipped by main thread (player healthy) — re-armed, budget refunded');
    } else {
        brk.EarlyReload = { phase: 'armed', notBefore: 0 };
    }
}
