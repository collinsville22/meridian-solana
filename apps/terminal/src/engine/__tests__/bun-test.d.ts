declare module "bun:test" {
  export function describe(label: string, fn: () => void): void;
  export function test(label: string, fn: () => void | Promise<void>): void;
  export function it(label: string, fn: () => void | Promise<void>): void;
  export function expect<T>(actual: T): {
    toBe(expected: unknown): void;
    toEqual(expected: unknown): void;
    toBeCloseTo(expected: number, precision?: number): void;
    toBeDefined(): void;
    toBeNull(): void;
    toHaveLength(length: number): void;
    toContain(item: unknown): void;
    toBeGreaterThan(expected: number): void;
    toThrow(expected?: unknown): void;
    not: {
      toBe(expected: unknown): void;
      toBeNull(): void;
      toContain(item: unknown): void;
      toThrow(expected?: unknown): void;
    };
  };
}
