export interface ContractStatusLike {
  is_sold?: number | string | boolean | null;
  is_expired?: number | string | boolean | null;
  status?: string | null;
}

export declare function isContractClosed(contract: ContractStatusLike): boolean;
export declare function parseSellPrice(value: string | number | null | undefined): number | null;
