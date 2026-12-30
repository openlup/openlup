import type { Operation } from './api.ts';

// Clients and lifecycle commands share this path owner, including before npm ci.
const actionsRoot = '/api/actions/';
export const storefrontV1Root = actionsRoot + 'v1/';

export function actionPath(operation: Operation): string {
  return actionsRoot + operation;
}

export function storefrontV1Path(operation: Operation): string {
  return storefrontV1Root + operation;
}
