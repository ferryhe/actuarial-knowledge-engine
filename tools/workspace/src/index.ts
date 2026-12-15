export interface InspectRequest {
  readonly workspace: string;
}

export interface WorkspaceReport {
  readonly workspace: string;
  readonly status: "ready";
}

export function inspect(request: InspectRequest): WorkspaceReport {
  return { workspace: request.workspace, status: "ready" };
}
