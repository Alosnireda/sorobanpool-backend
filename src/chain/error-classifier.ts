import errorsCatalogue from './artifacts/errors.json' with { type: 'json' };

export interface ContractErrorEntry {
  code: number;
  contract: string;
  name: string;
}

export interface ClassifiedTxError {
  code: number | null;
  userCode: string;
  contract?: string;
  name?: string;
}

const byCode = new Map<number, ContractErrorEntry>(
  (errorsCatalogue as ContractErrorEntry[]).map((entry) => [entry.code, entry]),
);

function toSnakeUpper(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .toUpperCase();
}

export function classifyContractError(code: number | null | undefined): ClassifiedTxError {
  if (typeof code !== 'number' || !Number.isFinite(code)) {
    return { code: null, userCode: 'CONTRACT_UNKNOWN_ERROR' };
  }
  const entry = byCode.get(code);
  if (!entry) {
    return { code, userCode: 'CONTRACT_UNKNOWN_ERROR' };
  }
  return {
    code: entry.code,
    contract: entry.contract,
    name: entry.name,
    userCode: `${toSnakeUpper(entry.contract)}_${toSnakeUpper(entry.name)}`,
  };
}
