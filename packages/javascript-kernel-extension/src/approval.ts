// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Dialog, showDialog } from '@jupyterlab/apputils';

const APPROVE_ONCE = 'Approve once';
const APPROVE_SESSION = 'Approve for this session';
const APPROVE_GROUP = 'Approve all commands for this session';

export interface IApprovalRequest {
  title: string;
  detail: string;
  deniedMessage: string;
  /** Identifies one action. Approving it for the session covers repeats. */
  key: string;
  /** Requests sharing a group can be approved together. */
  group?: string;
}

const approvedKeys = new Set<string>();
const approvedGroups = new Set<string>();

/**
 * Session approvals live in the page, so they reset on reload.
 */
export async function requestApproval(
  request: IApprovalRequest
): Promise<void> {
  const { key, group } = request;
  if (
    approvedKeys.has(key) ||
    (group !== undefined && approvedGroups.has(group))
  ) {
    return;
  }
  const buttons = [
    Dialog.cancelButton(),
    Dialog.okButton({ label: APPROVE_ONCE }),
    Dialog.okButton({ label: APPROVE_SESSION })
  ];
  if (group !== undefined) {
    buttons.push(Dialog.okButton({ label: APPROVE_GROUP }));
  }
  const result = await showDialog({
    title: request.title,
    body: request.detail,
    buttons
  });
  if (!result.button.accept) {
    throw new Error(request.deniedMessage);
  }
  if (result.button.label === APPROVE_SESSION) {
    approvedKeys.add(key);
  } else if (result.button.label === APPROVE_GROUP && group !== undefined) {
    approvedGroups.add(group);
  }
}
