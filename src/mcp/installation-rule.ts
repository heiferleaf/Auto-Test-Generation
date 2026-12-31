import { basename } from 'node:path';
import type { PlatformSpec } from './launch-target';

type Discovery = NonNullable<PlatformSpec['discovery']>;

/** Data shared by the launcher's first-match lookup and the inventory's all-matches query. */
export type RegistrationRule = { files: string[]; include: string; exclude: string };

export function programFiles(discovery: Discovery): string[] {
  return [...new Set(discovery.paths.map(path => basename(path)))];
}

// Both engines use the same literal product names and suffix boundaries. Catalog
// punctuation is data (e.g. "Desk+"), never user-supplied regex or shell source.
function aliasPattern(names: string[] = []): string {
  const aliases = names.map(name => name.trim().toLowerCase().replace(/\s+/g, ' '))
    .filter(Boolean).map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return aliases.length ? '^(?:' + aliases.join('|') + ')(?:$|[ (-])' : '';
}

export function registrationRule(discovery?: Discovery): RegistrationRule | undefined {
  if (!discovery?.paths.length) return;
  const include = aliasPattern(discovery.displayNames);
  if (include) return { files: programFiles(discovery), include, exclude: aliasPattern(discovery.excludeDisplayNames) };
}

export function registrationFilter(rule: RegistrationRule) {
  const include = new RegExp(rule.include);
  const exclude = rule.exclude ? new RegExp(rule.exclude) : undefined;
  return (displayName = '') => {
    const name = displayName.trim().toLowerCase().replace(/\s+/g, ' ');
    return include.test(name) && !exclude?.test(name);
  };
}
