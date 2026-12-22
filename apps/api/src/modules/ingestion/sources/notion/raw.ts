export interface NotionRaw {
  readonly connectionName: string;
  readonly providerAccountId: string;
  readonly properties: readonly { readonly name: string; readonly value: string }[];
  readonly schema?: string;
}
