import type { Workspace } from '../../../shared/workspace.ts';
import { downloadJson } from '../../services/downloadJson.ts';

export function exportConfig(workspace: Workspace) {
  downloadJson('learning-workspace.json', workspace);
}