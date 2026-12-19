export const DEFAULT_SCREENSHOT_BASELINE = 'default';

/** Baseline names are relative to scripts/baselines on every supported platform. */
export function isValidBaselineName(name: string): boolean {
  return name.trim().length > 0 && name.split(/[\\/]/).every(part =>
    part.length > 0 && part !== '.' && part !== '..'
    && !/[<>:"|?*\x00-\x1f]/.test(part) && !/[. ]$/.test(part)
    && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(part)
  );
}
