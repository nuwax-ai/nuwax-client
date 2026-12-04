import { localizedAppName } from "@shared/utils/localizedAppName";

let displayLanguage: unknown;
const listeners = new Set<() => void>();

export function setAppDisplayLanguage(lang: unknown): void {
  const previous = localizedAppName(displayLanguage);
  displayLanguage = lang;
  if (localizedAppName(displayLanguage) !== previous) {
    for (const listener of listeners) listener();
  }
}

export function onAppDisplayNameChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getAppDisplayName(): string {
  return localizedAppName(displayLanguage);
}
