export const EXCEPTIONAL_REASON_MIN = 10;
export const EXCEPTIONAL_REASON_MAX = 300;

export function exceptionalReasonValid(value: string): boolean {
  const n = value.trim().length;
  return n >= EXCEPTIONAL_REASON_MIN && n <= EXCEPTIONAL_REASON_MAX;
}
