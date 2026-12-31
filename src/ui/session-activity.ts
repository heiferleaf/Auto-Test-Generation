import type { SharedRun } from '../session/shared-state';

/** Disabling a focused text field blurs it in Chromium. A probe still locks edits and Save. */
export function syncActivityFields(mount: HTMLElement, locked: boolean, targetLocked: boolean, probing: boolean): void {
  const fields = mount.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
    '[data-edit-field], [data-import-file], [data-target-select]',
  );
  for (const field of fields) {
    if (field.hasAttribute('data-edit-field') && 'readOnly' in field) {
      field.readOnly = locked && probing;
      field.disabled = locked && !probing;
    } else {
      field.disabled = locked || (field.hasAttribute('data-target-select') && targetLocked);
    }
  }
}

/** A single-step failure has no position in the displayed draft, even when IDs coincide. */
export function syncProbeNotice(mount: HTMLElement, probe?: SharedRun): void {
  const old = mount.querySelector<HTMLElement>('[data-run-notice="probe"]');
  if (probe?.status !== 'failed' && probe?.status !== 'unknown') {
    old?.remove();
    return;
  }
  const notice = old ?? mount.ownerDocument.createElement('div');
  const reason = probe.error ?? probe.result?.error;
  const title = probe.status === 'failed' ? '单步试跑失败' : '单步试跑结果未确认';
  notice.className = 'ui-shell-run-notice';
  notice.dataset.runNotice = 'probe';
  notice.textContent = reason ? `${title}：${reason}` : title;
  if (!old) mount.querySelector('[data-header]')?.after(notice);
}
