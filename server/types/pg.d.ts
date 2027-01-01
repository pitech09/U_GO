declare module 'pg' {
  export class Pool {
    constructor(config?: Record<string, unknown>);
    query<T = { value: unknown }>(text: string, values?: unknown[]): Promise<{ rows: T[]; rowCount: number }>;
    connect(): Promise<{
      query<T = unknown>(text: string, values?: unknown[]): Promise<{ rows: T[]; rowCount: number }>;
      release(): void;
    }>;
    end(): Promise<void>;
  }
}
