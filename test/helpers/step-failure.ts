// MCP may repeat the same cause. Only unwrap an exact copy for the failed step.
// Splitting at the first separator could discard a real failure or part of an expression.
export function stepFailureDetail(error: string | undefined, id: string) {
  const prefix = `step ${id} failed: `;
  if (!error?.startsWith(prefix)) return error;
  const detail = error.slice(prefix.length);
  const separator = '；原因：';
  const half = (detail.length - separator.length) / 2;
  if (Number.isInteger(half) && detail.startsWith(separator, half) &&
      detail.slice(0, half) === detail.slice(half + separator.length)) return detail.slice(0, half);
  return detail;
}
