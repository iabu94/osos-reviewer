import { httpContractKey } from "./normalize-route.js";

/** Minimal symbol shape needed to derive an HTTP contract key. */
export interface ContractKeySource {
  symbolName: string;
  metadata: Record<string, unknown>;
}

function metadataString(meta: Record<string, unknown>, key: string): string | undefined {
  const v = meta[key];
  return typeof v === "string" ? v : undefined;
}

/** Route used for a backend endpoint symbol (metadata.route, else the symbol name). */
export function endpointRoute(row: ContractKeySource): string {
  return metadataString(row.metadata, "route") ?? row.symbolName;
}

/** Contract key (`METHOD normalized/path`) for a backend endpoint symbol. */
export function endpointKey(row: ContractKeySource): string {
  const method = metadataString(row.metadata, "httpMethod") ?? "GET";
  return httpContractKey(method, endpointRoute(row));
}

/** Contract key (`METHOD normalized/path`) for a frontend http_call symbol. */
export function httpCallKey(row: ContractKeySource): string {
  const method = metadataString(row.metadata, "httpMethod") ?? "GET";
  const path = metadataString(row.metadata, "path") ?? row.symbolName;
  return httpContractKey(method, path);
}
